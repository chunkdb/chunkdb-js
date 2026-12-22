import { requestError } from "./values.js";
import { ChunkProtocolError } from "./errors.js";
import type { ChunkReply, PushReply } from "./protocol.js";
import { epochOf, int64Of, mapOf, schemaVersionOf, textOf, uint64Of } from "./schema.js";
import type {
  ChunkPosition,
  ChunkReplicationChunk,
  ChunkReplicationCollectEvent,
  ChunkReplicationCompactEvent,
  ChunkReplicationEvent,
  ChunkReplicationRow,
  ChunkReplicationSchemaStep,
  ChunkTransactionTable,
} from "./types.js";

export function replicationFrame(wire: Uint8Array, command: string): Uint8Array {
  if (!(wire instanceof Uint8Array) || wire.byteLength === 0) throw requestError(`${command} needs a replication frame`, command);
  return wire;
}

const FRAME_HEAD = /^>\d+\r\n(?:\+|\$\d+\r\n)([a-z]+)\r\n(?:(?:\+|\$32\r\n)([0-9a-f]{32})\r\n)?/;

/** The kind and table epoch of a push. The server checks everything else. */
export function frameHead(wire: Uint8Array): { kind?: string; epoch?: string } {
  const match = FRAME_HEAD.exec(Buffer.from(wire.buffer, wire.byteOffset, Math.min(wire.byteLength, 128)).toString("latin1"));
  return { kind: match?.[1], epoch: match?.[2] };
}

/** `txn_tables` of a push: the `[table, epoch]` pairs of a cross-table transaction. */
export function transactionTables(reply: ChunkReply | undefined): ChunkTransactionTable[] {
  return array(reply ?? invalid("a cross-table transaction needs txn_tables"), "txn_tables").map((item) => {
    const pair = array(item, "txn_tables entry");
    if (pair.length < 2) return invalid("incomplete txn_tables entry");
    return { table: textOf(pair[0], "table name", COMMAND), epoch: epochOf(pair[1], COMMAND) };
  });
}

const COMMAND = "WATCH";

function invalid(message: string): never {
  throw new ChunkProtocolError(`malformed feed push: ${message}`, { phase: "protocol", command: COMMAND });
}

function array(reply: ChunkReply, what: string): ChunkReply[] {
  if (reply.type !== "array") return invalid(`${what} is not an array`);
  return reply.items;
}

function bytes(reply: ChunkReply): Buffer | null {
  if (reply.type === "null") return null;
  if (reply.type !== "bulk") return invalid("expected parameter bytes, form bytes or null");
  return reply.value;
}

function row(reply: ChunkReply): ChunkReplicationRow | null {
  return reply.type === "null" ? null : array(reply, "row").map(bytes);
}

function uint(reply: ChunkReply, what: string): bigint {
  return uint64Of(reply, what, COMMAND);
}

function coordinates(items: ChunkReply[], dims: number): [bigint, bigint] | [bigint, bigint, bigint] {
  const x = int64Of(items[0], "x coordinate", COMMAND);
  const y = int64Of(items[1], "y coordinate", COMMAND);
  return dims === 3 ? [x, y, int64Of(items[2], "z coordinate", COMMAND)] : [x, y];
}

export function replicationSteps(reply: ChunkReply): ChunkReplicationSchemaStep[] {
  return array(reply, "step").map((item) => {
    const fields = mapOf(item, COMMAND);
    const field = (key: string) => fields.get(key) ?? invalid(`schema step missing ${key}`);
    const kind = textOf(field("kind"), "step kind", COMMAND);
    if (kind === "add_check" || kind === "drop_check") {
      const check = mapOf(field("check"), COMMAND);
      return { kind, check: {
        name: textOf(check.get("name") ?? invalid("check missing name"), "check name", COMMAND),
        expression: textOf(check.get("expression") ?? invalid("check missing expression"), "check expression", COMMAND),
      } };
    }
    const column = { columnId: uint(field("column_id"), "column id"), default: bytes(field("default")) };
    switch (kind) {
      case "add": case "drop": case "rename": case "attributes":
      case "chunk_add": case "chunk_drop": case "chunk_rename": case "chunk_attributes":
        return { kind, ...column };
      case "retype": case "chunk_retype": {
        const conversion = textOf(field("conversion"), "conversion", COMMAND);
        if (conversion !== "exact" && conversion !== "clamp" && conversion !== "default" && conversion !== "truncate") {
          return invalid("unknown conversion");
        }
        return { kind, ...column, conversion };
      }
      default:
        return invalid("unknown schema step kind");
    }
  });
}

