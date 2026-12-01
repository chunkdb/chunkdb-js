import { isUtf8 } from "node:buffer";
import { captureAreaPage, type AreaPageRequest } from "./area-page.js";
import { ChunkProtocolError } from "./errors.js";
import type { ChunkReply } from "./protocol.js";
import { int64Of, mapOf, uint64Of } from "./schema.js";
import type { ChunkBlockLookupOptions, ChunkBlockLookupPage, ChunkBlockPoint, ChunkBlockPointsOptions, ChunkBlockPointsResult, ChunkBlockReadResult, ChunkBlockRange, ChunkBlockRangeOptions, ChunkColumn, ChunkSize } from "./types.js";
import { checkInt64Coordinate, formatLiteral, requestError, StaleSchemaError, valueFromReply } from "./values.js";

export const BLOCK_LOOKUP = "GET BLOCKS";
const MAX_LOOKUP_ROWS = 1024;

export function blockLookupOptions(options: ChunkBlockLookupOptions): { suffix: string; limit: number } {
  const limit = options.limit ?? MAX_LOOKUP_ROWS;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LOOKUP_ROWS) {
    throw requestError("GET BLOCKS limit must be an integer from 1 to 1024", BLOCK_LOOKUP);
  }
  if (options.after !== undefined && (typeof options.after !== "string" || options.after.length === 0)) {
    throw requestError("GET BLOCKS needs a nonempty cursor", BLOCK_LOOKUP);
  }
  if (options.allowScan !== undefined && typeof options.allowScan !== "boolean") {
    throw requestError("allowScan must be a boolean", BLOCK_LOOKUP);
  }
  const suffix = (options.limit === undefined ? "" : ` LIMIT ${limit}`) +
    (options.after === undefined ? "" : ` AFTER ${formatLiteral(options.after)}`) +
    (options.allowScan === true ? " ALLOW SCAN" : "");
  return { suffix, limit };
}

export function blockBounds(range: ChunkBlockRange, dims: number, command: string): [bigint[], bigint[]] {
  const [from, to] = range;
  if ((dims !== 2 && dims !== 3) || from.length !== dims || to.length !== dims) throw requestError("block range has the wrong table dimensionality", command);
  const first = from.map((axis) => checkInt64Coordinate(axis, "block coordinate"));
  const last = to.map((axis) => checkInt64Coordinate(axis, "block coordinate"));
  if (first.some((axis, i) => axis > last[i])) throw requestError("block range endpoints must be ordered", command);
  return [first, last];
}

/** The selector is in blocks, but LIMIT and the cursor are in chunk cells. */
export function blockRangeRequest(range: ChunkBlockRange, options: ChunkBlockRangeOptions, size: ChunkSize): AreaPageRequest {
  const dims = size.depth === undefined ? 2 : 3;
  const [first, last] = blockBounds(range, dims, BLOCK_LOOKUP);
  const floorChunk = (coordinate: bigint, side: number) => {
    const divisor = BigInt(side);
    return coordinate / divisor - (coordinate % divisor < 0n ? 1n : 0n);
  };
  const chunks = (point: bigint[]) => ({
    cx: floorChunk(point[0], size.width), cy: floorChunk(point[1], size.height),
    ...(size.depth === undefined ? {} : { cz: floorChunk(point[2], size.depth) }),
  });
  const a = chunks(first), b = chunks(last);
  const area = { cx0: a.cx, cy0: a.cy, cx1: b.cx, cy1: b.cy,
    ...(a.cz === undefined ? {} : { cz0: a.cz, cz1: b.cz! }) };
  const request = captureAreaPage(area, options, dims);
  return { ...request, clause: `${first.join(" ")} TO ${last.join(" ")}` };
}

