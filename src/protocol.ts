import { ChunkProtocolError } from "./errors.js";

// RESP3 replies (docs/PROTOCOL.md "Replies"). Integers are bigints: a `uN`
// value may be above the i64 range, and nothing is lost on the way.
export interface SimpleReply {
  type: "simple";
  value: string;
}

/** `-ERR <CODE> <message>`; `ChunkClient` turns it into a thrown error. */
export interface ErrorReply {
  type: "error";
  code: string;
  message: string;
}

export interface IntegerReply {
  type: "integer";
  value: bigint;
}

/** `,<n>`, including `inf`, `-inf` and `nan`. */
export interface DoubleReply {
  type: "double";
  value: number;
}

export interface BooleanReply {
  type: "boolean";
  value: boolean;
}

/** `_`: NULL, or an absent block. */
export interface NullReply {
  type: "null";
}

export interface BulkReply {
  type: "bulk";
  value: Buffer;
}

export interface ArrayReply {
  type: "array";
  items: ChunkReply[];
}

/** An unsolicited WATCH event. */
export interface PushReply {
  type: "push";
  items: ChunkReply[];
  /** Exact frame bytes of the pushes that APPLY takes, when requested by the reader. */
  wire?: Buffer;
}

const WATCH_PUSH_KINDS = ["schema", "change", "progress", "resync", "chunks", "catalog", "replication", "collect", "compact", "rebalance"] as const;
// The pushes that APPLY and APPLY CATALOG take.
const FEED_WIRE_KINDS: ReadonlySet<string> = new Set(["replication", "schema", "collect", "compact", "catalog", "progress"]);
const watchPushKinds: ReadonlySet<string> = new Set(WATCH_PUSH_KINDS);

export function isWatchPushKind(kind: string): kind is (typeof WATCH_PUSH_KINDS)[number] {
  return watchPushKinds.has(kind);
}

export interface MapReply {
  type: "map";
  entries: Array<[ChunkReply, ChunkReply]>;
}

export type ChunkReply =
  | SimpleReply
  | ErrorReply
  | IntegerReply
  | DoubleReply
  | BooleanReply
  | NullReply
  | BulkReply
  | ArrayReply
  | PushReply
  | MapReply;

/** A parameter frame: the value's bytes, or null for `NULL`. */
export type ChunkParameter = Uint8Array | null;

const CR = 0x0d;
const LF = 0x0a;
const CRLF = Buffer.from("\r\n", "latin1");
const NULL_FRAME = Buffer.from("$-1\r\n", "latin1");