export function decodeReplication(kind: "replication" | "collect" | "compact", push: PushReply, position: ChunkPosition, tableDims?: 2 | 3):
    ChunkReplicationEvent | ChunkReplicationCollectEvent | ChunkReplicationCompactEvent {
  const { items, wire } = push;
  const frame = wire === undefined ? {} : { wire };
  if (kind === "compact") {
    if (items.length < 4) return invalid("incorrect compact length");
    return { kind, position, before: uint(items[3], "compaction bound"), ...frame };
  }
  if (kind === "collect") {
    if (items.length < 4) return invalid("incorrect collect length");
    const rows = array(items[3], "collected chunks");
    if (rows.length === 0) return { kind, position, chunks: [], ...frame };
    if (tableDims === undefined) return invalid("collect needs table dimensions");
    const chunks = rows.map((item) => {
      const values = array(item, "collected chunk");
      const dims = tableDims;
      if (values.length < dims + 2) return invalid("incorrect collected chunk length");
      const [cx, cy, cz] = coordinates(values, dims);
      return { cx, cy, ...(cz === undefined ? {} : { cz }), version: uint(values[dims], "chunk version"),
        commitTimeMs: uint(values[dims + 1], "chunk commit time") };
    });
    return { kind, position, chunks, ...frame };
  }
  if (wire === undefined || items.length < 10) return invalid("incorrect commit length");
  const txn = items[8].type === "null" ? null : uint(items[8], "transaction ID");
  const tables = txn === null ? undefined : transactionTables(items[9]);
  if (tables !== undefined && !tables.some(({ epoch }) => epoch === position.epoch)) return invalid("txn_tables does not list the watched table");
  const chunks = array(items[6], "chunks").map((item): ChunkReplicationChunk => {
    const fields = array(item, "chunk");
    const dims = tableDims ?? (fields[3]?.type === "integer" ? 3 : 2);
    if (fields.length < dims + 3) return invalid("incorrect chunk length");
    const [cx, cy, cz] = coordinates(fields, dims);
    const version = uint(fields[dims], "chunk version");
    if (version !== position.revision) return invalid("chunk version differs from commit revision");
    const chunk = { cx, cy, ...(cz === undefined ? {} : { cz }), version };
    const encoding = textOf(fields[dims + 1], "chunk encoding", COMMAND);
    const data = fields[dims + 2];
    if (encoding === "form") return { ...chunk, kind: "form", form: bytes(data) };
    if (encoding !== "rows") return invalid("unknown chunk encoding");
    const rows = array(data, "chunk rows");
    if (rows.length < 2) return invalid("incorrect chunk rows length");
    const blocks = array(rows[0], "blocks").map((item) => {
      const block = array(item, "block");
      if (block.length < dims + 1) return invalid("incorrect block length");
      const [x, y, z] = coordinates(block, dims);
      return { x, y, ...(z === undefined ? {} : { z }), after: row(block[dims]) };
    });
    return { ...chunk, kind: "rows", blocks, chunkRow: row(rows[1]) };
  });
  return { kind, position, chunks, wire, tag: bytes(items[7]), txn, ...(tables && { txnTables: tables }), commitTimeMs: uint(items[3], "commit time"),
    user: items[4].type === "null" ? null : textOf(items[4], "user", COMMAND),
    schemaVersion: schemaVersionOf(items[5], COMMAND) };
}
