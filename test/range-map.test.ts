import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { comparePoints, contains, type AreaBox, type AreaPoint } from "../src/area-state";
import { ChunkProtocolError } from "../src/errors";
import type { ChunkReply } from "../src/protocol";
import { areaClipped, areaContains, ballArea, boxArea, CrossRangeError, decodeRangeMap, rangeAreaClause, RangeMaps, RangeTransaction, type RangeArea, type RangeMap, type RangeStatement } from "../src/range-map";
import { averageAggregate, combineAggregates, RangeMerge, type RangeAggregate, type RangePage, type RangeRow } from "../src/range-merge";
import type { ChunkAggregateValue } from "../src/types";

// The Go client tests the same file.
const vectors = JSON.parse(readFileSync(new URL("range-map-vectors.json", import.meta.url), "utf8"));
const MIN = -(1n << 63n), MAX = (1n << 63n) - 1n;

type Json = null | string | number | Json[] | { [key: string]: Json };
const point = (value: Array<number | string>): AreaPoint => [BigInt(value[0]), BigInt(value[1]), BigInt(value[2])];

function reply(value: Json): ChunkReply {
  if (value === null) return { type: "null" };
  if (typeof value === "string") return { type: "bulk", value: Buffer.from(value) };
  if (typeof value === "number") return { type: "integer", value: BigInt(value) };
  if (Array.isArray(value)) return { type: "array", items: value.map(reply) };
  if (typeof value.int === "string") return { type: "integer", value: BigInt(value.int) };
  return { type: "map", entries: Object.entries(value).map(([key, item]) => [reply(key), reply(item)]) };
}

function changed(changes: Record<string, Json>): ChunkReply {
  return reply(Object.fromEntries(Object.entries({ ...vectors.base, ...changes }).filter(([, value]) => value !== "absent")) as Json);
}
const decode = (changes: Record<string, Json>): RangeMap => decodeRangeMap(changed(changes));
const maps: RangeMap[] = vectors.maps.map(({ changes }: { changes: Record<string, Json> }) => decode(changes));

interface AreaVector { dims?: 2 | 3; first?: string[]; last?: string[]; center?: string[]; radius?: number | string }
function area({ dims = 2, first, last, center, radius }: AreaVector): RangeArea {
  const box = first === undefined ? undefined : { first: point(first), last: point(last!) };
  return center === undefined ? boxArea(dims, box!.first, box!.last) : ballArea(dims, point(center), BigInt(radius!), box);
}
const withError = (text: string) => (error: unknown) => error instanceof ChunkProtocolError && error.message.includes(text) ||
  assert.fail(`expected ${text}, got ${String(error)}`);

test("maps have the ranges of their reply", () => {
  for (const [i, { parts }] of vectors.maps.entries()) {
    assert.deepEqual(maps[i].parts(), parts.map(([range, group, first, last]: [number, string, string[], string[]]) =>
      ({ range: BigInt(range), group, box: { first: point(first), last: point(last) } })));
  }
  const [map] = maps;
  assert.deepEqual([map.cluster, map.version, map.name, map.tables], ["c1".repeat(16), 1n, "terrain", ["world", "ore"]]);
  assert.deepEqual(map.groups.get("02".repeat(16)), { id: "02".repeat(16), name: "b", endpoints: ["chunks://b1.example:4242", "chunks://[::2]:4242/"] });
  for (const [at, chunk, range] of vectors.finds) assert.equal(maps[at].find(point(chunk)).range, BigInt(range));
});

test("areas have the owners of their chunks", () => {
  for (const vector of vectors.covers) {
    const pieces = maps[vector.map].cover(area(vector));
    assert.deepEqual(pieces.map((piece) => [Number(piece.range), rangeAreaClause(piece.area)]), vector.pieces, JSON.stringify(vector));
    for (const piece of pieces) assert.equal(areaClipped(piece.area), rangeAreaClause(piece.area).includes("WITHIN"));
  }
  const solid = decode({ dimensions: 3 });
  assert.throws(() => solid.cover(boxArea(2, [0n, 0n, 0n], [1n, 1n, 0n])), withError("fewer axes"));
  for (const [text, bad] of [
    ["reversed", boxArea(2, [1n, 0n, 0n], [0n, 0n, 0n])], ["third coordinate", boxArea(2, [0n, 0n, 0n], [0n, 0n, 1n])],
    ["third coordinate", ballArea(2, [0n, 0n, 1n], 1n)], ["radius", ballArea(2, [0n, 0n, 0n], -1n)], ["radius", ballArea(2, [0n, 0n, 0n], MAX + 1n)],
    ["outside int64", boxArea(2, [MIN - 1n, 0n, 0n], [0n, 0n, 0n])], ["outside int64", ballArea(2, [MAX + 1n, 0n, 0n], 1n)],
  ] as Array<[string, RangeArea]>) assert.throws(() => maps[0].cover(bad), withError(text));
});

