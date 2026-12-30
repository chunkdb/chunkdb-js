import assert from "node:assert/strict";
import test from "node:test";
import { areaBoxes, areaKey, AreaState, comparePoints, intersectBoxes, subtractBox, type AreaBox, type AreaForm, type AreaPage, type AreaPoint, type AreaPush } from "../src/area-state";

const box = (x0: number, y0: number, x1: number, y1: number, z0 = 0, z1 = 0): AreaBox =>
  ({ first: [BigInt(x0), BigInt(y0), BigInt(z0)], last: [BigInt(x1), BigInt(y1), BigInt(z1)] });
const at = (x: number, y: number, z = 0): AreaPoint => [BigInt(x), BigInt(y), BigInt(z)];
const form = (text: string) => Buffer.from(text);
const data = (point: AreaPoint, version: number, text = `v${version}`): AreaForm => ({ point, version: BigInt(version), form: form(text) });
const empty = (point: AreaPoint, version: number): AreaPush => ({ point, version: BigInt(version), form: null });
const page = (position: number, forms: AreaForm[] = [], more: { last?: AreaPoint; changed?: Record<string, number> } = {}): AreaPage => {
  const changed = new Map(Object.entries(more.changed ?? {}).map(([key, version]) => [key, BigInt(version)]));
  const through = [...changed.values(), ...forms.map(({ version }) => version)].reduce((a, b) => a > b ? a : b, BigInt(position));
  return { forms, last: more.last, position: BigInt(position), changed, through };
};
const versions = (state: AreaState) => Object.fromEntries([...state.chunks].map(([key, { version }]) => [key, Number(version)]));

function points({ first, last }: AreaBox): string[] {
  const keys: string[] = [];
  for (let x = first[0]; x <= last[0]; x += 1n) for (let y = first[1]; y <= last[1]; y += 1n) for (let z = first[2]; z <= last[2]; z += 1n) keys.push(areaKey([x, y, z]));
  return keys;
}

test("boxes subtract without gaps or overlaps", () => {
  const whole = box(0, 0, 4, 4, 0, 2);
  for (const hole of [box(1, 1, 2, 2, 1, 1), box(-3, -3, 0, 9, 0, 9), box(9, 9, 9, 9), whole, box(3, 2, 8, 2, 2, 2)]) {
    const shared = intersectBoxes(whole, hole);
    const parts = [...subtractBox(whole, hole), ...(shared === undefined ? [] : [shared])].flatMap(points);
    assert.equal(new Set(parts).size, parts.length);
    assert.deepEqual([...parts].sort(), points(whole).sort());
  }
  const edge = (1n << 63n) - 1n;
  assert.deepEqual(subtractBox({ first: [-edge - 1n, 0n, 0n], last: [edge, 0n, 0n] }, { first: [0n, 0n, 0n], last: [edge, 0n, 0n] }),
    [{ first: [-edge - 1n, 0n, 0n], last: [-1n, 0n, 0n] }]);
  const { dims, boxes } = areaBoxes({ areas: [{ cx0: 0, cy0: 0, cx1: 2, cy1: 2 }, { cx0: 1, cy0: 1, cx1: 3, cy1: 3 }] });
  assert.equal(dims, 2);
  assert.equal(boxes.flatMap(points).length, 14);
});

test("a push applies only above the version of its page", () => {
  const state = new AreaState([box(0, 0, 3, 0)], 10n);
  assert.deepEqual(state.next(), { box: box(0, 0, 3, 0), after: undefined });
  // All of these wait for the page, whichever of them it already includes.
  assert.deepEqual(state.push(12n, [data(at(0, 0), 11), data(at(1, 0), 12)]), []);
  assert.deepEqual(state.push(14n, [data(at(1, 0), 14), empty(at(2, 0), 13), data(at(3, 0), 14)]), []);
  const loaded = state.finish(page(12, [data(at(0, 0), 11), data(at(1, 0), 12), data(at(2, 0), 9)]));
  assert.deepEqual(loaded.map(({ version }) => Number(version)).sort(), [11, 14, 14]);
  assert.deepEqual(versions(state), { "0,0,0": 11, "1,0,0": 14, "3,0,0": 14 });
  assert.equal(state.consistent, true);
  assert.deepEqual(state.push(15n, [data(at(0, 0), 15)]).length, 1);
});

