import { ChunkProtocolError } from "./errors.js";
import type { ChunkReply } from "./protocol.js";
import type { ReplyLimits } from "./protocol.js";
import type { ChunkArea2D, ChunkArea3D, ChunkAreaPageOptions, ChunkAreaPageOptions3D, ChunkAxis } from "./types.js";
import { checkInt64Coordinate, ChunkBits, requestError } from "./values.js";

const MIN = -(1n << 63n), MAX = (1n << 63n) - 1n;
type Point = bigint[];
type Area = ChunkArea2D | ChunkArea3D;
type Options = ChunkAreaPageOptions | ChunkAreaPageOptions3D;

/** Inspect valid raw area clauses without confusing column or table identifiers with them. */
export function rawAreaReplyOptions(statement: string): { shape?: ReplyLimits["shape"]; limit?: number } {
  const words = (statement.match(/"(?:[^"]|"")*"|'(?:[^']|'')*'|[a-zA-Z_][a-zA-Z_0-9]*|-?[0-9]+|[^\s]/g) ?? []).map((word) => word.startsWith('"') || word.startsWith("'") ? "?" : word.toUpperCase());
  const from = words.indexOf("FROM", 2);
  if (from < 0 || from + 1 >= words.length) return {};
  let at = from + 2;
  if (words[at] === "COLUMNS") { at += 2; if (at > words.length) return {}; while (words[at] === ",") { at += 2; if (at > words.length) return {}; } }
  let page = false, schema = false, limit: number | undefined;
  while (at < words.length) {
    if (words[at] === "LIMIT") {
      if (!/^[0-9]+$/.test(words[at + 1] ?? "")) return {};
      const parsed = Number(words[at + 1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) limit = parsed;
      page = true; at += 2;
    } else if (words[at] === "AFTER") {
      page = true; at += 1; let axes = 0;
      while (/^[+-]?[0-9]+$/.test(words[at] ?? "")) { at += 1; axes += 1; }
      if (axes !== 2 && axes !== 3) return {};
    } else if (words[at] === "WITH" && words[at + 1] === "SCHEMA") { schema = true; at += 2; }
    else return {};
  }
  return { shape: schema ? page ? "schemaPage" : "schemaRows" : page ? "page" : "rows", limit };
}

/**
 * The chunks of the box from first to last. With a radius only those within it
 * of center: the box is then `within`, or every coordinate without it.
 */
export interface AreaPageRequest {
  dims: 2 | 3;
  first: Point;
  last: Point;
  center: Point;
  radius?: bigint;
  within: boolean;
  after?: Point;
  limit?: number;
  options: Options;
  clause: string;
}

function axis(value: unknown): bigint {
  if (typeof value !== "bigint" && (typeof value !== "number" || !Number.isSafeInteger(value))) throw requestError("GET AREA coordinates must be int64 values", "GET AREA");
  const result = BigInt(value);
  if (result < MIN || result > MAX) throw requestError("GET AREA coordinate is outside int64", "GET AREA");
  return result;
}

/** The corners of `within`, or undefined for an area without it. */
function clipBox(area: object, dims: number, command: string): [Point, Point] | undefined {
  const { within } = area as { within?: Record<string, ChunkAxis> };
  if (within === undefined) return undefined;
  if (!("radius" in area)) throw requestError("within needs a center and a radius", command);
  if (("cz0" in within || "cz1" in within) !== (dims === 3)) throw requestError("within and the center have different dimensions", command);
  const corner = (side: 0 | 1) => ["cx", "cy", "cz"].slice(0, dims).map((name) => checkInt64Coordinate(within[`${name}${side}`], `within.${name}${side}`));
  const first = corner(0), last = corner(1);
  if (first.some((value, i) => value > last[i])) throw requestError("within corners must be ordered", command);
  return [first, last];
}

/** ` WITHIN a TO b`, or nothing for an area without `within`. */
export function withinClause(area: object, dims: number, command: string): string {
  const box = clipBox(area, dims, command);
  return box === undefined ? "" : ` WITHIN ${box[0].join(" ")} TO ${box[1].join(" ")}`;
}

/** Copy before entering a client or pool queue; cursors never alias caller state. */
export function copyAreaPageArguments<A extends Area, O extends Options>(area: A, options: O): { area: A; options: O } {
  const within = "within" in area && area.within !== undefined ? { within: { ...area.within } } : {};
  return { area: { ...area, ...within }, options: { ...options, ...(options.after === undefined ? {} : { after: { ...options.after } }), ...(options.columns === undefined ? {} : { columns: [...options.columns] }),
    ...(options.where === undefined ? {} : { where: { text: options.where.text, args: options.where.args?.map(({ column, value }) => ({
      column,
      value: value instanceof Uint8Array ? Buffer.from(value) : value instanceof ChunkBits ? new ChunkBits(value.length, value.toBytes()) : value,
    })) } }) } };
}

export function captureAreaPage(area: Area, options: Options, dims: 2 | 3): AreaPageRequest {
  ({ area, options } = copyAreaPageArguments(area, options));
  const record = area as unknown as Record<string, unknown>, axes = ["cx", "cy", "cz"].slice(0, dims);
  if (dims === 2 && ("cz" in record || "cz0" in record || "cz1" in record)) throw requestError("GET AREA requires two coordinate axes", "GET AREA");
  const around = "radius" in record;
  const clip = clipBox(area, dims, "GET AREA");
  const center = axes.map((name) => around ? axis(record[name]) : 0n);
  const [first, last] = clip ?? (around ? [axes.map(() => MIN), axes.map(() => MAX)]
    : [axes.map((name) => axis(record[`${name}0`])), axes.map((name) => axis(record[`${name}1`]))]);
  if (first.some((value, i) => value > last[i])) throw requestError("GET AREA endpoints must be ordered", "GET AREA");
  const radius = around ? axis(record.radius) : undefined;
  if (radius !== undefined && radius < 0n) throw requestError("GET AREA radius must be nonnegative", "GET AREA");
  const limit = options.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) throw requestError("GET AREA limit must be a positive safe integer", "GET AREA");
  let after: Point | undefined;
  if (options.after !== undefined) {
    const cursor = options.after as unknown as Record<string, unknown>;
    if (dims === 2 && "cz" in cursor) throw requestError("GET AREA cursor has the wrong coordinate arity", "GET AREA");
    after = axes.map((name) => axis(cursor[name]));
  }
  return { dims, first, last, center, radius, within: clip !== undefined, after, limit, options,
    clause: around ? `AROUND ${center.join(" ")} RADIUS ${radius}${withinClause(area, dims, "GET AREA")}` : `${first.join(" ")} TO ${last.join(" ")}` };
}