/** Parameter occurrences outside quoted literals and identifiers, including invalid indices. */
export function countParameters(statement: string): number {
  let count = 0;
  let quote: string | null = null;
  for (let at = 0; at < statement.length; at++) {
    const character = statement[at];
    if (quote !== null) {
      if (character === quote) {
        if (statement[at + 1] === quote) at++;
        else quote = null;
      }
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (character === "$" && /[0-9]/.test(statement[at + 1] ?? "")) {
      count++;
      while (/[0-9]/.test(statement[at + 1] ?? "")) at++;
    }
  }
  return count;
}

/**
 * The bytes of one statement and its parameter frames. A statement is one
 * line: CR or LF in it is refused before anything is sent.
 */
export function encodeStatement(statement: string, parameters: readonly ChunkParameter[] = []): Buffer {
  if (statement.includes("\r") || statement.includes("\n")) {
    throw new ChunkProtocolError("a statement is one line: it cannot contain CR or LF", {
      phase: "request",
    });
  }
  const count = countParameters(statement);
  if (count !== parameters.length) {
    throw new ChunkProtocolError(`the statement has ${count} parameter occurrences, got ${parameters.length} frames`, { phase: "request" });
  }
  const parts: Buffer[] = [Buffer.from(statement, "utf8"), CRLF];
  for (const parameter of parameters) {
    if (parameter === null) {
      parts.push(NULL_FRAME);
      continue;
    }
    parts.push(
      Buffer.from(`$${parameter.length}\r\n`, "latin1"),
      Buffer.from(parameter.buffer, parameter.byteOffset, parameter.byteLength),
      CRLF,
    );
  }
  return Buffer.concat(parts);
}

/** More bytes are needed: at least `need` from the start of the reply. */
interface Incomplete {
  need: number;
}

/** Limits for a successful area or block lookup reply. */
export interface ReplyLimits {
  maxBytes: number;
  maxAreaChunks: number;
  shape?: "rows" | "page" | "schemaRows" | "schemaPage" | "lookupPage";
  /** Maximum known slots per GET BLOCKS row, excluding the row entry itself. */
  blockRowWidth?: number;
}

type ReplyShape = ReplyLimits["shape"] | "watch" | "messages" | "message" | "messageChannel" | "messagePayload";
interface ScanBudget { limits: ReplyLimits; maxSlots: number; slots: number }

const MAX_REPLY_SLOTS = 1_048_576;

const MAX_WATCH_MESSAGE_CHANNEL_BYTES = 63;
export const MAX_WATCH_MESSAGE_BYTES = 16 * 1024;

export function watchMessageIndex(kind: string): number | undefined {
  if (kind === "change") return 10;
  if (kind === "chunks") return 9;
  return undefined;
}

function scanWatchMessageIndex(buffer: Buffer, start: number, end: number): number | undefined {
  const prefix = buffer[start];
  if (prefix !== 0x2b && prefix !== 0x24) return undefined;
  const from = prefix === 0x2b ? start + 1 : lineEnd(buffer, start) + 2;
  return end - 2 - from === 6 ? watchMessageIndex(buffer.toString("latin1", from, end - 2)) : undefined;
}

function childReplyShape(shape: ReplyShape, index: number, key: string | undefined, messageIndex: number | undefined): ReplyShape {
  switch (shape) {
    case "watch": return index === messageIndex ? "messages" : undefined;
    case "messages": return "message";
    case "message": return index === 0 ? "messageChannel" : index === 1 ? "messagePayload" : undefined;
    case "schemaRows": return index === 1 ? "rows" : undefined;
    case "schemaPage": return index === 1 ? "page" : undefined;
    case "page": return index % 2 === 1 && key === "chunks" ? "rows" : undefined;
    case "lookupPage": return index % 2 === 1 && key === "rows" ? "rows" : undefined;
    default: return undefined;
  }
}

function replyLimit(budget: ScanBudget): never {
  const command = budget.limits.blockRowWidth !== undefined ? "GET BLOCKS" : "GET AREA";
  throw protocolError(`${command} reply exceeds its negotiated limit`);
}

function checkReplyEnd(end: number, budget?: ScanBudget): void {
  if (budget !== undefined && end > budget.limits.maxBytes) replyLimit(budget);
}

function protocolError(message: string): ChunkProtocolError {
  return new ChunkProtocolError(message, { phase: "protocol" });
}

// The index of the CR of the CR LF ending the line that starts at `start`,
// or -1 when it has not arrived.
function lineEnd(buffer: Buffer, start: number): number {
  const at = buffer.indexOf(LF, start);
  if (at === -1) {
    return -1;
  }
  if (at === start || buffer[at - 1] !== CR) {
    throw protocolError("a reply line must end with CR LF");
  }
  return at - 1;
}

function lengthOf(text: string, what: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(text)) {
    throw protocolError(`invalid ${what} length: ${text}`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw protocolError(`invalid ${what} length: ${text}`);
  }
  return value;
}

// Finds where the reply starting at `start` ends without building it, so a
// large reply is built once, after its last byte arrived.
function scanReply(buffer: Buffer, start: number, depth = 0, budget?: ScanBudget, shape?: ReplyShape): number | Incomplete {
  if (depth > 128) throw protocolError("reply nesting exceeds 128 levels");
  if (start >= buffer.length) {
    checkReplyEnd(start + 1, budget);
    return { need: start + 1 };
  }
  const end = lineEnd(buffer, start);
  if (end === -1) {
    checkReplyEnd(buffer.length + 1, budget);
    return { need: buffer.length + 1 };
  }
  const prefix = buffer[start];
  if (shape !== undefined) {
    if ((shape === "messages" || shape === "message") && prefix !== 0x2a) {
      throw protocolError("WATCH messages must be arrays of pairs");
    }
    if ((shape === "messagePayload" || shape === "messageChannel") && prefix !== 0x24) {
      throw protocolError("WATCH message channel and payload must be bulk strings");
    }
  }
  if (prefix === 0x3e && depth !== 0) {
    throw protocolError("push inside an aggregate reply");
  }
  // An error answers a whole statement; inside an array or map it is not data.
  if (prefix === 0x2d && depth !== 0) {
    throw protocolError("error inside an aggregate reply");
  }
  const text = buffer.toString("latin1", start + 1, end);
  const next = end + 2;
  checkReplyEnd(next, budget);
  switch (prefix) {
    case 0x2b: // +
    case 0x2d: // -
    case 0x3a: // :
    case 0x28: // ( big number
    case 0x2c: // ,
    case 0x23: // #
    case 0x5f: // _
      return next;
    case 0x24: {
      // $
      if (text === "-1" && shape !== "messageChannel" && shape !== "messagePayload") {
        return next;
      }
      const length = lengthOf(text, "bulk");
      if (shape === "messagePayload" && length > MAX_WATCH_MESSAGE_BYTES) {
        throw protocolError("WATCH message payload exceeds 16384 bytes");
      }
      if (shape === "messageChannel" && (length === 0 || length > MAX_WATCH_MESSAGE_CHANNEL_BYTES)) {
        throw protocolError("WATCH message channel must take 1 through 63 bytes");
      }
      const after = next + length + 2;
      checkReplyEnd(after, budget);
      return buffer.length < after ? { need: after } : after;
    }
    case 0x2a: // *
    case 0x3e: // >
    case 0x25: {
      // %
      if (prefix === 0x2a && text === "-1" && shape !== "messages" && shape !== "message") {
        return next;
      }
      const count = lengthOf(text, prefix === 0x25 ? "map" : prefix === 0x3e ? "push" : "array") * (prefix === 0x25 ? 2 : 1);
      if (!Number.isSafeInteger(count)) throw protocolError("aggregate length exceeds the safe integer range");
      if (shape === "messages" && count > 1) throw protocolError("a WATCH commit can publish at most one message");
      if (shape === "message" && count < 2) throw protocolError("WATCH message needs a channel and payload");
      if (budget !== undefined) {
        if (shape === "rows" && count > budget.limits.maxAreaChunks) replyLimit(budget);
        // Every child needs at least a three-byte frame and a retained reply slot.
        checkReplyEnd(next + count * 3, budget);
        if (count > budget.maxSlots - budget.slots) replyLimit(budget);
        budget.slots += count;
      }
      let at = next;
      let key: string | undefined;
      let messageIndex: number | undefined;
      for (let i = 0; i < count; i += 1) {
        const childShape = shape === undefined ? undefined : childReplyShape(shape, i, key, messageIndex);
        const scanned = scanReply(buffer, at, depth + 1, budget, childShape);
        if (typeof scanned !== "number") {
          return scanned;
        }
        if (shape === "watch" && i === 0) messageIndex = scanWatchMessageIndex(buffer, at, scanned);
        if ((shape === "page" || shape === "lookupPage") && i % 2 === 0) {
          const keyEnd = lineEnd(buffer, at);
          const keyStart = buffer[at] === 0x2b ? at + 1 : keyEnd + 2;
          const name = shape === "page" ? "chunks" : "rows";
          const keyLength = buffer[at] === 0x2b ? keyEnd - keyStart
            : buffer[at] === 0x24 && buffer.toString("latin1", at + 1, keyEnd) === (shape === "page" ? "6" : "4") ? name.length : 0;
          key = keyLength === name.length && buffer.toString("latin1", keyStart, keyStart + keyLength) === name ? name : undefined;
        }
        at = scanned;
      }
      return at;
    }
    default:
      throw protocolError(`unexpected reply type '${String.fromCharCode(prefix)}'`);
  }
}

const MAX_ATTRIBUTE_BYTES = 64 * 1024;

export type ReplyAttribute = Array<[ChunkReply, ChunkReply]>;

// Finds where the attribute before a reply ends, or zero without one.
function scanAttribute(buffer: Buffer): number | Incomplete {
  if (buffer.length === 0 || buffer[0] !== 0x7c) return 0;
  const bounded = (end: number) => {
    if (end > MAX_ATTRIBUTE_BYTES) throw protocolError(`the attribute before a reply exceeds ${MAX_ATTRIBUTE_BYTES} bytes`);
    return end;
  };
  const line = lineEnd(buffer, 0);
  if (line === -1) return { need: bounded(buffer.length + 1) };
  const count = lengthOf(buffer.toString("latin1", 1, line), "attribute") * 2;
  let at = line + 2;
  bounded(at + count * 3);
  for (let i = 0; i < count; i += 1) {
    const scanned = scanReply(buffer, at, 1);
    if (typeof scanned !== "number") return { need: bounded(scanned.need) };
    at = bounded(scanned);
  }
  return at;
}

// Builds the attribute that scanAttribute found complete.
function readAttribute(buffer: Buffer, end: number): ReplyAttribute {
  const entries: ReplyAttribute = [];
  for (let at = lineEnd(buffer, 0) + 2; at < end;) {
    const key = readReply(buffer, at);
    const value = readReply(buffer, key.end);
    entries.push([key.reply, value.reply]);
    at = value.end;
  }
  return entries;
}

// Builds the reply starting at `start`, which scanReply found complete.
function readReply(buffer: Buffer, start: number): { reply: ChunkReply; end: number } {
  const end = lineEnd(buffer, start);
  const prefix = buffer[start];
  const next = end + 2;
  switch (prefix) {
    case 0x2b:
      return { reply: { type: "simple", value: buffer.toString("utf8", start + 1, end) }, end: next };
    case 0x2d: {
      const line = buffer.toString("utf8", start + 1, end);
      const body = line.startsWith("ERR ") ? line.slice(4) : line;
      const space = body.indexOf(" ");
      return {
        reply: {
          type: "error",
          code: space === -1 ? body : body.slice(0, space),
          message: space === -1 ? "" : body.slice(space + 1),
        },
        end: next,
      };
    }
    case 0x28:
    case 0x3a: {
      const text = buffer.toString("latin1", start + 1, end);
      if (!/^-?[0-9]+$/.test(text)) {
        throw protocolError(`invalid integer reply: ${text}`);
      }
      return { reply: { type: "integer", value: BigInt(text) }, end: next };
    }
    case 0x2c: {
      const text = buffer.toString("latin1", start + 1, end);
      let value: number;
      if (text === "inf") {
        value = Number.POSITIVE_INFINITY;
      } else if (text === "-inf") {
        value = Number.NEGATIVE_INFINITY;
      } else if (text === "nan") {
        value = Number.NaN;
      } else {
        value = Number(text);
        if (text === "" || Number.isNaN(value)) {
          throw protocolError(`invalid double reply: ${text}`);
        }
      }
      return { reply: { type: "double", value }, end: next };
    }
    case 0x23: {
      const text = buffer.toString("latin1", start + 1, end);
      if (text !== "t" && text !== "f") {
        throw protocolError(`invalid boolean reply: ${text}`);
      }
      return { reply: { type: "boolean", value: text === "t" }, end: next };
    }
    case 0x5f:
      if (end !== start + 1) {
        throw protocolError("invalid null reply");
      }
      return { reply: { type: "null" }, end: next };
    case 0x24: {
      const text = buffer.toString("latin1", start + 1, end);
      if (text === "-1") {
        return { reply: { type: "null" }, end: next };
      }
      const length = lengthOf(text, "bulk");
      if (buffer[next + length] !== CR || buffer[next + length + 1] !== LF) {
        throw protocolError("a bulk reply must end with CR LF");
      }
      // A copy: the receive buffer is reused.
      return {
        reply: { type: "bulk", value: Buffer.from(buffer.subarray(next, next + length)) },
        end: next + length + 2,
      };
    }
    case 0x2a:
    case 0x3e: {
      const text = buffer.toString("latin1", start + 1, end);
      if (prefix === 0x2a && text === "-1") {
        return { reply: { type: "null" }, end: next };
      }
      const count = lengthOf(text, prefix === 0x3e ? "push" : "array");
      const items: ChunkReply[] = [];
      let at = next;
      for (let i = 0; i < count; i += 1) {
        const item = readReply(buffer, at);
        items.push(item.reply);
        at = item.end;
      }
      return { reply: { type: prefix === 0x3e ? "push" : "array", items }, end: at };
    }
    case 0x25: {
      const count = lengthOf(buffer.toString("latin1", start + 1, end), "map");
      const entries: Array<[ChunkReply, ChunkReply]> = [];
      let at = next;
      for (let i = 0; i < count; i += 1) {
        const key = readReply(buffer, at);
        const value = readReply(buffer, key.end);
        entries.push([key.reply, value.reply]);
        at = value.end;
      }
      return { reply: { type: "map", entries }, end: at };
    }
    default:
      throw protocolError(`unexpected reply type '${String.fromCharCode(prefix)}'`);
  }
}

/**
 * Reads one reply from the start of `buffer`: the reply and its size, or
 * null when it has not fully arrived. The size includes an attribute before
 * the reply. Throws `ChunkProtocolError` for bytes that are not a RESP3 reply.
 */
export function parseReply(buffer: Buffer): { reply: ChunkReply; bytesConsumed: number } | null {
  const start = scanAttribute(buffer);
  if (typeof start !== "number" || typeof scanReply(buffer, start) !== "number") {
    return null;
  }
  const { reply, end } = readReply(buffer, start);
  return { reply, bytesConsumed: end };
}

/**
 * Received bytes, read reply by reply. Bytes are copied once into a growing
 * buffer, and a reply is only built when all of it arrived.
 */
export class ReplyReader {
  private data = Buffer.alloc(0);
  private start = 0;
  private end = 0;
  // Nothing is parsed before this many bytes (from `start`) arrived.
  private need = 1;
  /** The attribute that the server sent before the last reply. */
  attribute: ReplyAttribute | null = null;

  push(chunk: Buffer): void {
    if (this.end + chunk.length > this.data.length) {
      const used = this.end - this.start;
      const grown = Buffer.allocUnsafe(Math.max(64 * 1024, 2 * (used + chunk.length)));
      this.data.copy(grown, 0, this.start, this.end);
      this.data = grown;
      this.start = 0;
      this.end = used;
    }
    chunk.copy(this.data, this.end);
    this.end += chunk.length;
  }

  /** The next complete reply, or null. */
  next(limits?: ReplyLimits, watchMessages = false, captureFeedWire = false): ChunkReply | null {
    if (limits !== undefined && (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes <= 0 || !Number.isSafeInteger(limits.maxAreaChunks) || limits.maxAreaChunks <= 0)) {
      throw protocolError("invalid GET AREA reply limits");
    }
    if (this.end - this.start < this.need) {
      return null;
    }
    const data = this.data.subarray(this.start, this.end);
    const head = scanAttribute(data);
    if (typeof head !== "number" || head === data.length) {
      this.need = typeof head === "number" ? head + 1 : head.need;
      return null;
    }
    const view = head === 0 ? data : data.subarray(head);
    const bounded = limits !== undefined && view[0] !== 0x2d && view[0] !== 0x3e;
    const shape = watchMessages && view[0] === 0x3e ? "watch" : bounded ? limits.shape : undefined;
    let budget: ScanBudget | undefined;
    if (bounded) {
      let maxSlots = MAX_REPLY_SLOTS;
      if (shape === "lookupPage" || limits.blockRowWidth !== undefined) {
        const width = limits.blockRowWidth;
        if (width === undefined || !Number.isSafeInteger(width) || width <= 0) throw protocolError("invalid GET BLOCKS reply limits");
        // Reserve the requested row entries and their cells separately from
        // the general allowance for framing and extra fields.
        maxSlots += limits.maxAreaChunks * (1 + width);
        if (!Number.isSafeInteger(maxSlots)) throw protocolError("invalid GET BLOCKS reply limits");
      }
      budget = { limits, maxSlots, slots: 0 };
    }
    const scanned = scanReply(view, 0, 0, budget, shape);
    if (typeof scanned !== "number") {
      this.need = head + scanned.need;
      return null;
    }
    this.attribute = head === 0 ? null : readAttribute(data, head);
    const { reply } = readReply(view, 0);
    if (captureFeedWire && reply.type === "push") {
      const head = reply.items[0];
      const kind = head?.type === "bulk" ? head.value.toString("utf8") : undefined;
      if (kind !== undefined && FEED_WIRE_KINDS.has(kind)) reply.wire = Buffer.from(view.subarray(0, scanned));
    }
    this.start += head + scanned;
    this.need = 1;
    if (this.start === this.end) {
      this.start = 0;
      this.end = 0;
    }
    return reply;
  }

  clear(): void {
    this.data = Buffer.alloc(0);
    this.start = 0;
    this.end = 0;
    this.need = 1;
  }
}
