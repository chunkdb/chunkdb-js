import { AsyncLocalStorage } from "node:async_hooks";
import { ChunkInvalidArgumentError, ChunkProtocolError, ChunkServerError } from "./errors.js";
import { isUnknownOutcome } from "./request-id.js";
import type { ChunkReply } from "./protocol.js";
import type { ChunkReadPosition } from "./types.js";
import { formatLiteral, requestError } from "./values.js";

export const READ_POSITIONS = "read_positions";
const MAX_POSITION_BYTES = 1024;
export const MAX_POSITION_WAIT_MS = 60_000;
const DEFAULT_POSITION_WAIT_MS = 1000;
// How long reads stay on the leader after another member was too far behind.
// Otherwise each of them would wait there again.
const BEHIND_PAUSE_MS = 5000;

/** What a member must have before it runs a statement. */
export interface ReadRequirement {
  readonly position?: string;
  readonly latest?: boolean;
  /** An AFTER clause that the caller wrote before the statement. */
  readonly raw?: string;
  /** The client keeps this position by itself. */
  readonly session?: boolean;
}

const asked = new AsyncLocalStorage<ReadRequirement | undefined>();

/** The requirement of the call in progress, from `afterPosition` or `afterLatest`. */
export function askedRequirement(): ReadRequirement | undefined {
  return asked.getStore();
}

/**
 * Runs `fn`. The reads and transactions that it starts see everything up to
 * `position`, the `text` of a `ChunkReadPosition`. A member that has not
 * reached it waits for up to `positionWaitMs`. An empty text requires nothing.
 *
 * The position replaces the one that a client with `readOwnWrites` keeps.
 * Writes ignore it, because the leader that runs them has every write of the
 * group. The server must report `read_positions`.
 */
export function afterPosition<T>(position: string, fn: () => T): T {
  if (typeof position !== "string") throw new TypeError("a position is text");
  return asked.run(position === "" ? undefined : { position }, fn);
}

/**
 * Runs `fn`. The reads and transactions that it starts see every write that
 * was acknowledged before they arrived at the server. A managed client sends
 * them to the leader, whatever its read preference. The leader first asks a
 * quorum whether it still leads, so each takes one more round trip there.
 */
export function afterLatest<T>(fn: () => T): T {
  return asked.run({ latest: true }, fn);
}

const CLAUSE = /^[ \t]*(AFTER[ \t]+(?:LATEST\b|POSITION[ \t]*'(?:[^']|'')*')(?:[ \t]*WITHIN[ \t]*[0-9]+)?)[ \t]*(?=[a-z_])(?!AFTER\b|WITHIN)/i;

/** Splits an AFTER clause from the statement behind it, which is then recognized as it would be alone. */
export function cutAfter(statement: string): { statement: string; after?: ReadRequirement } {
  if (!/^[ \t]*AFTER\b/i.test(statement)) return { statement };
  const match = CLAUSE.exec(statement);
  if (match === null) {
    throw requestError("expected AFTER POSITION '<position>' or AFTER LATEST, an optional WITHIN <ms> and a statement", "AFTER");
  }
  return { statement: statement.slice(match[0].length), after: { raw: match[1], latest: /^AFTER[ \t]+LATEST/i.test(match[1]) } };
}

const READ = /^(?:GET|SCAN|AGGREGATE|DESCRIBE|SHOW|PING)\b/;
// Probes of one server wait only if the caller asks for it.
const PROBE = /^(?:PING|SHOW (?:COMMIT|CONNECTIONS|STATUS|METRICS|REPLICATION))\b/;

export function isRead(command: string): boolean {
  return READ.test(command);
}

function validPosition(text: string): boolean {
  return text.length <= MAX_POSITION_BYTES && /^[!-~]+$/.test(text);
}