test("a reply that is not a map is refused", () => {
  for (const { reason, changes } of vectors.refused) assert.throws(() => decode(changes), withError(reason), JSON.stringify(changes));
  assert.throws(() => decodeRangeMap({ type: "null" }), withError("expected a map"));
  const twice = changed({});
  if (twice.type === "map") twice.entries.push([reply("version"), reply(2)]);
  assert.throws(() => decodeRangeMap(twice), withError("repeated field version"));
  assert.equal(decode({ later: ["field"], groups: [{ ...vectors.base.groups[0], later: 1 }] }).version, 1n);
});

test("the largest map is a chain without a limit of depth", () => {
  const group = vectors.base.groups[0].id, nodes: Json[] = [];
  for (let range = 1; range < 4096; range++) nodes.push([0, range], [3, range, group]);
  nodes.push([3, 4096, group]);
  const map = decode({ nodes });
  assert.equal(map.find([0n, 0n, 0n]).range, 1n);
  assert.equal(map.find([4000n, 0n, 0n]).range, 4001n);
  assert.equal(map.find([MAX, 0n, 0n]).range, 4096n);
  assert.equal(map.cover(boxArea(2, [MIN, 0n, 0n], [MAX, 0n, 0n])).length, 4096);
  assert.throws(() => map.replace({ range: 4096n, split: { axis: 1, at: 0n }, next: [5000n, 5001n].map((range) => ({ range, group, endpoint: "" })) }), withError("at most 4096"));
  assert.throws(() => decode({ nodes: [...nodes, ...nodes] }), withError("nodes needs an array"));
});

// Every sequence of random results depends on the seed only.
class Random {
  constructor(private state: number) {}
  below(bound: number): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % bound;
  }
  between(first: number, last: number): number { return first + this.below(last - first + 1); }
}

// Ten chunks on each axis, around zero or at one end of int64.
const SIDE = 10;
type World = AreaBox & { dims: 2 | 3 };

function randomWorld(random: Random): World {
  const dims = random.below(2) === 0 ? 2 : 3;
  const low = [0, 1, 2].map((axis) => axis === dims ? 0n : [-5n, -5n, MIN, MAX - BigInt(SIDE - 1)][random.below(4)]) as unknown as AreaPoint;
  return { dims, first: low, last: low.map((value, axis) => axis === dims ? 0n : value + BigInt(SIDE - 1)) as unknown as AreaPoint };
}

function space({ first, last }: World): AreaPoint[] {
  const chunks: AreaPoint[] = [];
  for (let x = first[0]; x <= last[0]; x++) for (let y = first[1]; y <= last[1]; y++) for (let z = first[2]; z <= last[2]; z++) chunks.push([x, y, z]);
  return chunks;
}

function randomPoint(random: Random, { dims, first }: World): AreaPoint {
  const value = (axis: number) => axis === dims ? 0n : first[axis] + BigInt(random.below(SIDE));
  return [value(0), value(1), value(2)];
}

function randomMap(random: Random, world: World, dims: 2 | 3): RangeMap {
  const groups: string[] = vectors.base.groups.map(({ id }: { id: string }) => id);
  let map = decode({ dimensions: dims }), last = 1n;
  for (let step = random.below(14); step > 0; step--) {
    const parts = map.parts(), old = parts[random.below(parts.length)];
    const next = () => ({ range: ++last, group: groups[random.below(3)], endpoint: "" });
    const axis = random.below(dims), at = randomPoint(random, world)[axis];
    if (random.below(4) === 0) map = map.replace({ range: old.range, next: [next()] })!;
    else if (at > old.box.first[axis] && at <= old.box.last[axis]) map = map.replace({ range: old.range, split: { axis, at }, next: [next(), next()] })!;
  }
  return map;
}

function randomArea(random: Random, world: World): RangeArea {
  const a = randomPoint(random, world), b = randomPoint(random, world);
  const pick = (low: boolean): AreaPoint => a.map((value, axis) => value < b[axis] === low ? value : b[axis]) as unknown as AreaPoint;
  const box: AreaBox = { first: pick(true), last: pick(false) };
  const kind = random.below(3);
  return kind === 0 ? boxArea(world.dims, box.first, box.last)
    : ballArea(world.dims, randomPoint(random, world), BigInt(random.below(7)), kind === 1 ? undefined : box);
}

// The definition of an area, without the code under test.
function selected({ box, ball }: RangeArea, chunk: AreaPoint): boolean {
  if (chunk.some((value, axis) => value < box.first[axis] || value > box.last[axis])) return false;
  return ball === undefined || chunk.reduce((sum, value, axis) => sum + Number(value - ball.center[axis]) ** 2, 0) <= Number(ball.radius) ** 2;
}

