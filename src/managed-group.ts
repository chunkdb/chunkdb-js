import timers from "node:timers/promises";
import { ChunkAuthError, ChunkBusyError, ChunkConnectionError, ChunkInternalError, ChunkInvalidArgumentError, ChunkProtocolError, ChunkRateLimitedError } from "./errors.js";
import { unavailableEndpoint } from "./primary-discovery.js";
import type { ChunkManagedGroupOptions, ChunkReadPreference, ChunkReplicationGroup, ChunkReplicationGroupInfo, ChunkServerInfo } from "./types.js";
import { parseChunkUri, resolveAddresses, type Endpoint } from "./uri.js";

type Identity = Extract<ChunkReplicationGroupInfo, { state: "bootstrapped" }>;
type Status = Extract<ChunkReplicationGroup, { state: "bootstrapped" }>;
type Inspect = (hello: Identity, status: Status) => boolean;
/** Calls `accepted` once the server has taken the login. */
type Open = (address: Endpoint, inspect: Inspect, accepted: (info: ChunkServerInfo) => void) => Promise<ChunkServerInfo | null>;

// How long a refused login does not go to the same address again. A server bans
// an address that fails too often. A member that has joined meanwhile and leads
// is asked before that.
const MAX_LOGINS = 16;
const REFUSAL_MEMORY_MS = 10_000;
interface Refusal { at: number; term: bigint; error: ChunkAuthError; address: Endpoint }

export const SHOW_GROUP = "SHOW REPLICATION GROUP";
export const LEADER_REFUSALS = new Set(["not_leader", "stale_term", "no_quorum"]);

/** A statement that this member did not run and that the next leader, or a new session, can take. */
export function refusedByLeader(error: unknown): boolean {
  return error instanceof ChunkInvalidArgumentError && error.reason !== undefined && LEADER_REFUSALS.has(error.reason) &&
    (error.keys.applied === undefined || error.keys.applied === "false");
}

/** How the servers answer one user and password, by address. rotatePassword changes that of one client only. */
class Logins {
  /** Addresses of members that took the login, and of servers that refused it. */
  readonly accepted = new Set<string>();
  readonly refusals = new Map<string, Refusal>();
  /** The login on its way to each address. It resolves an error if the server could not be reached. */
  readonly asking = new Map<string, Promise<unknown>>();
}
type Credentials = () => { user: string; password: string };

function invalid(message: string): never {
  throw new ChunkProtocolError(message, { phase: "protocol", command: SHOW_GROUP });
}

function key(address: Endpoint): string {
  return `${address.host.toLowerCase()}:${address.port}`;
}

