import { comparePoints, contains, intersectBoxes, replaced, type AreaBox, type AreaPoint } from "./area-state.js";
import { ChunkProtocolError } from "./errors.js";
import type { ChunkReply } from "./protocol.js";
import { requestError } from "./values.js";

/*
 * The owners of the chunks of a sharded table.
 *
 * A map divides chunk space into boxes. Each box is one range on one
 * replication group. A client sends every statement to one owner, so it divides
 * an area between the owners and merges their replies.
 */

const COMMAND = "SHOW RANGE MAP";
const MIN = -(1n << 63n), MAX = (1n << 63n) - 1n, MAX_UINT64 = (1n << 64n) - 1n;
const LEAF = 3;
const MAX_RANGES = 4096, MAX_GROUPS = 256, MAX_ENDPOINTS = 64, MAX_TABLES = 64, MAX_MAPS = 64;
const MAX_NAME = 64;
// The name of a part adds the range ID.
const MAX_TABLE_NAME = 47;

// The box of a map with one range. A map over two axes leaves z unlimited, so
// that a table with three axes can use it too.
const EVERYTHING: AreaBox = { first: [MIN, MIN, MIN], last: [MAX, MAX, MAX] };

/** One range. Its box and its group never change. */
export interface RangePart { readonly range: bigint; readonly group: string; readonly box: AreaBox }

/** A replication group of the cluster. */
export interface RangeGroup { readonly id: string; readonly name: string; readonly endpoints: readonly string[] }

/**
 * Selects chunks: all of its box or, with a ball, those of the box within the
 * radius of the center.
 */
export interface RangeArea {
  readonly dims: 2 | 3;
  readonly box: AreaBox;
  readonly ball?: { readonly center: AreaPoint; readonly radius: bigint };
}

/** The part of an area that one owner has. */
export interface RangePiece { readonly range: bigint; readonly group: string; readonly area: RangeArea }

/**
 * The end of a range: one successor has its box, or two divide it at a value of
 * an axis, the lower one first.
 */
export interface RangeMove {
  readonly range: bigint;
  readonly next: ReadonlyArray<{ readonly range: bigint; readonly group: string; readonly endpoint: string }>;
  readonly split?: { readonly axis: number; readonly at: bigint };
}

/**
 * A leaf with a range and its group, or a split. The child after a split in
 * preorder has the coordinates below `at`, the other one the rest.
 */
type Node = { readonly axis: 0 | 1 | 2; readonly at: bigint } | { readonly axis: 3; readonly range: bigint; readonly group: string };
type Split = Extract<Node, { at: bigint }>;

interface RangeMapFields {
  cluster: string;
  /** Counts the changes of the whole cluster. */
  version: bigint;
  name: string;
  dims: 2 | 3;
  tables: readonly string[];
  groups: ReadonlyMap<string, RangeGroup>;
}

function invalid(message: string): never {
  throw new ChunkProtocolError(`invalid range map: ${message}`, { phase: "protocol", command: COMMAND });
}

export function boxArea(dims: 2 | 3, first: AreaPoint, last: AreaPoint): RangeArea { return { dims, box: { first, last } }; }

/** The chunks within a Euclidean radius, of those in `within` if it is given. */
export function ballArea(dims: 2 | 3, center: AreaPoint, radius: bigint, within?: AreaBox): RangeArea {
  const flat: AreaBox = { first: [MIN, MIN, 0n], last: [MAX, MAX, 0n] };
  return { dims, box: within ?? (dims === 2 ? flat : EVERYTHING), ball: { center, radius } };
}

export function checkArea({ dims, box, ball }: RangeArea): void {
  const points = [box.first, box.last, ...(ball === undefined ? [] : [ball.center])];
  if (points.some((point) => point.some((value) => value < MIN || value > MAX))) throw requestError("an area is outside int64");
  if (dims === 2 && points.some((point) => point[2] !== 0n)) throw requestError("an area with two dimensions has a third coordinate");
  if (ball !== undefined && (ball.radius < 0n || ball.radius > MAX)) throw requestError("the radius of an area is outside 0..2^63-1");
  if (box.first.some((value, axis) => value > box.last[axis])) throw requestError("the corners of an area are reversed");
}