test("random maps and areas agree with every single chunk", () => {
  const random = new Random(490);
  for (let round = 0; round < 200; round++) {
    // A table with three axes can use a map over two.
    const world = randomWorld(random), map = randomMap(random, world, random.below(3) === 0 ? 2 : world.dims);
    const parts = map.parts(), chunks = space(world);
    for (const chunk of chunks) assert.deepEqual(parts.filter(({ box }) => contains(box, chunk)), [map.find(chunk)]);
    for (let i = 0; i < 6; i++) {
      const wanted = randomArea(random, world), pieces = map.cover(wanted), met = new Set<bigint>();
      for (const chunk of chunks) {
        assert.equal(areaContains(wanted, chunk), selected(wanted, chunk));
        const owners = pieces.filter((piece) => selected(piece.area, chunk)).map(({ range }) => range);
        assert.deepEqual(owners, selected(wanted, chunk) ? [map.find(chunk).range] : []);
        if (owners.length !== 0) met.add(owners[0]);
      }
      for (const { range, group, area: { box } } of pieces) {
        const owner = parts.find((part) => part.range === range)!;
        assert.equal(group, owner.group);
        assert.ok(contains(owner.box, box.first) && contains(owner.box, box.last));
      }
      // A ball can reach over the end of this world, but not over that of int64.
      const { ball } = wanted;
      const seen = ball === undefined || ball.center.slice(0, world.dims).every((value, axis) =>
        (world.first[axis] === MIN || value - ball.radius >= world.first[axis]) && (world.last[axis] === MAX || value + ball.radius <= world.last[axis]));
      if (seen) assert.equal(met.size, pieces.length);
    }
  }
});

test("a newer map wins and an older one never replaces it", () => {
  const known = new RangeMaps();
  assert.equal(known.table("world"), undefined);
  assert.equal(known.moved("terrain", { range: 1n, next: [] }), undefined);
  for (const { update, moved, change, error, owner } of vectors.versions) {
    const run = () => update !== undefined ? known.update(decode(update))
      : known.moved("terrain", { range: BigInt(moved.range), split: moved.split && { axis: moved.split.axis, at: BigInt(moved.split.at) },
        next: moved.next.map((next: { range: number; group: string; endpoint: string }) => ({ ...next, range: BigInt(next.range) })) });
    if (error !== undefined) assert.throws(run, withError(error));
    else {
      const result = run();
      assert.deepEqual(result && [result.ended.map(({ range }) => Number(range)), result.begun.map(({ range }) => Number(range)), result.groups], change);
    }
    assert.equal(known.table("world")!.find([0n, 0n, 0n]).range, BigInt(owner));
  }
  assert.throws(() => known.update(decode({ version: { int: "18446744073709551615" }, cluster: "c2".repeat(16) })), withError("another cluster"));
});

test("a map never changes a range, and the number of maps is bounded", () => {
  const group = vectors.base.groups[1].id, known = new RangeMaps();
  known.update(decode({}));
  assert.throws(() => known.update(decode({ version: 2, nodes: [[3, 1, group]] })), withError("box or the group of range 1"));
  assert.throws(() => known.update(decode({ version: 2, nodes: [[0, 0], [3, 1, vectors.base.groups[0].id], [3, 2, group]] })), withError("box or the group of range 1"));
  // The table is now in another map.
  known.update(decode({ version: 3, map: "other", nodes: [[3, 9, group]] }));
  assert.equal(known.table("ore")!.name, "other");
  for (let i = 0; i < 63; i++) known.update(decode({ version: 4 + i, map: `m${i}`, tables: [`t${i}`] }));
  assert.equal(known.table("world")!.name, "other");
  known.update(decode({ version: 99, map: "last", tables: [] }));
  assert.equal(known.table("world"), undefined);
  assert.equal(known.table("t0")!.name, "m0");
});

test("a transaction uses one range", () => {
  for (const { map: changes, steps: list } of vectors.transactions) {
    const map = decode(changes), transaction = new RangeTransaction();
    for (const { add, range, error } of list) {
      const statements: RangeStatement[] = add.map((statement: AreaVector & { table: string }) =>
        statement.table === "plain" ? { table: "plain" } : { table: statement.table, map, area: area(statement) });
      if (error !== undefined) assert.throws(() => transaction.add(...statements), (failure) => failure instanceof CrossRangeError && withError(error)(failure));
      else assert.equal(transaction.add(...statements)?.range ?? 0n, BigInt(range));
    }
  }
  // A newer map does not turn the statements of an open transaction away from its owner.
  const old = maps[0], group = vectors.base.groups[0].id, transaction = new RangeTransaction();
  const next = old.replace({ range: 1n, next: [{ range: 2n, group, endpoint: "" }] })!, chunk = boxArea(2, [0n, 0n, 0n], [0n, 0n, 0n]);
  transaction.add({ table: "world", map: old, area: chunk });
  assert.equal(transaction.add({ table: "world", map: next, area: chunk })!.range, 1n);
  assert.equal(new RangeTransaction().add({ table: "world", map: next, area: chunk })!.range, 2n);
});