// Member URIs provide only the transport address. Never accept login details,
// a TLS downgrade, a table, or a second address from a peer.
function endpoint(uri: string): Endpoint {
  if (uri.length > 255 || !/^chunks:\/\/[^\s,/@?#%\\]+\/?$/.test(uri)) return invalid("invalid group endpoint");
  try {
    const { host, port } = parseChunkUri(uri);
    return resolveAddresses([{ host, port }])[0];
  } catch (error) {
    if (error instanceof ChunkConnectionError) return invalid("invalid group endpoint");
    throw error;
  }
}

// One overloaded or damaged member must not hide the others. A member that
// needs a restart answers replication_fenced to every statement, HELLO included.
function unavailableMember(error: unknown): boolean {
  return unavailableEndpoint(error) || error instanceof ChunkBusyError || error instanceof ChunkInternalError ||
    error instanceof ChunkInvalidArgumentError && error.reason === "replication_fenced";
}

// This server does not take the user and password. A member that joins knows no
// users yet. Some builds of the server answer the same there as for a wrong
// password. A stale login is no verdict: the user changed during the login.
function loginRefused(error: unknown): error is ChunkAuthError {
  return error instanceof ChunkAuthError && error.serverCode === "AUTH_FAILED" && error.reason !== "stale_login";
}

// A member that has the users of the group. A server that waits or joins can
// only take a user of its own.
function knowsUsers(info: ChunkServerInfo): boolean {
  const group = info.replication?.group;
  return group?.state === "bootstrapped" && group.role !== "joining";
}

function addressOf(uri: string): string | undefined {
  try {
    return key(endpoint(uri));
  } catch {
    return undefined; // It is only a hint.
  }
}

export function managedGroup(options?: ChunkManagedGroupOptions): ManagedGroup | undefined {
  if (options === undefined || options instanceof ManagedGroup) return options;
  return new ManagedGroup(options);
}

/** Membership and the term floor are shared by the pool, its leases and dedicated watches. */
export class ManagedGroup {
  readonly readPreference: ChunkReadPreference;
  readonly maxReconnectAttempts: number;
  private readonly initialMs: number;
  private readonly maxMs: number;
  readonly groupId?: string;
  private pinned?: Pick<Identity, "groupId" | "genesis">;
  /** Addresses of the newest known members by identity. */
  private members = new Map<string, Endpoint>();
  private configurationIndex = 0n;
  private term = 0n;
  private leader?: string;
  /** Where the members say that the leader of `term` is. */
  private leaderAddress?: string;
  /** The answers to each user and password that the clients of the group log in with, the latest last. Private, so that nothing prints it. */
  readonly #logins: { user: string; password: string; logins: Logins }[] = [];
  generation = 0;

  constructor(options: ChunkManagedGroupOptions) {
    if (!options || typeof options !== "object" || Array.isArray(options)) throw new TypeError("managedGroup needs an options object");
    this.groupId = options.groupId;
    if (this.groupId !== undefined && (typeof this.groupId !== "string" || !/^[0-9a-f]{32}$/.test(this.groupId) || /^0+$/.test(this.groupId))) {
      throw new TypeError("managedGroup.groupId needs a nonzero 32-digit lowercase hexadecimal ID");
    }
    this.readPreference = options.readPreference ?? "leader";
    if (!["leader", "follower", "prefer_follower", "any"].includes(this.readPreference)) {
      throw new TypeError('managedGroup.readPreference must be "leader", "follower", "prefer_follower" or "any"');
    }
    // The default passes outlast an election timeout of up to two seconds.
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 6;
    this.initialMs = options.initialReconnectDelayMs ?? 50;
    this.maxMs = options.maxReconnectDelayMs ?? 2000;
    if (!Number.isSafeInteger(this.maxReconnectAttempts) || this.maxReconnectAttempts < 0 ||
        !Number.isSafeInteger(this.initialMs) || this.initialMs < 1 || !Number.isSafeInteger(this.maxMs) ||
        this.maxMs < this.initialMs || this.maxMs > 0x7fff_ffff) {
      throw new TypeError("managedGroup needs a nonnegative reconnect limit and positive ordered delays in milliseconds");
    }
  }

  invalidate(generation: number): void {
    if (this.generation === generation) this.generation++;
  }

  // Pin the authenticated HELLO even if the connection drops before SHOW.
  observeIdentity(member: Identity, command: string): void {
    if ((this.pinned && (this.pinned.groupId !== member.groupId || this.pinned.genesis !== member.genesis)) ||
        (this.groupId && this.groupId !== member.groupId)) {
      throw new ChunkProtocolError("replication group identity mismatch", { phase: "protocol", command });
    }
    this.pinned ??= { groupId: member.groupId, genesis: member.genesis };
    if (member.term !== undefined && member.term > this.term) {
      this.term = member.term;
      this.leader = this.leaderAddress = undefined;
      this.generation++;
    }
    if (member.leaderEndpoint && member.term === this.term) this.leaderAddress = addressOf(member.leaderEndpoint);
    if (member.role === "leader" && member.term === this.term) {
      if (this.leader && this.leader !== member.identity) {
        this.generation++;
        throw new ChunkProtocolError("conflicting leaders in one group term", { phase: "protocol", command });
      }
      this.leader = member.identity;
    }
  }

  observe(hello: Identity, status: Status): boolean {
    if (hello.identity !== status.identity || hello.memberId !== status.memberId) return invalid("member identity mismatch between HELLO and SHOW");
    this.observeIdentity(status, SHOW_GROUP);
    // It does not have the log of the group yet, so its lists say nothing.
    if (status.role === "joining") return false;
    // Joint configurations can list a member in both voter sets, and a
    // replacement can share the ID and the endpoint of the voter it replaces.
    const members = new Map<string, Endpoint>();
    const voters = new Set<string>();
    for (const member of [...status.voters, ...(status.incomingVoters ?? [])]) {
      voters.add(member.identity);
      members.set(member.identity, endpoint(member.endpoint));
    }
    for (const member of status.learners ?? []) {
      if (voters.has(member.identity)) return invalid("a voter cannot be a learner");
      members.set(member.identity, endpoint(member.endpoint));
    }
    if (members.size > 64) return invalid("too many replication group members");
    const local = status.role === "learner" ? members.has(status.identity) && !voters.has(status.identity) : voters.has(status.identity);
    // A member that lags behind can still list members that have left.
    if (status.configurationIndex > this.configurationIndex) {
      // Sessions on a member that has left must move before their next statement.
      if ([...this.members.keys()].some((identity) => !members.has(identity))) this.generation++;
      this.members = members;
      this.configurationIndex = status.configurationIndex;
    }
    // HELLO binds the session to its term. An election between HELLO and
    // SHOW needs a new login, even when the same member wins.
    return (status.term ?? 0n) === this.term && hello.role === status.role && (status.role === undefined || hello.term === status.term) &&
      hello.writesFenced === status.writesFenced &&
      local && this.members.has(status.identity);
  }

  private rank(status: Status, route: ChunkReadPreference): number {
    if (status.role === "leader" && !status.writesFenced && route !== "follower") return 1;
    if ((status.role === "follower" || status.role === "learner") && route !== "leader") {
      return route === "prefer_follower" ? 2 : 1;
    }
    return 0;
  }

  private loginsOf(credentials: Credentials): Logins {
    const { user, password } = credentials();
    const known = this.#logins.find((entry) => entry.user === user && entry.password === password);
    if (known !== undefined) return known.logins;
    const logins = new Logins();
    this.#logins.push({ user, password, logins });
    // A client that changes its password often does not fill the memory.
    if (this.#logins.length > MAX_LOGINS) this.#logins.shift();
    return logins;
  }

  // The refusal of an address that must not be asked again now.
  private refusalOf(logins: Logins, address: string): Refusal | undefined {
    const refusal = logins.refusals.get(address);
    const promoted = refusal !== undefined && address === this.leaderAddress && this.term > refusal.term;
    return refusal === undefined || promoted || performance.now() - refusal.at >= REFUSAL_MEMORY_MS ? undefined : refusal;
  }

  // Sends the login, unless another caller learns meanwhile that the address refuses it.
  private async login(credentials: Credentials, address: Endpoint, inspect: Inspect, signal: AbortSignal, open: Open, accepted: () => void): Promise<ChunkServerInfo | null> {
    const logins = this.loginsOf(credentials);
    const id = key(address), asking = logins.asking.get(id);
    // If the password has changed meanwhile, nobody knows which one was sent.
    const same = () => this.loginsOf(credentials) === logins;
    let done: (away?: unknown) => void = () => {};
    if (asking === undefined) {
      logins.asking.set(id, new Promise((resolve) => { done = (away) => { logins.asking.delete(id); done = () => {}; resolve(away); }; }));
    } else {
      const away = await new Promise((resolve, reject) => {
        const abort = () => { reject(signal.reason); };
        signal.addEventListener("abort", abort, { once: true });
        void asking.then((value) => { signal.removeEventListener("abort", abort); resolve(value); });
      });
      const refusal = this.refusalOf(logins, id);
      if (refusal !== undefined) throw refusal.error;
      if (away !== undefined) throw away;
    }
    try {
      return await open(address, inspect, (info) => {
        if (same()) logins.refusals.delete(id);
        if (knowsUsers(info)) {
          if (same()) logins.accepted.add(id);
          accepted();
        }
        done();
      });
    } catch (error) {
      if (loginRefused(error) && same()) {
        logins.refusals.set(id, { at: performance.now(), term: this.term, error, address });
        if (error.loginReason === "no_group_users") logins.accepted.delete(id); // It has a new directory.
      }
      if (!signal.aborted && unavailableEndpoint(error)) done(error);
      throw error;
    } finally {
      done();
    }
  }

  async discover(seeds: readonly Endpoint[], route: ChunkReadPreference, reconnect: boolean,
    signal: AbortSignal, credentials: Credentials, open: Open): Promise<ChunkServerInfo> {
    let delay = this.initialMs;
    let cause: unknown;
    let wait = 0;
    // If every server that can be reached refuses the login, the user or the
    // password is wrong. A login that worked before can still work on a member
    // that is away now, unless one that took it refuses it now.
    let logins = this.loginsOf(credentials), proven = logins.accepted.size !== 0;
    let known = false;
    const targets = () => [...seeds, ...this.members.values()];
    const refusals = () => [...new Set(targets().map(key))].flatMap((id) => this.refusalOf(logins, id) ?? []);
    const wrong = () => refusals().filter(({ error }) => error.loginReason !== "no_group_users");
    for (let pass = 0; pass <= this.maxReconnectAttempts; pass++) {
      signal.throwIfAborted();
      if (pass > 0 || reconnect) {
        await timers.setTimeout(Math.max(delay, wait), undefined, { signal });
        delay = Math.min(delay * 2, this.maxMs);
      }
      logins = this.loginsOf(credentials);
      proven = logins.accepted.size !== 0;
      let undecided = false;
      const failures: { limited?: ChunkRateLimitedError; banned?: ChunkRateLimitedError } = {};
      const probe = async (address: Endpoint, inspect: Inspect) => {
        signal.throwIfAborted();
        try {
          return await this.login(credentials, address, inspect, signal, open, () => { known = true; });
        } catch (error) {
          if (loginRefused(error)) {
            // The refusal is remembered.
          } else if (error instanceof ChunkRateLimitedError) {
            // A ban follows refused logins and says nothing about the other members.
            const kind = error.reason === "auth_ban" ? "banned" : "limited";
            if (kind === "limited") undecided = true;
            const previous = failures[kind];
            if (!previous || (error.retryAfterMs ?? 0n) > (previous.retryAfterMs ?? 0n)) failures[kind] = error;
          } else if (unavailableMember(error)) {
            cause = error;
            if (proven || !unavailableEndpoint(error)) undecided = true;
          } else throw error;
          return null;
        }
      };
      // Visit each seed and member address once. A probe can change the member
      // list, which adds addresses and drops those of members that have left.
      // An advisory leader_endpoint never adds an address.
      const visited = new Set<string>();
      const next = () => targets().find((target) => !visited.has(key(target)) && this.refusalOf(logins, key(target)) === undefined);
      const candidates: { address: Endpoint; identity: string; term: bigint; rank: number }[] = [];
      for (let address = next(); address !== undefined; address = next()) {
        const target = address;
        visited.add(key(target));
        await probe(target, (hello, status) => {
          const consistent = this.observe(hello, status);
          const rank = this.rank(status, route);
          if (consistent && rank) candidates.push({ address: target, identity: status.identity, term: this.term, rank });
          return false;
        });
      }
      // Reopen after the pass. Another probe may have seen a newer term or member list.
      const selected = candidates.filter(({ identity, term }) => term === this.term && this.members.has(identity)).sort((a, b) => b.rank - a.rank)[0];
      if (selected && !failures.limited) {
        const info = await probe(selected.address, (hello, status) =>
          this.observe(hello, status) && selected.term === this.term && this.rank(status, route) === selected.rank);
        if (info !== null) return info;
      }
      if (!known) {
        const changed = wrong().find(({ address }) => logins.accepted.has(key(address)));
        if (changed) throw changed.error;
        if (!proven && !undecided && wrong().length !== 0) throw wrong()[0].error;
      }
      const { banned } = failures, limited = failures.limited ?? (known ? undefined : banned);
      if (limited && (pass === this.maxReconnectAttempts || (limited.retryAfterMs ?? 0n) > BigInt(this.maxMs))) throw limited;
      if (banned) cause = banned;
      wait = Math.min(Number((limited ?? banned)?.retryAfterMs ?? 0n), this.maxMs);
    }
    if (!known && !proven && wrong().length !== 0) throw wrong()[0].error;
    const answers = refusals();
    const quoted = answers.map(({ address, error }) => `; ${address.host}:${address.port}: ${error.message}`).join("");
    throw new ChunkConnectionError(`no eligible replication group member for ${route}${quoted}`, {
      phase: "connect", cause: known ? cause ?? answers[0]?.error : answers[0]?.error ?? cause,
    });
  }
}