/** The AFTER clause to send before a statement, with a space at its end, or an empty string. */
export function afterClause(need: ReadRequirement | undefined, command: string, waitMs: number): string {
  if (need === undefined) return "";
  if (need.raw !== undefined) return need.raw + " ";
  if (command !== "BEGIN" && (!isRead(command) || (need.session === true && PROBE.test(command)))) return "";
  if (command === "SHOW CONNECTIONS") throw requestError("a listing of connections takes no position", command);
  if (need.latest) return `AFTER LATEST WITHIN ${waitMs} `;
  if (need.position === undefined || !validPosition(need.position)) {
    throw requestError("the text is no position; pass one as readPosition() returned it", command);
  }
  return `AFTER POSITION ${formatLiteral(need.position)} WITHIN ${waitMs} `;
}

export function resolvePositionWait(waitMs: number | undefined, commandTimeoutMs: number): number {
  if (waitMs === undefined) return Math.min(DEFAULT_POSITION_WAIT_MS, Math.floor(commandTimeoutMs / 2));
  if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > MAX_POSITION_WAIT_MS || (waitMs > 0 && waitMs >= commandTimeoutMs)) {
    throw new TypeError(`positionWaitMs must be an integer from 0 to ${MAX_POSITION_WAIT_MS}, below commandTimeoutMs`);
  }
  return waitMs;
}

/** Reads the attribute of a reply. Other names in it are ignored. */
export function positionOf(attribute: ReadonlyArray<[ChunkReply, ChunkReply]>, groupId: string): ChunkReadPosition | undefined {
  const field = (name: string) => attribute.find(([key]) =>
    key.type === "bulk" && key.value.toString("latin1") === name || key.type === "simple" && key.value === name)?.[1];
  const text = field("position");
  if (text === undefined) return undefined;
  const index = field("position_index");
  if (text.type !== "bulk" || !validPosition(text.value.toString("latin1")) || index?.type !== "integer" || index.value < 0n) {
    throw new ChunkProtocolError("invalid position of a reply", { phase: "protocol" });
  }
  return { text: text.value.toString("latin1"), index: index.value, groupId };
}

/** The position of a client. A pool and its clients share one. */
export class ReadPositions {
  last?: ChunkReadPosition;
  // Writes whose outcome is unknown, and those that a later confirmation of
  // the leader covers. The position of a lost write is unknown, so until then
  // a read needs the latest state.
  private lost = 0;
  private settled = 0;
  private behindUntil = 0;

  constructor(readonly carry: boolean) {}

  /** Keeps the highest position of the first group that the client saw. */
  observe(position: ChunkReadPosition): void {
    if (this.last === undefined || (this.last.groupId === position.groupId && position.index > this.last.index)) {
      this.last = Object.freeze(position);
    }
  }

  requirement(): ReadRequirement | undefined {
    if (!this.carry) return undefined;
    if (this.lost > this.settled) return { latest: true, session: true };
    return this.last && { position: this.last.text, session: true };
  }

  /** Counts a write that got lost, or the ones that this reply of the leader covers. */
  follow(reply: Promise<ChunkReply>, write: boolean): Promise<ChunkReply> {
    const mark = this.lost;
    return reply.then((value) => {
      if (value.type !== "error") this.settled = Math.max(this.settled, mark);
      else if (write && value.code === "OUTCOME_UNKNOWN") this.lost++;
      return value;
    }, (error: unknown) => {
      if (write && isUnknownOutcome(error)) this.lost++;
      throw error;
    });
  }

  fellBehind(): void {
    this.behindUntil = performance.now() + BEHIND_PAUSE_MS;
  }

  avoidsFollowers(): boolean {
    return performance.now() < this.behindUntil;
  }
}

/** Why a member could not serve a read: it must run on the leader, another member can have it, or neither. */
export function readRefusal(error: unknown): "leader" | "behind" | "fenced" | undefined {
  if (!(error instanceof ChunkServerError) || (error.keys.applied !== undefined && error.keys.applied !== "false")) return undefined;
  switch (error.reason) {
    case "not_leader": case "stale_term": case "no_quorum":
      return error instanceof ChunkInvalidArgumentError ? "leader" : undefined;
    case "position_timeout": case "read_wait_budget": case "position_version":
      return "behind";
    case "replication_fenced":
      return "fenced";
    default:
      return undefined;
  }
}