function compare(a: Point, b: Point): number {
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

function contains(request: AreaPageRequest, point: Point): boolean {
  return point.length === request.dims && point.every((v, i) => v >= request.first[i] && v <= request.last[i]) &&
    (request.radius === undefined || radiusLeft(request, request.radius, point) >= 0n);
}

/** The square of the radius without the squared distances of every axis but `except`; negative if they already exceed it. */
function radiusLeft(request: AreaPageRequest, radius: bigint, point: Point, except?: number): bigint {
  return point.reduce((left, v, i) => i === except ? left : left - (v - request.center[i]) ** 2n, radius ** 2n);
}

/** The cell of the box closest to the center of a ball. The ball has a cell in the box only if it has this one. */
function nearest(request: AreaPageRequest): Point {
  return request.center.map((v, i) => v < request.first[i] ? request.first[i] : v > request.last[i] ? request.last[i] : v);
}

function sqrt(n: bigint, hi: bigint): bigint {
  let lo = 0n;
  while (lo < hi) { const mid = (lo + hi + 1n) >> 1n; if (mid * mid <= n) lo = mid; else hi = mid - 1n; }
  return lo;
}

/** The lowest and highest value of an axis among the cells that share the earlier axes of `point`. Such a cell must exist. */
function bounds(request: AreaPageRequest, point: Point, at: number): [bigint, bigint] {
  const first = request.first[at], last = request.last[at];
  if (request.radius === undefined) return [first, last];
  const closest = nearest(request).map((v, i) => i < at ? point[i] : v);
  const reach = sqrt(radiusLeft(request, request.radius, closest, at), request.radius), low = request.center[at] - reach, high = request.center[at] + reach;
  return [low > first ? low : first, high < last ? high : last];
}

/** The first cell that shares the axes of `point`. */
function lowest(request: AreaPageRequest, point: Point): Point {
  while (point.length < request.dims) point.push(bounds(request, point, point.length)[0]);
  return point;
}

/** The first requested cell, or null without one. */
function firstPoint(request: AreaPageRequest): Point | null {
  if (!contains(request, nearest(request))) return null;
  return request.after === undefined ? lowest(request, []) : nextPoint(request, request.after);
}

/** The first cell after `previous`, which can lie outside the area, or null without one. The area must have a cell. */
function nextPoint(request: AreaPageRequest, previous: Point): Point | null {
  const highest: Point = [];
  for (let at = 0; at < request.dims; at += 1) {
    const [first, last] = bounds(request, previous, at);
    if (previous[at] < first) return lowest(request, previous.slice(0, at));
    if (previous[at] > last) break;
    highest.push(last);
  }
  for (let at = highest.length - 1; at >= 0; at -= 1) {
    if (previous[at] < highest[at]) return lowest(request, [...previous.slice(0, at), previous[at] + 1n]);
  }
  return null;
}

function bad(command: string, message: string): never { throw new ChunkProtocolError(`${command} page: ${message}`, { phase: "protocol", command }); }
function pointOf(reply: ChunkReply, dims: number, command: string): Point {
  if (reply.type !== "array" || reply.items.length !== dims) bad(command, "cursor has the wrong coordinate arity");
  return reply.items.map((item) => { if (item.type !== "integer" || item.value < MIN || item.value > MAX) bad(command, "coordinate is outside int64"); return item.value; });
}

/**
 * Whether a page of at most `limit` cells can end at `after` with cells left, or with null at the end of the area.
 * Validate whole fastest-axis intervals; rectangles need only mixed-radix ranks.
 */
export function validAreaProgress(request: AreaPageRequest, after: Point | null, limit: number, checkpoint: () => void = () => {}): boolean {
  checkpoint();
  if (after !== null && !contains(request, after)) return false;
  let point = firstPoint(request);
  if (point === null) { checkpoint(); return after === null; }
  const end: Point = [];
  for (let axis = 0; axis < request.dims; axis += 1) end.push(after === null ? bounds(request, end, axis)[1] : after[axis]);
  if (after !== null && (compare(end, point) < 0 || nextPoint(request, end) === null)) return false;
  if (request.radius === undefined) {
    const rank = (point: Point): bigint => point.reduce((value, axis, i) => value * (request.last[i] - request.first[i] + 1n) + axis - request.first[i], 0n);
    const valid = rank(end) - rank(point) < BigInt(limit);
    checkpoint();
    return valid;
  }
  let remaining = BigInt(limit);
  while (point !== null) {
    checkpoint();
    const rowEnd = [...point], fastest = request.dims - 1;
    rowEnd[fastest] = point.slice(0, fastest).every((axis, i) => axis === end[i]) ? end[fastest] : bounds(request, point, fastest)[1];
    const width = rowEnd[fastest] - point[fastest] + 1n;
    if (width <= 0n || width > remaining) return false;
    remaining -= width;
    if (compare(rowEnd, end) === 0) { checkpoint(); return true; }
    point = nextPoint(request, rowEnd);
  }
  return false;
}

export function decodeAreaPage(reply: ChunkReply, request: AreaPageRequest, maxChunks: number, checkpoint: () => void = () => {}, command = "GET AREA"): { rows: ChunkReply[]; more: boolean; after: Point | null } {
  checkpoint();
  if (reply.type !== "map") bad(command, "expected a map");
  const fields = new Map<string, ChunkReply>();
  for (const [key, value] of reply.entries) {
    checkpoint();
    const name = key.type === "bulk" ? key.value.toString("utf8") : key.type === "simple" ? key.value : "";
    if (["chunks", "more", "after"].includes(name)) { if (fields.has(name)) bad(command, `duplicate ${name}`); fields.set(name, value); }
  }
  const chunks = fields.get("chunks"), moreField = fields.get("more"), cursor = fields.get("after");
  if (chunks?.type !== "array" || moreField?.type !== "boolean" || cursor === undefined) bad(command, "missing page fields");
  const limit = request.limit ?? maxChunks;
  if (limit > maxChunks) bad(command, "page limit exceeds the negotiated bound");
  if (chunks.items.length > limit || chunks.items.length > maxChunks) bad(command, "too many returned chunks");
  const after = cursor.type === "null" ? null : pointOf(cursor, request.dims, command);
  if (after !== null && (!contains(request, after) || (request.after !== undefined && compare(after, request.after) <= 0))) bad(command, "cursor does not advance within the selector");
  if (moreField.value === (after === null)) bad(command, "only unfinished pages have a continuation cursor");
  if (after !== null && nextPoint(request, after) === null) bad(command, "unfinished page has no remaining cells");
  if (!validAreaProgress(request, after, limit, checkpoint)) bad(command, "continuation or completion exceeds the requested cell limit");
  let previous = request.after;
  for (const row of chunks.items) {
    checkpoint();
    if (row.type !== "array" || row.items.length < request.dims + 1) bad(command, "chunk row is missing fields");
    const point = pointOf({ type: "array", items: row.items.slice(0, request.dims) }, request.dims, command);
    if (!contains(request, point) || (previous !== undefined && compare(point, previous) <= 0) || (after !== null && compare(point, after) > 0)) bad(command, "chunk rows are outside the completed page or unordered");
    if (row.items[request.dims].type !== "bulk") bad(command, "chunk form must be a bulk string");
    previous = point;
  }
  return { rows: chunks.items, more: moreField.value, after };
}
