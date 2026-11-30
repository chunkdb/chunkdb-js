import { isUtf8 } from "node:buffer";
import { captureAreaPage, type AreaPageRequest } from "./area-page.js";
import { ChunkProtocolError } from "./errors.js";
import type { ChunkReply } from "./protocol.js";
import { int64Of, mapOf } from "./schema.js";
import type { ChunkBlockLookupOptions, ChunkBlockLookupPage, ChunkBlockRange, ChunkBlockRangeOptions, ChunkColumn, ChunkSize } from "./types.js";
import { checkInt64Coordinate, formatLiteral, requestError, valueFromReply } from "./values.js";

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

/** The selector is in blocks, but LIMIT and the cursor are in chunk cells. */
export function blockRangeRequest(range: ChunkBlockRange, options: ChunkBlockRangeOptions, size: ChunkSize): AreaPageRequest {
  const [from, to] = range;
  const dims = size.depth === undefined ? 2 : 3;
  if (from.length !== dims || to.length !== dims) throw requestError("GET BLOCKS range has the wrong table dimensionality", BLOCK_LOOKUP);
  const first = from.map((axis) => checkInt64Coordinate(axis, "block coordinate"));
  const last = to.map((axis) => checkInt64Coordinate(axis, "block coordinate"));
  if (first.some((axis, i) => axis > last[i])) throw requestError("GET BLOCKS range endpoints must be ordered", BLOCK_LOOKUP);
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