test("an older push does not bring back a chunk that its page found empty", () => {
  const state = new AreaState([box(0, 0, 3, 0)], 10n);
  state.next();
  // The page has position 12. Chunk 0 was emptied at 14 and chunk 1 was
  // emptied and written again at 15, both after that position.
  state.finish(page(12, [], { changed: { "0,0,0": 14, "1,0,0": 15 } }));
  assert.equal(state.complete, true);
  assert.equal(state.consistent, false);
  assert.deepEqual(state.push(13n, [data(at(0, 0), 13), data(at(1, 0), 13)]), []);
  assert.deepEqual(state.push(14n, [empty(at(0, 0), 14), empty(at(1, 0), 14)]), []);
  assert.equal(state.consistent, false);
  assert.deepEqual(state.push(15n, [data(at(1, 0), 15), data(at(2, 0), 15)]).length, 2);
  assert.equal(state.consistent, true);
  assert.deepEqual(state.push(12n, []), []);
  assert.equal(state.revision, 15n);
});

test("pages of one box keep their own positions", () => {
  const state = new AreaState([box(0, 0, 3, 0)], 10n);
  state.next();
  state.finish(page(12, [data(at(0, 0), 3), data(at(1, 0), 12)], { last: at(1, 0) }));
  assert.equal(state.complete, false);
  assert.deepEqual(state.next(), { box: box(0, 0, 3, 0), after: at(1, 0) });
  assert.equal(state.push(13n, [data(at(0, 0), 13), data(at(3, 0), 13)]).length, 1);
  state.finish(page(20, [data(at(2, 0), 20)]));
  // Chunk 1 follows the page at 12 and chunk 3 the page at 20.
  assert.equal(state.push(15n, [data(at(1, 0), 15), data(at(3, 0), 15)]).length, 1);
  assert.equal(state.consistent, false);
  state.advance(20n);
  assert.equal(state.consistent, true);
});

test("a later page does not bound the chunks of a settled one", () => {
  const state = new AreaState([box(0, 0, 3, 0)], 10n);
  state.next();
  state.finish(page(10, [data(at(1, 0), 3)], { last: at(1, 0) }));
  state.next();
  // The change of chunk 0 is in no page of it: the page at 12 starts after chunk 1.
  state.finish(page(12, []));
  assert.equal(state.push(11n, [data(at(0, 0), 11)]).length, 1);
});

test("a move keeps shared chunks and splits the page being read", () => {
  const state = new AreaState([box(0, 0, 9, 0)], 1n);
  state.next();
  state.finish(page(1, [data(at(0, 0), 1), data(at(4, 0), 1)], { last: at(4, 0) }));
  state.next();
  assert.deepEqual(state.push(2n, [data(at(8, 0), 2)]), []);
  // The page for 5 through 9 is on its way while the area moves to 4 through 12.
  assert.deepEqual(state.move([box(4, 0, 6, 0), box(8, 0, 12, 0)]), [at(0, 0)]);
  const loaded = state.finish(page(1, [data(at(5, 0), 1), data(at(7, 0), 1)]));
  assert.deepEqual(loaded.map(({ point }) => Number(point[0])).sort(), [5, 8]);
  assert.equal(state.complete, false);
  assert.deepEqual(state.next(), { box: box(10, 0, 12, 0), after: undefined });
  state.finish(page(2));
  assert.equal(state.consistent, true);
  assert.deepEqual(versions(state), { "4,0,0": 1, "5,0,0": 1, "8,0,0": 2 });
  // A chunk that left and came back follows its new page.
  state.move([box(8, 0, 9, 0)]);
  state.move([box(4, 0, 9, 0)]);
  assert.deepEqual(versions(state), { "8,0,0": 2 });
  assert.equal(state.complete, false);
});