type RowVector = [number, number, number, number];
const row = ([x, y, z, size]: RowVector): RangeRow<string> => ({ point: point([x, y, z]), size, value: `${x},${y},${z}` });

test("pages of several owners become one page", () => {
  for (const vector of vectors.merges) {
    const run = () => {
      const merge = new RangeMerge<string>(vector.areas.map(area), vector.after && point(vector.after), { rows: vector.rows, bytes: vector.bytes });
      for (const [index, rows, after] of vector.pages) {
        assert.equal(merge.next(), index, vector.note);
        merge.add(index, { rows: rows.map(row), after: after === null ? undefined : point(after) });
      }
      if (vector.error === undefined) assert.equal(merge.next(), undefined, vector.note);
      return merge.page();
    };
    if (vector.error !== undefined) assert.throws(run, withError(vector.error));
    else assert.deepEqual(run(), { rows: vector.result[0].map(row), after: vector.result[1] === null ? undefined : point(vector.result[1]) }, vector.note);
  }
  assert.throws(() => new RangeMerge([], undefined, { rows: 0, bytes: 1 }), withError("positive limits"));
  assert.throws(() => new RangeMerge([], undefined, { rows: 1, bytes: 0 }), withError("positive limits"));
  assert.throws(() => new RangeMerge([boxArea(2, [0n, 0n, 0n], [1n, 1n, 0n])], undefined, { rows: 1, bytes: 1 }).add(0, { rows: [] }), withError("did not ask"));
});

test("random pages of all owners give each chunk once and in order", () => {
  const random = new Random(491);
  for (let round = 0; round < 300; round++) {
    const world = randomWorld(random), map = randomMap(random, world, world.dims), wanted = randomArea(random, world);
    const cells = space(world).filter((chunk) => selected(wanted, chunk));
    const rows = cells.filter(() => random.below(3) !== 0).map((chunk) => ({ point: chunk, size: random.between(0, 9), value: chunk.join() }));
    const areas = map.cover(wanted).map((piece) => piece.area), limits = { rows: random.between(1, 12), bytes: random.between(1, 40) };
    // An owner looks at some of its next cells, also at empty ones.
    const read = (from: RangeArea, after: AreaPoint | undefined): RangePage<string> => {
      const left = cells.filter((chunk) => selected(from, chunk) && (after === undefined || comparePoints(chunk, after) > 0));
      const end = left[random.between(1, limits.rows) - 1], last = left[left.length - 1];
      const until = end === undefined || end === last ? undefined : end;
      return { after: until, rows: rows.filter(({ point: chunk }) => left.includes(chunk) && (until === undefined || comparePoints(chunk, until) <= 0)) };
    };
    const all: Array<RangeRow<string>> = [];
    let after: AreaPoint | undefined;
    // Each page passes at least one cell.
    for (let pages = 0; ; pages++) {
      assert.ok(pages <= cells.length);
      const merge = new RangeMerge<string>(areas, after, limits), parallel = random.between(1, 3);
      for (;;) {
        const asked = Array.from({ length: parallel }, () => merge.next()).filter((index) => index !== undefined);
        if (asked.length === 0) break;
        for (const index of asked.reverse()) merge.add(index, read(areas[index], after));
      }
      const page = merge.page();
      assert.ok(page.rows.length <= limits.rows);
      assert.ok(page.rows.length <= 1 || page.rows.reduce((sum, { size }) => sum + size, 0) <= limits.bytes);
      all.push(...page.rows);
      if (page.after === undefined) break;
      assert.ok(after === undefined || comparePoints(page.after, after) > 0);
      after = page.after;
    }
    assert.deepEqual(all, rows);
  }
});

test("results of several owners combine like one result", () => {
  type Value = null | { int?: string; float?: string };
  const value = (vector: Value): ChunkAggregateValue => vector === null ? null : vector.int !== undefined ? BigInt(vector.int) : Number(vector.float);
  for (const [op, a, b, result] of vectors.aggregates as Array<[RangeAggregate | "avg", Value, Value, Value | "error"]>) {
    const run = () => op === "avg" ? averageAggregate(value(a), value(b)) : combineAggregates(op, value(a), value(b));
    if (result === "error") assert.throws(run, withError("different types"));
    else assert.deepEqual(run(), value(result), `${op} ${JSON.stringify([a, b])}`);
  }
});