/** The smallest box around a whole ball. */
function ballBounds(dims: number, { center, radius }: NonNullable<RangeArea["ball"]>): AreaBox {
  const clamp = (value: bigint) => value < MIN ? MIN : value > MAX ? MAX : value;
  const move = (by: bigint): AreaPoint => [clamp(center[0] + by), clamp(center[1] + by), dims === 3 ? clamp(center[2] + by) : center[2]];
  return { first: move(-radius), last: move(radius) };
}

export function areaContains({ box, ball }: RangeArea, point: AreaPoint): boolean {
  return contains(box, point) && (ball === undefined ||
    point.reduce((sum, value, axis) => sum + (value - ball.center[axis]) ** 2n, 0n) <= ball.radius ** 2n);
}

function sameBox(left: AreaBox, right: AreaBox): boolean {
  return comparePoints(left.first, right.first) === 0 && comparePoints(left.last, right.last) === 0;
}

/** Whether the clause has WITHIN, which needs the feature `area_within`. */
export function areaClipped({ dims, box, ball }: RangeArea): boolean {
  if (ball === undefined) return false;
  const bounds = ballBounds(dims, ball), clip = intersectBoxes(box, bounds);
  return clip === undefined || !sameBox(clip, bounds);
}

/** The area in a statement. */
export function rangeAreaClause(area: RangeArea): string {
  const text = (point: AreaPoint) => point.slice(0, area.dims).join(" ");
  const corners = `${text(area.box.first)} TO ${text(area.box.last)}`;
  if (area.ball === undefined) return `AREA ${corners}`;
  return `AREA AROUND ${text(area.ball.center)} RADIUS ${area.ball.radius}${areaClipped(area) ? ` WITHIN ${corners}` : ""}`;
}

function divide(box: AreaBox, { axis, at }: Split): [AreaBox, AreaBox] {
  return [{ first: box.first, last: replaced(box.last, axis, at - 1n) }, { first: replaced(box.first, axis, at), last: box.last }];
}

/** One version of a map. It never changes. */
export class RangeMap {
  readonly cluster: string;
  readonly version: bigint;
  readonly name: string;
  readonly dims: 2 | 3;
  readonly tables: readonly string[];
  readonly groups: ReadonlyMap<string, RangeGroup>;
  /** Of a split, the index of its upper child. */
  private readonly upper: number[] = [];

  /** Accepts exactly the trees without a gap or an overlap. */
  constructor(private readonly fields: RangeMapFields, private readonly nodes: readonly Node[]) {
    ({ cluster: this.cluster, version: this.version, name: this.name, dims: this.dims, tables: this.tables, groups: this.groups } = fields);
    if (nodes.length > 2 * MAX_RANGES - 1) invalid("a map has at most 4096 ranges");
    const stack: Array<{ box: AreaBox; parent?: number }> = [{ box: EVERYTHING }];
    const ranges = new Set<bigint>();
    for (const [index, node] of nodes.entries()) {
      const top = stack.pop() ?? invalid("a node follows the last leaf");
      if (top.parent !== undefined) this.upper[top.parent] = index;
      if (node.axis === LEAF) {
        if (node.range < 1n) invalid("a range has no ID");
        if (ranges.has(node.range)) invalid(`range ${node.range} has two leaves`);
        if (!this.groups.has(node.group)) invalid(`the group of range ${node.range} is unknown`);
        ranges.add(node.range);
        continue;
      }
      if (!Number.isInteger(node.axis) || node.axis < 0 || node.axis >= this.dims) invalid("invalid axis of a split");
      if (node.at <= top.box.first[node.axis] || node.at > top.box.last[node.axis]) invalid("a split leaves one side without a chunk");
      const [lower, upper] = divide(top.box, node);
      stack.push({ box: upper, parent: index }, { box: lower });
    }
    if (stack.length !== 0) invalid("a leaf is missing");
  }

  /** The owner of a chunk. */
  find(point: AreaPoint): RangePart {
    let box = EVERYTHING, index = 0;
    for (;;) {
      const node = this.nodes[index];
      if (node.axis === LEAF) return { range: node.range, group: node.group, box };
      const below = point[node.axis] < node.at;
      box = divide(box, node)[below ? 0 : 1];
      index = below ? index + 1 : this.upper[index];
    }
  }