test("the size counts chunks and waiting pushes", () => {
  const state = new AreaState([box(0, 0, 3, 0)], 0n);
  state.next();
  state.push(1n, [data(at(0, 0), 1, "12345")]);
  state.push(2n, [data(at(0, 0), 2, "123"), empty(at(1, 0), 2)]);
  assert.equal(state.waitingBytes, 256 * 2 + 3);
  state.cancel();
  assert.equal(state.waitingBytes, 0);
  state.next();
  state.finish(page(2, [data(at(0, 0), 2, "123")]));
  assert.equal(state.bytes, 259);
  state.push(3n, [data(at(0, 0), 3, "1")]);
  assert.equal(state.bytes, 257);
  state.push(4n, [empty(at(0, 0), 4)]);
  assert.equal(state.bytes, 0);
});

test("a cached form keeps no shared buffer alive", () => {
  const state = new AreaState([box(0, 0, 200, 0)], 0n);
  const small = (x: number, version: number): AreaForm => ({ point: at(x, 0), version: BigInt(version), form: Buffer.from("x".repeat(100)) });
  state.next();
  state.push(1n, [small(1, 1)]);
  state.finish(page(0, [small(0, 0)]));
  for (let x = 2; x <= 200; x += 1) assert.equal(state.push(BigInt(x), [small(x, x)])[0].form!.buffer.byteLength, 100);
  let held = 0;
  for (const buffer of new Set([...state.chunks.values()].map(({ form: kept }) => kept.buffer))) held += buffer.byteLength;
  assert.equal(state.chunks.size, 201);
  assert.ok(held <= state.bytes, `${held} bytes are kept and ${state.bytes} counted`);
});

