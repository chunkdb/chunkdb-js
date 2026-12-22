import timers from "node:timers/promises";
import { ChunkBusyError, ChunkConnectionError, ChunkInternalError, ChunkInvalidArgumentError, ChunkProtocolError, ChunkRateLimitedError } from "./errors.js";
import { unavailableEndpoint } from "./primary-discovery.js";
import type { ChunkManagedGroupOptions, ChunkReadPreference, ChunkReplicationGroup, ChunkReplicationGroupInfo, ChunkReplicationVoter, ChunkServerInfo } from "./types.js";
import { parseChunkUri, resolveAddresses, type Endpoint } from "./uri.js";

type Identity = Extract<ChunkReplicationGroupInfo, { state: "bootstrapped" }>;
type Status = Extract<ChunkReplicationGroup, { state: "bootstrapped" }>;
type Inspect = (hello: Identity, status: Status) => boolean;
type Open = (address: Endpoint, inspect: Inspect) => Promise<ChunkServerInfo | null>;

export const SHOW_GROUP = "SHOW REPLICATION GROUP";
export const LEADER_REFUSALS = new Set(["not_leader", "stale_term", "no_quorum"]);

function invalid(message: string): never {
  throw new ChunkProtocolError(message, { phase: "protocol", command: SHOW_GROUP });
}

function key(address: Endpoint): string {
  return `${address.host.toLowerCase()}:${address.port}`;
}

// Roster URIs provide only the transport address. Never accept login details,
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

function sameGroup(first: Identity, next: Identity): boolean {
  return first.groupId === next.groupId && first.genesis === next.genesis && first.rosterDigest === next.rosterDigest;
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
  private identity?: Identity;
  private members = new Map<string, ChunkReplicationVoter & Endpoint>();
  private addresses = new Map<string, string>();
  private term = 0n;
  private leader?: string;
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
  observeIdentity(address: Endpoint, member: Identity, command: string): void {
    const known = this.addresses.get(key(address));
    if ((this.identity && !sameGroup(this.identity, member)) || (this.groupId && this.groupId !== member.groupId) ||
        (known !== undefined && known !== member.memberId)) {
      throw new ChunkProtocolError("replication group identity mismatch", { phase: "protocol", command });
    }
    this.identity ??= { ...member };
    this.addresses.set(key(address), member.memberId);
    if (member.term !== undefined && member.term > this.term) {
      this.term = member.term;
      this.leader = undefined;
      this.generation++;
    }
    if (member.role === "leader" && member.term === this.term) {
      if (this.leader && this.leader !== member.memberId) {
        this.generation++;
        throw new ChunkProtocolError("conflicting leaders in one group term", { phase: "protocol", command });
      }
      this.leader = member.memberId;
    }
  }

  observe(address: Endpoint, hello: Identity, status: Status): boolean {
    this.observeIdentity(address, status, SHOW_GROUP);
    // Joint configurations can list a member in both voter sets. The bootstrap
    // identity, endpoint and peer user remain immutable across these changes.
    const members = new Map(this.members), addresses = new Map(this.addresses);
    const voting = [...status.voters, ...(status.incomingVoters ?? [])];
    const voters = new Set(voting.map(({ memberId }) => memberId));
    for (const member of [...voting, ...(status.learners ?? [])]) {
      const target = endpoint(member.endpoint);
      const previous = members.get(member.memberId), id = addresses.get(key(target));
      if ((id !== undefined && id !== member.memberId) ||
          (previous && (previous.endpoint !== member.endpoint || previous.peerUser !== member.peerUser))) {
        return invalid("conflicting replication group roster");
      }
      members.set(member.memberId, { ...member, ...target });
      addresses.set(key(target), member.memberId);
    }
    if (members.size > 64) return invalid("invalid replication group roster");
    if (new Set([...members.values()].map(({ peerUser }) => peerUser)).size !== members.size) {
      return invalid("duplicate peer user in replication group roster");
    }
    if (status.learners?.some((member) => voters.has(member.memberId))) return invalid("a voter cannot be a learner");
    const localVoter = voters.has(status.memberId);
    const localLearner = status.learners?.some((member) => member.memberId === status.memberId);
    if (!localVoter && !localLearner && status.role !== "removed" && status.role !== "fenced") return invalid("local member absent from group roster");
    this.members = members;
    this.addresses = addresses;
    // HELLO binds the session to its term. An election between HELLO and
    // SHOW needs a new login, even when the same member wins.
    return (status.term ?? 0n) === this.term && hello.role === status.role && (status.role === undefined || hello.term === status.term) &&
      hello.writesFenced === status.writesFenced && hello.electionsFenced === status.electionsFenced &&
      (status.role === "learner" ? !!localLearner : localVoter);
  }

  private rank(status: Status, route: ChunkReadPreference): number {
    if (status.role === undefined && route === "any") return 1;
    if (status.electionsFenced) return 0;
    if (status.role === "leader" && !status.writesFenced && route !== "follower") return 1;
    if ((status.role === "follower" || status.role === "learner") && route !== "leader") {
      return route === "prefer_follower" ? 2 : 1;
    }
    return 0;
  }

  async discover(seeds: readonly Endpoint[], route: ChunkReadPreference, reconnect: boolean,
    signal: AbortSignal, open: Open): Promise<ChunkServerInfo> {
    let delay = this.initialMs;
    let cause: unknown;
    let wait = 0;
    for (let pass = 0; pass <= this.maxReconnectAttempts; pass++) {
      signal.throwIfAborted();
      if (pass > 0 || reconnect) {
        await timers.setTimeout(Math.max(delay, wait), undefined, { signal });
        delay = Math.min(delay * 2, this.maxMs);
      }
      const failures: { limited?: ChunkRateLimitedError } = {};
      const probe = async (address: Endpoint, inspect: Inspect) => {
        signal.throwIfAborted();
        try {
          return await open(address, inspect);
        } catch (error) {
          if (error instanceof ChunkRateLimitedError) {
            const previous = failures.limited;
            if (!previous || (error.retryAfterMs ?? 0n) > (previous.retryAfterMs ?? 0n)) failures.limited = error;
          } else if (unavailableMember(error)) cause = error;
          else throw error;
          return null;
        }
      };
      // A Map iterator visits newly learned members once each. Only the
      // roster supplies extra addresses, never an advisory leader_endpoint.
      const addresses = new Map<string, Endpoint>();
      const add = (target: Endpoint) => addresses.set(key(target), target);
      seeds.forEach(add);
      this.members.forEach(add);
      const candidates: { address: Endpoint; term: bigint; rank: number }[] = [];
      for (const address of addresses.values()) {
        await probe(address, (hello, status) => {
          const consistent = this.observe(address, hello, status);
          this.members.forEach(add);
          const rank = this.rank(status, route);
          if (consistent && rank) candidates.push({ address, term: this.term, rank });
          return false;
        });
      }
      // Reopen after the pass. Another probe may have seen a newer term.
      const selected = candidates.filter(({ term }) => term === this.term).sort((a, b) => b.rank - a.rank)[0];
      if (selected && !failures.limited) {
        const info = await probe(selected.address, (hello, status) =>
          this.observe(selected.address, hello, status) && selected.term === this.term && this.rank(status, route) === selected.rank);
        if (info !== null) return info;
      }
      const { limited } = failures;
      if (limited && (pass === this.maxReconnectAttempts || (limited.retryAfterMs ?? 0n) > BigInt(this.maxMs))) throw limited;
      wait = Number(limited?.retryAfterMs ?? 0n);
    }
    throw new ChunkConnectionError(`no eligible replication group member for ${route}`, { phase: "connect", cause });
  }
}