  /** All ranges in the order of the tree. */
  parts(): RangePart[] { return this.visit(EVERYTHING); }

  // The ranges that have a chunk of the box. A tree can be as deep as it is large, so
  // nothing here recurses over it.
  private visit(wanted: AreaBox): RangePart[] {
    const parts: RangePart[] = [];
    const stack = [{ index: 0, box: EVERYTHING }];
    for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
      const node = this.nodes[top.index];
      if (node.axis === LEAF) {
        parts.push({ range: node.range, group: node.group, box: top.box });
        continue;
      }
      const [lower, upper] = divide(top.box, node);
      if (wanted.last[node.axis] >= node.at) stack.push({ index: this.upper[top.index], box: upper });
      if (wanted.first[node.axis] < node.at) stack.push({ index: top.index + 1, box: lower });
    }
    return parts;
  }

  /**
   * Divide an area between the owners of its chunks. The pieces are disjoint,
   * miss no chunk, and each has at least one. An area without a chunk has no
   * piece. If an owner refuses its piece, a newer map divides the area of that
   * piece again.
   */
  cover(area: RangeArea): RangePiece[] {
    checkArea(area);
    if (area.dims < this.dims) throw requestError("the area has fewer axes than the map");
    const { box, ball } = area;
    const wanted = ball === undefined ? box : intersectBoxes(box, ballBounds(area.dims, ball));
    if (wanted === undefined) return [];
    const pieces: RangePiece[] = [];
    for (const part of this.visit(wanted)) {
      const clip = intersectBoxes(part.box, wanted)!;
      const piece = { ...area, box: clip };
      if (ball !== undefined) {
        // A ball can miss a corner of its bounds. It meets the clip exactly if
        // it has the chunk there that is closest to its center.
        const near = (axis: number) => {
          const value = ball.center[axis], first = clip.first[axis], last = clip.last[axis];
          return value < first ? first : value > last ? last : value;
        };
        if (!areaContains(piece, [near(0), near(1), near(2)])) continue;
      }
      pieces.push({ range: part.range, group: part.group, area: piece });
    }
    return pieces;
  }

  /**
   * The map after a move, with the same version, because the published map with
   * this move has a higher one. Undefined if the map does not have the range.
   */
  replace({ range, next, split }: RangeMove): RangeMap | undefined {
    const at = this.nodes.findIndex((node) => node.axis === LEAF && node.range === range);
    if (at < 0) return undefined;
    if (next.length !== 1 && next.length !== 2) invalid("a range has one or two successors");
    const place: Node[] = [];
    if (next.length === 2) {
      if (split === undefined || split.axis === LEAF) invalid("invalid axis of a split");
      place.push(split as Split);
    }
    const groups = new Map(this.groups);
    for (const { range: id, group, endpoint } of next) {
      if (!groups.has(group)) {
        if (!validId(group) || !validEndpoint(endpoint)) invalid("invalid group of a successor");
        if (groups.size === MAX_GROUPS) invalid("a cluster has at most 256 groups");
        groups.set(group, { id: group, name: "", endpoints: [endpoint] });
      }
      place.push({ axis: LEAF, range: id, group });
    }
    return new RangeMap({ ...this.fields, groups }, [...this.nodes.slice(0, at), ...place, ...this.nodes.slice(at + 1)]);
  }
}

function validId(id: string): boolean { return /^[0-9a-f]{32}$/.test(id) && !/^0+$/.test(id); }
function validName(name: string, limit: number): boolean { return name.length <= limit && /^[a-z0-9_][a-z0-9_-]*$/.test(name); }