export function decodeBlockLookup(reply: ChunkReply, dims: number, columns: readonly ChunkColumn[], limit: number): ChunkBlockLookupPage {
  const fields = mapOf(reply, BLOCK_LOOKUP);
  const rows = fields.get("rows"), more = fields.get("more"), after = fields.get("after");
  if (rows?.type !== "array" || rows.items.length > limit || more?.type !== "boolean" ||
      (more.value ? after?.type !== "bulk" || after.value.length === 0 || !isUtf8(after.value) : after?.type !== "null")) {
    throw new ChunkProtocolError("malformed GET BLOCKS page", { phase: "protocol", command: BLOCK_LOOKUP });
  }
  return {
    rows: rows.items.map((row) => {
      if (row.type !== "array" || row.items.length < dims + columns.length) {
        throw new ChunkProtocolError("malformed GET BLOCKS row", { phase: "protocol", command: BLOCK_LOOKUP });
      }
      return {
        x: int64Of(row.items[0], "x", BLOCK_LOOKUP),
        y: int64Of(row.items[1], "y", BLOCK_LOOKUP),
        ...(dims === 3 ? { z: int64Of(row.items[2], "z", BLOCK_LOOKUP) } : {}),
        values: Object.fromEntries(columns.map((column, i) => [column.name, valueFromReply(column, row.items[dims + i])])),
      };
    }),
    more: more.value,
    after: after?.type === "bulk" ? after.value.toString("utf8") : null,
  };
}

export function blockPointClause(point: ChunkBlockPoint): string {
  if (point.length !== 2 && point.length !== 3) throw requestError("a block point needs two or three axes");
  return point.map((axis) => checkInt64Coordinate(axis, "block coordinate")).join(" ");
}

export function blockPointsClause(points: readonly ChunkBlockPoint[]): string {
  if (points.length < 1 || points.length > MAX_LOOKUP_ROWS) throw requestError("GET BLOCKS takes 1 through 1024 points", BLOCK_LOOKUP);
  const dims = points[0].length;
  return points.map((point) => {
    if (point.length !== dims) throw requestError("GET BLOCKS points need the same number of axes", BLOCK_LOOKUP);
    return `(${blockPointClause(point)})`;
  }).join(", ");
}

function blockReadItems(reply: ChunkReply, count: number, command: string): ChunkReply[] {
  if (reply.type !== "array" || reply.items.length < count) {
    throw new ChunkProtocolError(`malformed ${command} reply: expected at least ${count} fields`, { phase: "protocol", command });
  }
  return reply.items;
}

function blockReadSchema(reply: ChunkReply, expected: bigint, command: string): bigint {
  const version = uint64Of(reply, "schema version", command);
  if (version !== expected) throw new StaleSchemaError(`${command} schema version differs from cached schema`, { phase: "protocol", command });
  return version;
}

export function decodeBlockRead(reply: ChunkReply, columns: readonly ChunkColumn[], withVersion: boolean, withSchema: boolean,
  expectedSchema: bigint, command: string): ChunkBlockReadResult {
  const count = Number(withVersion) + Number(withSchema);
  const items = count === 0 ? undefined : blockReadItems(reply, count + 1, command);
  const version = withVersion ? items![0].type === "null" ? null : uint64Of(items![0], "chunk version", command) : undefined;
  const schemaVersion = withSchema ? blockReadSchema(items![Number(withVersion)], expectedSchema, command) : undefined;
  const row = items === undefined ? reply : items[count];
  const values = row.type === "null" ? null : blockReadItems(row, columns.length, command);
  return {
    row: values === null ? null : Object.fromEntries(columns.map((column, i) => [column.name, valueFromReply(column, values[i])])),
    ...(version === undefined ? {} : { version }),
    ...(schemaVersion === undefined ? {} : { schemaVersion }),
  };
}

export function decodeBlockPoints(reply: ChunkReply, columns: readonly ChunkColumn[], count: number,
  options: ChunkBlockPointsOptions, expectedSchema: bigint): ChunkBlockPointsResult {
  let schemaVersion: bigint | undefined;
  if (options.withSchema) {
    const items = blockReadItems(reply, 2, BLOCK_LOOKUP);
    schemaVersion = blockReadSchema(items[0], expectedSchema, BLOCK_LOOKUP);
    reply = items[1];
  }
  if (reply.type !== "array" || reply.items.length !== count) {
    throw new ChunkProtocolError("malformed GET BLOCKS reply: expected one entry per point", { phase: "protocol", command: BLOCK_LOOKUP });
  }
  const entries = reply.items.map((item) => decodeBlockRead(item, columns, options.withVersion === true, false, expectedSchema, BLOCK_LOOKUP));
  return { entries, ...(schemaVersion === undefined ? {} : { schemaVersion }) };
}