// A server whose pages are not snapshots: writes run between the rows of a
// page, as they do outside a transaction.
test("random schedules converge on the server at one position", () => {
  for (let seed = 1; seed <= 60; seed += 1) {
    let random = seed * 7919;
    const pick = (n: number) => { random = (random * 1103515245 + 12345) % 2147483648; return Math.floor(random / 2147483648 * n); };
    const three = seed % 4 === 0;
    const randomBox = () => { const x = pick(5), y = pick(5), z = three ? pick(2) : 0; return box(x, y, x + pick(4), y + pick(4), z, three ? z + pick(2) : 0); };
    const disjoint = (count: number) => {
      const boxes: AreaBox[] = [];
      for (let i = 0; i < count; i += 1) boxes.push(...boxes.reduce((rest, hole) => rest.flatMap((part) => subtractBox(part, hole)), [randomBox()]));
      return boxes;
    };
    const inside = (boxes: readonly AreaBox[], point: AreaPoint) => boxes.some((area) => intersectBoxes(area, { first: point, last: point }) !== undefined);
    const live = new Map<string, { point: AreaPoint; version: bigint; form: Buffer | null }>();
    const history: Array<{ revision: bigint; changes: AreaPush[] }> = [];
    let revision = 0n;
    let boxes = disjoint(1 + pick(2));
    let queue: Array<{ revision: bigint; changes: AreaPush[] }> = [];
    const commit = () => {
      revision += BigInt(1 + pick(3));
      const changes = new Map<string, AreaPush>();
      for (let i = 0; i <= pick(3); i += 1) {
        const point = at(pick(9), pick(9), three ? pick(3) : 0);
        const known = live.get(areaKey(point));
        if (pick(3) === 0 && known?.form == null) continue;
        changes.set(areaKey(point), { point, version: revision, form: known?.form != null && pick(2) === 0 ? null : form(`${revision}`) });
      }
      for (const [key, change] of changes) live.set(key, change);
      history.push({ revision, changes: [...changes.values()] });
      const kept = [...changes.values()].filter(({ point }) => inside(boxes, point));
      if (kept.length !== 0) queue.push({ revision, changes: kept });
    };
    for (let i = 0; i < 20; i += 1) commit();
    queue = [];
    const state = new AreaState(boxes, revision);
    let reading: { box: AreaBox; after?: AreaPoint; page?: AreaPage } | null = null;
    // The newest state of each covered chunk that the state has shown or read.
    const seen = new Map<string, bigint>();
    const check = () => {
      if (!state.consistent) return;
      const expected = new Map<string, string>();
      for (const entry of history) for (const { point, form: value } of entry.changes) {
        if (entry.revision > state.revision || !inside(boxes, point)) continue;
        if (value === null) expected.delete(areaKey(point)); else expected.set(areaKey(point), value.toString());
      }
      assert.deepEqual(new Map([...state.chunks].map(([key, value]) => [key, value.form.toString()]).sort() as Array<[string, string]>),
        new Map([...expected].sort()), `seed ${seed} at ${state.revision}`);
    };
    const deliver = () => {
      const push = queue.shift();
      if (push === undefined) { if (pick(2) === 0) state.advance(revision); return; }
      // A lagging watch merges pushes and keeps the newest form of a chunk.
      while (queue.length !== 0 && pick(3) === 0) {
        const later = queue.shift()!;
        const merged = new Map([...push.changes, ...later.changes].map((change) => [areaKey(change.point), change]));
        push.revision = later.revision;
        push.changes = [...merged.values()];
      }
      for (const change of state.push(push.revision, push.changes)) {
        const key = areaKey(change.point);
        assert.ok(change.version > (seen.get(key) ?? -1n), `seed ${seed}: ${key} went back to ${change.version}`);
        seen.set(key, change.version);
      }
    };
    const step = (writes: boolean) => {
      const action = pick(10);
      if (action < 3 && writes) commit();
      else if (action < 6) deliver();
      else if (action === 6 && writes && pick(3) === 0) {
        // WATCH AREA drains the old pushes. They can still wait in the client.
        boxes = pick(2) === 0 ? disjoint(1 + pick(2)) : boxes.map(({ first, last }) => ({ first: [first[0] + 1n, first[1], first[2]], last: [last[0] + 1n, last[1], last[2]] }));
        for (const point of state.move(boxes)) seen.delete(areaKey(point));
        for (const key of seen.keys()) if (!inside(boxes, live.get(key)!.point)) seen.delete(key);
      } else if (action === 7 && reading !== null && pick(4) === 0) {
        state.cancel();
        reading = null;
      } else if (reading === null) {
        const next = state.next();
        if (next !== undefined) reading = next;
      } else if (reading.page === undefined) {
        const position = revision, target = reading;
        const candidates = [...live.values()].filter(({ point }) => inside([target.box], point) && (target.after === undefined || comparePoints(point, target.after) > 0))
          .map(({ point }) => point).sort(comparePoints);
        const forms: AreaForm[] = [], limit = 1 + pick(6);
        let more = false;
        for (const point of candidates) {
          if (writes && pick(4) === 0) commit();
          const row = live.get(areaKey(point))!;
          if (row.form === null) continue;
          if (forms.length === limit) { more = true; break; }
          forms.push({ point, version: row.version, form: row.form });
        }
        if (writes && pick(2) === 0) commit();
        const last = more ? forms.at(-1)!.point : undefined;
        const changed = new Map([...live].filter(([, { point, version }]) => version > position && inside([target.box], point) &&
          (target.after === undefined || comparePoints(point, target.after) > 0) && (last === undefined || comparePoints(point, last) <= 0))
          .map(([key, { version }]) => [key, version]));
        let through = position;
        for (const version of [...changed.values(), ...forms.map((row) => row.version)]) if (version > through) through = version;
        reading.page = { forms, last, position, changed, through };
      } else {
        for (const { point, version } of state.finish(reading.page)) seen.set(areaKey(point), version);
        reading = null;
      }
      check();
    };
    for (let i = 0; i < 250; i += 1) step(true);
    for (let i = 0; i < 400 || !state.consistent; i += 1) { assert.ok(i < 5000, `seed ${seed} did not settle`); step(false); }
    while (queue.length !== 0) deliver();
    state.advance(revision);
    assert.equal(state.consistent, true);
    check();
  }
});
