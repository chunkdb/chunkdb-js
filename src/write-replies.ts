import { ChunkProtocolError, ChunkReturningDecodeError } from "./errors.js";
import type { ChunkReply } from "./protocol.js";
import { int64Of, mapOf, textOf, uint64Of, type TableLayout } from "./schema.js";
import type { ChunkAreaWriteResult, ChunkCommitRecord, ChunkCommitResult, ChunkReturnedRow, ChunkWriteResult } from "./types.js";
import { valueFromReply } from "./values.js";

function malformed(command: string, why: string): never {
  throw new ChunkProtocolError(`malformed ${command} reply: ${why}`, { phase: "protocol", command });
}

function returnedRows(layout: TableLayout, names: readonly string[] | undefined, rows: readonly ChunkReply[], command: string): ChunkReturnedRow[] {
  const columns = names === undefined ? layout.schema.columns :
    names.map((name) => layout.schema.columns.find((column) => column.name === name) ?? malformed(command, `unknown column ${name}`));
  const dims = layout.schema.dims ?? 2;
  return rows.map((row) => {
    if (row.type !== "array" || row.items.length < dims + columns.length ||
        (names === undefined && row.items.length !== dims + columns.length)) {
      return malformed(command, "a row does not match the columns");
    }
    const { items } = row;
    const axis = (i: number) => int64Of(items[i], ["x", "y", "z"][i], command);
    return {
      x: axis(0), y: axis(1), ...(dims === 3 ? { z: axis(2) } : {}),
      values: Object.fromEntries(columns.map((column, i) => [column.name, valueFromReply(column, items[dims + i])])),
    };
  });
}

/** `{applied, version, rows}` of a block write with RETURNING. */
export function parseWriteResult(layout: TableLayout, names: readonly string[] | undefined, reply: ChunkReply, command: string): ChunkWriteResult {
  const entries = mapOf(reply, command);
  const applied = entries.get("applied"), version = entries.get("version"), rows = entries.get("rows");
  if (applied?.type !== "boolean" || version === undefined || (rows?.type !== "array" && rows?.type !== "null")) {
    return malformed(command, "expected applied, version and rows");
  }
  const confirmed = version.type === "null" ? null : uint64Of(version, "version", command);
  // The server keeps no rows for the repeat of a request ID.
  if (rows.type === "null") return { applied: applied.value, version: confirmed, rows: [], repeated: true };
  try {
    if (!applied.value && rows.items.length !== 0) return malformed(command, "a refused write returned rows");
    return { applied: applied.value, version: confirmed, rows: returnedRows(layout, names, rows.items, command) };
  } catch (cause) {
    throw new ChunkReturningDecodeError(command, applied.value, confirmed, rows.items, cause);
  }
}

/** `{chunks, blocks, versions[, rows]}` of an area write or SET CHUNKS. */
export function parseAreaWrite(layout: TableLayout, returning: { names?: readonly string[] } | undefined, reply: ChunkReply, command: string): ChunkAreaWriteResult {
  const entries = mapOf(reply, command);
  const field = (name: string) => entries.get(name) ?? malformed(command, `missing ${name}`);
  const count = (name: string) => uint64Of(field(name), name, command);
  const dims = layout.schema.dims ?? 2, list = field("versions");
  if (list.type !== "array" && list.type !== "null") return malformed(command, "versions is not an array");
  const versions = list.type === "null" ? null : list.items.map((item) => {
    if (item.type !== "array" || item.items.length < dims + 1) return malformed(command, "invalid versions entry");
    const axis = (i: number) => int64Of(item.items[i], ["cx", "cy", "cz"][i], command);
    return { cx: axis(0), cy: axis(1), ...(dims === 3 ? { cz: axis(2) } : {}), version: uint64Of(item.items[dims], "version", command) };
  });
  const result: ChunkAreaWriteResult = { chunks: count("chunks"), blocks: count("blocks"), versions };
  if (returning === undefined) return result;
  const rows = field("rows");
  if (rows.type !== "array") return malformed(command, "rows is not an array");
  try {
    return { ...result, rows: returnedRows(layout, returning.names, rows.items, command) };
  } catch (cause) {
    throw new ChunkReturningDecodeError(command, true, versions?.[0]?.version ?? null, rows.items, cause);
  }
}

function commitVersions(reply: ChunkReply | undefined, command: string): Record<string, bigint | null> {
  if (reply?.type !== "map") return malformed(command, "versions is not a map");
  return Object.fromEntries(reply.entries.map(([table, revision]) =>
    [textOf(table, "table name", command), revision.type === "null" ? null : uint64Of(revision, "revision", command)]));
}

/** COMMIT answers null, one revision, or `{txn, versions}` for several tables and for BEGIN ID. */
export function parseCommit(reply: ChunkReply): ChunkCommitResult | null {
  const command = "COMMIT";
  if (reply.type === "null") return null;
  if (reply.type !== "map") return { version: uint64Of(reply, "table revision", command), txn: null, versions: null };
  const fields = mapOf(reply, command);
  return commitResult({
    txn: uint64Of(fields.get("txn") ?? malformed(command, "missing txn"), "txn", command),
    versions: commitVersions(fields.get("versions"), command),
  });
}

/** SHOW COMMIT: null for an ID without a known commit. */
export function parseCommitRecord(reply: ChunkReply): ChunkCommitRecord | null {
  const command = "SHOW COMMIT";
  if (reply.type === "null") return null;
  const fields = mapOf(reply, command);
  const field = (name: string) => fields.get(name) ?? malformed(command, `missing ${name}`);
  return { txn: uint64Of(field("txn"), "txn", command), versions: commitVersions(field("versions"), command),
    durability: textOf(field("durability"), "durability", command) };
}

export function commitResult({ txn, versions }: Pick<ChunkCommitRecord, "txn" | "versions">): ChunkCommitResult {
  const revisions = Object.values(versions);
  return { version: revisions.length === 1 ? revisions[0] : null, txn, versions };
}

/** The one value `transaction()` resolves: the table's revision, or the highest of several tables. */
export function commitVersion(result: ChunkCommitResult | null): bigint | null {
  if (result === null || result.versions === null) return result?.version ?? null;
  return Object.values(result.versions).reduce((highest, revision) =>
    revision !== null && (highest === null || revision > highest) ? revision : highest, null);
}