// An endpoint has only a host and a port.
function validEndpoint(uri: string): boolean { return uri.length <= 255 && /^chunks:\/\/(?:(?![,/@?#%\\])[!-~])+\/?$/.test(uri); }

// "" for a reply that is not a string. No field here can be empty.
function text(reply: ChunkReply): string {
  return reply.type === "bulk" ? reply.value.toString("latin1") : reply.type === "simple" ? reply.value : "";
}

function integer(reply: ChunkReply, first: bigint, last: bigint): bigint | undefined {
  return reply.type === "integer" && reply.value >= first && reply.value <= last ? reply.value : undefined;
}

function array(reply: ChunkReply, least: number, most: number, what: string): ChunkReply[] {
  if (reply.type !== "array" || reply.items.length < least || reply.items.length > most) {
    return invalid(`${what} needs an array of ${least} to ${most} items`);
  }
  return reply.items;
}

/** The values of the named keys, each of which occurs once. */
function fieldsOf(reply: ChunkReply, ...names: string[]): ChunkReply[] {
  if (reply.type !== "map") return invalid("expected a map");
  const values = new Map<string, ChunkReply>();
  for (const [key, value] of reply.entries) {
    const name = text(key);
    if (!names.includes(name)) continue;
    if (values.has(name)) invalid(`repeated field ${name}`);
    values.set(name, value);
  }
  return names.map((name) => values.get(name) ?? invalid(`missing field ${name}`));
}

function decodeGroups(reply: ChunkReply): Map<string, RangeGroup> {
  const groups = new Map<string, RangeGroup>(), names = new Set<string>();
  for (const item of array(reply, 1, MAX_GROUPS, "groups")) {
    const values = fieldsOf(item, "id", "name", "endpoints");
    const id = text(values[0]), name = text(values[1]);
    if (groups.has(id) || !validId(id) || names.has(name) || !validName(name, MAX_NAME)) invalid("invalid or repeated group");
    const endpoints = array(values[2], 1, MAX_ENDPOINTS, "endpoints").map(text);
    if (!endpoints.every(validEndpoint)) invalid("invalid endpoint");
    groups.set(id, { id, name, endpoints });
    names.add(name);
  }
  return groups;
}

function decodeNode(reply: ChunkReply): Node {
  const items = array(reply, 2, 3, "a node");
  const axis = integer(items[0], 0n, 3n);
  if (axis === 3n && items.length === 3) {
    const range = integer(items[1], 0n, MAX_UINT64);
    if (range !== undefined) return { axis: LEAF, range, group: text(items[2]) };
  } else if (axis !== undefined && axis !== 3n && items.length === 2) {
    const at = integer(items[1], MIN, MAX);
    if (at !== undefined) return { axis: Number(axis) as 0 | 1 | 2, at };
  }
  return invalid("invalid node");
}

/**
 * Read the reply that describes one map:
 *
 *     cluster     32 hexadecimal digits
 *     version     unsigned, at least 1
 *     map         name
 *     dimensions  2 or 3
 *     tables      array of names
 *     groups      array of maps with id, name and endpoints
 *     nodes       array in preorder: [axis, at] for a split, [3, range, group ID] for a leaf
 *
 * It skips unknown fields.
 */
export function decodeRangeMap(reply: ChunkReply): RangeMap {
  const values = fieldsOf(reply, "cluster", "version", "map", "dimensions", "tables", "groups", "nodes");
  const cluster = text(values[0]), name = text(values[2]);
  if (!validId(cluster)) invalid("invalid cluster");
  const version = integer(values[1], 1n, MAX_UINT64) ?? invalid("invalid version");
  if (!validName(name, MAX_NAME)) invalid("invalid name");
  const dims = integer(values[3], 2n, 3n) ?? invalid("a map has two or three dimensions");
  const tables = array(values[4], 0, MAX_TABLES, "tables").map(text);
  if (new Set(tables).size !== tables.length || !tables.every((table) => validName(table, MAX_TABLE_NAME))) invalid("invalid or repeated table");
  const groups = decodeGroups(values[5]);
  const nodes = array(values[6], 1, 2 * MAX_RANGES - 1, "nodes").map(decodeNode);
  return new RangeMap({ cluster, version, name, dims: dims === 2n ? 2 : 3, tables, groups }, nodes);
}

/** What a newer map changed. */
export interface RangeMapChange {
  /** The ranges that the newer map no longer has. A split or a move always gives new IDs. */
  ended: RangePart[];
  begun: RangePart[];
  /** The IDs of the groups that are new, gone, or have other endpoints, in ascending order. */
  groups: string[];
}

function difference(old: RangeMap | undefined, map: RangeMap): RangeMapChange {
  const ended: RangePart[] = [], begun = new Map(map.parts().map((part) => [part.range, part]));
  for (const part of old?.parts() ?? []) {
    const same = begun.get(part.range);
    if (same === undefined) {
      ended.push(part);
      continue;
    }
    if (same.group !== part.group || !sameBox(same.box, part.box)) invalid(`a newer map changes the box or the group of range ${part.range}`);
    begun.delete(part.range);
  }
  const endpoints = (from: RangeMap | undefined, id: string) => from?.groups.get(id)?.endpoints.join();
  const groups = [...new Set([...(old?.groups.keys() ?? []), ...map.groups.keys()])]
    .filter((id) => endpoints(old, id) !== endpoints(map, id)).sort();
  return { ended, begun: [...begun.values()], groups };
}

/** The newest known maps of one cluster. */
export class RangeMaps {
  private cluster?: string;
  private readonly maps = new Map<string, RangeMap>();

  /** Take a map if its version is higher than the known one. Undefined if the known map stays. */
  update(map: RangeMap): RangeMapChange | undefined {
    if (this.cluster !== undefined && this.cluster !== map.cluster) invalid("the map belongs to another cluster");
    const known = this.maps.get(map.name);
    if (known !== undefined && known.version >= map.version) return undefined;
    const change = difference(known, map);
    this.cluster = map.cluster;
    // Maps can come and go in a long life of a client. The oldest one is only a
    // request away.
    if (known === undefined && this.maps.size === MAX_MAPS) {
      this.maps.delete([...this.maps.values()].reduce((a, b) => b.version < a.version ? b : a).name);
    }
    this.maps.set(map.name, map);
    return change;
  }

  /**
   * Put the successors in place of a range that its owner no longer serves. The
   * published map can name the old range for some time after that.
   */
  moved(name: string, move: RangeMove): RangeMapChange | undefined {
    const known = this.maps.get(name), next = known?.replace(move);
    if (next === undefined) return undefined;
    const change = difference(known, next);
    this.maps.set(name, next);
    return change;
  }

  /** The map of a table, or undefined if no known map has it. */
  table(table: string): RangeMap | undefined {
    let found: RangeMap | undefined;
    for (const map of this.maps.values()) {
      // A table can be created again in another map.
      if (map.tables.includes(table) && (found === undefined || map.version > found.version)) found = map;
    }
    return found;
  }
}

/** A statement of a transaction. A table without a map has none. */
export type RangeStatement = { readonly table: string; readonly map: RangeMap; readonly area: RangeArea } |
  { readonly table: string; readonly map?: undefined };

/**
 * Refuses a statement before it is sent. A range is never merged with another
 * one, so an old map cannot be the reason. Range 0 stands for tables without a
 * map.
 */
export class CrossRangeError extends ChunkProtocolError {
  constructor(readonly table: string, readonly ranges: readonly bigint[]) {
    const names = ranges.map((range) => range === 0n ? "tables without a range map" : `range ${range}`);
    super(`a transaction uses one range, but with this statement on table ${table} it needs ${names.join(" and ")}`, { phase: "request" });
  }
}

/** Binds the statements of a transaction to one owner. */
export class RangeTransaction {
  private bound?: { map?: RangeMap; part?: RangePart };

  /**
   * Bind statements that are sent together, all or none. The result is
   * undefined for tables without a map and before the first chunk.
   *
   * The transaction keeps the map of its first statement. After a move its owner
   * answers CONFLICT, and a new transaction starts with the newer map.
   */
  add(...statements: RangeStatement[]): RangePart | undefined {
    let bound = this.bound;
    for (const statement of statements) {
      if (statement.map === undefined) {
        if (bound?.part !== undefined) throw new CrossRangeError(statement.table, [bound.part.range, 0n]);
        bound ??= {};
        continue;
      }
      const same = bound?.map?.cluster === statement.map.cluster && bound.map.name === statement.map.name;
      const map: RangeMap = same ? bound!.map! : statement.map;
      for (const piece of map.cover(statement.area)) {
        if (bound !== undefined && bound.part?.range !== piece.range) {
          throw new CrossRangeError(statement.table, [bound.part?.range ?? 0n, piece.range]);
        }
        bound ??= { map, part: map.find(piece.area.box.first) };
      }
    }
    this.bound = bound;
    return bound?.part;
  }
}
