import type { Socket } from "node:net";
import type { TestContext } from "node:test";

import type { ChunkClientOptions } from "../src/index";
import { cutAfter } from "../src/read-positions";
import { describeReply, scramResponder, startFakeServer, type FakeServer } from "./fake-server";
import { testTlsPem } from "./tls-cert";
import { bulk, fields, map } from "./wire-fixtures";

export const flag = (value: boolean) => value ? "#t\r\n" : "#f\r\n";
export const id = "a".repeat(32);
export const fast = { initialReconnectDelayMs: 1, maxReconnectDelayMs: 4, maxReconnectAttempts: 2 };
export const show = "SHOW REPLICATION GROUP";
export const refused = (reason: string) => `-ERR INVALID_ARGUMENT reason=${reason} managed write refused\r\n`;
export const nextTerm = 9007199254740993n;
const tls = testTlsPem("ecdsa-sha384");
export type Member = "a" | "b";
export const identity = (member: Member, disk = 1) => String(disk).repeat(31) + member;
export const index = (value: number) => `:${value}\r\n`;
export type Group = {
  leader: Member | "";
  term: bigint;
  fenced?: boolean;
  modify?: (member: Member, hello: boolean, entries: Record<string, string>) => void;
  respond?: (member: Member, line: string, socket: Socket) => string | null | undefined;
  greet?: (member: Member) => string | undefined;
  features?: string[];
  /** Members that refuse the user and password, some with this reason, or close the connection instead of a login. */
  refuse?: Member[];
  refusal?: string;
  /** The password of the user, by default "secret". */
  password?: string;
  drop?: Member[];
};

/** The reply of a member that serves the statement. */
export function ordinary(member: Member, statement: string): string {
  if (statement.trim().toUpperCase() === "PING") return "+PONG\r\n";
  if (statement === "DESCRIBE t") return describeReply(member === "a" ? "u8" : "u16");
  if (statement.startsWith("SET BLOCK")) return ":7\r\n";
  if (statement.startsWith("GET BLOCK")) return `*2\r\n:1\r\n:${member === "a" ? 2 : 3}\r\n`;
  if (statement === "BEGIN" || statement === "UNWATCH") return "+OK\r\n";
  return "-ERR INTERNAL unexpected statement\r\n";
}

/** Members a and b of one group. The member named by `leader` leads. */
export async function group(t: TestContext, leader: Member | "" = "b") {
  const state: Group = { leader, term: nextTerm };
  const servers = {} as Record<Member, FakeServer>;
  const uri = (member: Member) => `chunks://127.0.0.1:${servers[member].port}/`;
  const address = (member: Member) => ({ host: "127.0.0.1", port: servers[member].port });
  const list = (members: Member[]) => `*${members.length}\r\n` +
    members.map((member) => map({ member_id: bulk(member), identity: bulk(identity(member)), endpoint: bulk(uri(member)) })).join("");
  const status = (member: Member, hello: boolean) => {
    const entries: Record<string, string> = {
      state: bulk("bootstrapped"), group_id: bulk(id), member_id: bulk(member), identity: bulk(identity(member)),
      genesis: bulk("b".repeat(64)), configuration_index: index(1),
      writes_fenced: flag(member !== state.leader || !!state.fenced),
      term: `:${state.term}\r\n`, role: bulk(member === state.leader ? "leader" : "follower"),
      leader_id: bulk(state.leader), leader_endpoint: bulk(state.leader ? uri(state.leader) : ""),
    };
    if (!hello) Object.assign(entries, {
      voters: list(["a", "b"]), commit_term: ":3\r\n", commit_index: ":6\r\n",
      learners: list([]), incoming_voters: list([]), applied_index: ":6\r\n",
      last_term: ":3\r\n", last_index: ":6\r\n", voted_for: bulk(state.leader),
    });
    state.modify?.(member, hello, entries);
    return map(entries);
  };
  for (const member of ["a", "b"] as const) {
    const logins = new WeakMap<Socket, ReturnType<typeof scramResponder>>();
    servers[member] = await startFakeServer((request, socket) => {
      const { line } = request;
      // The options of HELLO do not change the login.
      if (line.startsWith("HELLO")) request = { ...request, line: line.replace(/ WITH .*$/, "") };
      const greeting = line.startsWith("HELLO") ? state.greet?.(member) : undefined;
      if (greeting !== undefined) return greeting;
      if (line.startsWith("HELLO") && state.drop?.includes(member)) { socket.destroy(); return null; }
      if (line.startsWith("HELLO")) logins.set(socket, scramResponder("bot", state.refuse?.includes(member) ? "another" : state.password ?? "secret"));
      const login = logins.get(socket)!(request);
      if (state.refusal !== undefined && line === "AUTH $1" && state.refuse?.includes(member)) return state.refusal;
      if (login !== null) {
        if (line !== "AUTH $1" || !login.startsWith("%")) return login;
        return login.replace(/^%(\d+)/, (_, count) => "%" + (Number(count) + 2)) + fields({
          features: `*${2 + (state.features?.length ?? 0)}\r\n` + ["failover", "quorum_failover", ...(state.features ?? [])].map(bulk).join(""),
          replication: map({ role: bulk("unknown"), read_only: flag(true), group: status(member, true) }),
        });
      }
      const reply = state.respond?.(member, line, socket);
      if (reply !== undefined) return reply;
      if (line === show) return status(member, false);
      return ordinary(member, cutAfter(line).statement);
    }, tls);
    t.after(() => servers[member].close());
  }
  const options: ChunkClientOptions = {
    addresses: [address("a")], user: "bot", password: "secret", ca: tls.cert, channelBinding: "off",
    managedGroup: { ...fast, groupId: id }, table: "t",
  };
  /** A member that joins. It knows no users yet, so it refuses every login, some builds without the reason. */
  const joining = async (reason = true) => {
    const logins = new WeakMap<Socket, ReturnType<typeof scramResponder>>();
    const server = await startFakeServer((request, socket) => {
      if (request.line.startsWith("HELLO")) logins.set(socket, scramResponder("bot", "another"));
      const reply = logins.get(socket)!(request);
      return reason && request.line === "AUTH $1"
        ? "-ERR AUTH_FAILED reason=no_group_users this server has no users of the group yet; use another member\r\n" : reply;
    }, tls);
    t.after(() => server.close());
    return server;
  };
  const lines = (member: Member) => servers[member].requests.map(({ line }) => line)
    .filter((line) => !line.startsWith("HELLO") && !line.startsWith("AUTH") && line !== show);
  return { state, options, servers, lines, address, uri, list, joining };
}
