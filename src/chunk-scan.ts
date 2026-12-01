import { ChunkProtocolError } from "./errors.js";
import type { ChunkReply } from "./protocol.js";
import { epochOf, isInt64, mapOf, uint64Of } from "./schema.js";
import type { TableLayout } from "./schema.js";
import type { ChunkCoord, ChunkCoord3D, ChunkScanEntry3D, ChunkScanOptions, ChunkScanOptions3D, ChunkScanPage, ChunkScanPage3D } from "./types.js";
import { checkDecodedChunkCells, decodeSectionedChunk } from "./sectioned-chunk.js";

export interface ScanDecodeOptions {
  dims: 2 | 3;
  after?: readonly bigint[];
  since?: bigint;
  limit?: number;
  withData: boolean;
  epoch?: string;
  indexes: readonly number[];
  /** The scan has WHERE or BLOCKS: the reply carries `after` and a page may be empty. */
  filtered?: boolean;
}

function bad(message: string): never { throw new ChunkProtocolError(message, { phase: "protocol", command: "SCAN CHUNKS" }); }

function axis(reply: ChunkReply): bigint {
  if (reply.type !== "integer" || !isInt64(reply.value)) bad("invalid scan coordinate");
  return reply.value;
}

function less(left: readonly bigint[], right: readonly bigint[]): boolean {
  for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return left[i] < right[i];
  return false;
}

/** Decode retained versions independently from nullable tombstone bodies. */
export function decodeChunkScanPage(layout: TableLayout, reply: ChunkReply, options: ScanDecodeOptions): ChunkScanPage3D {
  const command = "SCAN CHUNKS", fields = mapOf(reply, command);
  const rows = fields.get("chunks"), more = fields.get("more"), epoch = fields.get("epoch"), position = fields.get("position"), floor = fields.get("retained_deletion_floor");
  if (rows?.type !== "array" || more?.type !== "boolean" || epoch === undefined || position === undefined || floor === undefined) bad("missing scan page fields");
  const lifetime = epochOf(epoch, command), retainedDeletionFloor = uint64Of(floor, "retained deletion floor", command);
  if ((options.epoch !== undefined && lifetime !== options.epoch) || (layout.schema.epoch !== undefined && lifetime !== layout.schema.epoch.toLowerCase())) bad("table epoch changed during scan");
  if (options.since !== undefined && options.since < retainedDeletionFloor) bad("scan history precedes the retained deletion floor");
  if (options.limit !== undefined && rows.items.length > options.limit) bad("scan page exceeds the requested limit");
  const frontier = position.type === "null" ? null : uint64Of(position, "completed frontier", command);
  if (options.withData) {
    let forms = 0;
    for (const row of rows.items) {
      if (row.type !== "array" || row.items.length < options.dims + 2) bad("invalid scan entry arity");
      const form = row.items[options.dims + 1];
      if (form.type === "bulk") forms += 1;
      else if (form.type !== "null" || options.since === undefined) bad("invalid scan form or tombstone");
    }
    checkDecodedChunkCells(layout, options.indexes, forms, command);
  }
  const chunks: ChunkScanEntry3D[] = [];
  let previous = options.after;
  for (const row of rows.items) {
    if (row.type !== "array" || row.items.length < options.dims + 1 + (options.withData ? 1 : 0)) bad("invalid scan entry arity");
    const point = row.items.slice(0, options.dims).map(axis);
    if (previous !== undefined && !less(previous, point)) bad("scan coordinates do not advance in order");
    previous = point;
    const version = uint64Of(row.items[options.dims], "retained chunk version", command, false);
    if (options.since !== undefined && version <= options.since) bad("scan entry does not advance the requested revision");
    const entry: ChunkScanEntry3D = { cx: point[0], cy: point[1], cz: options.dims === 3 ? point[2] : 0n, version };
    if (options.withData) {
      const form = row.items[options.dims + 1];
      entry.deleted = form.type === "null";
      if (form.type === "null") {
        if (options.since === undefined) bad("ordinary scan contains a tombstone");
        entry.chunk = null;
      } else {
        if (form.type !== "bulk") bad("scan data is neither a form nor a tombstone");
        entry.chunk = decodeSectionedChunk(layout, form.value, options.indexes);
        if (entry.chunk.version !== version) bad("chunk form and scan version differ");
      }
    }
    chunks.push(entry);
  }
  const page: ChunkScanPage3D = { chunks, more: more.value, epoch: lifetime, position: frontier, retainedDeletionFloor };
  if (options.filtered === true) {
    const next = fields.get("after");
    if (next === undefined) bad("missing after in a filtered scan");
    if (next.type !== "null") {
      if (next.type !== "array" || next.items.length !== options.dims) bad("invalid after coordinate");
      const point = next.items.map(axis);
      if ((options.after !== undefined && !less(options.after, point)) || (previous !== undefined && less(point, previous))) bad("invalid after coordinate");
      page.after = { cx: point[0], cy: point[1], cz: options.dims === 3 ? point[2] : 0n };
    }
    if (more.value !== (page.after !== undefined)) bad("after and more disagree");
    return page;
  }
  if (more.value && chunks.length === 0) bad("empty scan page reports more");
  return page;
}

export async function* scanAllChunks(source: { scanChunks(options: ChunkScanOptions): Promise<ChunkScanPage> },
  options: Omit<ChunkScanOptions, "after">): AsyncGenerator<ChunkCoord, void, undefined> {
  let after: ChunkCoord | undefined;
  while (true) {
    const page = await source.scanChunks({ ...options, after });
    for (const { cx, cy } of page.chunks) { after = { cx, cy }; yield { cx, cy }; }
    if (!page.more || page.chunks.length === 0) return;
  }
}

export async function* scanAllChunks3D(source: { scanChunks3D(options: ChunkScanOptions3D): Promise<ChunkScanPage3D> },
  options: Omit<ChunkScanOptions3D, "after" | "since" | "withData" | "columns" | "where" | "blocks">): AsyncGenerator<ChunkCoord3D, void, undefined> {
  let after: ChunkCoord3D | undefined;
  let epoch = options.epoch;
  while (true) {
    const page = await source.scanChunks3D({ table: options.table, limit: options.limit, area: options.area, epoch, after });
    epoch ??= page.epoch;
    for (const { cx, cy, cz } of page.chunks) { after = { cx, cy, cz }; yield { cx, cy, cz }; }
    if (!page.more) return;
  }
}
