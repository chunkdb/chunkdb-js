import assert from "node:assert/strict";
import type { Socket } from "node:net";
import test, { type TestContext } from "node:test";
import timers from "node:timers/promises";
import {
  ChunkAreaCacheError, ChunkClient, ChunkConnectionError, ChunkNoTableError, ChunkPool, ChunkProtocolError,
  type ChunkAreaEvent, type ChunkAreaSubscription, type ChunkAreaSubscriptionOptions,
} from "../src/index";
import { FakeWorld } from "./area-fixture";

const fast = { initialReconnectDelayMs: 1, maxReconnectDelayMs: 2 };
const row = (cx0: number, cx1: number) => ({ area: { cx0, cy0: 0, cx1, cy1: 0 } });
const text = (cx0: number, cx1: number) => `AREA ${cx0} 0 TO ${cx1} 0`;
const timeout = 10_000;

async function world(t: TestContext, dims: 2 | 3 = 2): Promise<FakeWorld> {
  const fake = await FakeWorld.start(dims);
  t.after(() => fake.server.close());
  return fake;
}

async function subscribe(t: TestContext, fake: FakeWorld, options: Partial<ChunkAreaSubscriptionOptions> = {}): Promise<ChunkAreaSubscription> {
  const client = new ChunkClient({ port: fake.server.port });
  t.after(() => client.close());
  const subscription = await client.subscribeArea("t", { ...row(0, 3), ...fast, ...options });
  t.after(() => subscription.close());
  return subscription;
}

const cached = (subscription: ChunkAreaSubscription): Record<string, number> =>
  Object.fromEntries([...subscription.chunks()].map(({ cx, cy, cz, ...chunk }) => [cx, cy, cz, chunk] as const)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([cx, cy, cz]) => [cz === undefined ? `${cx},${cy}` : `${cx},${cy},${cz}`, subscription.get(cx, cy, cz)!.decode().columns.id[0] as number]));

async function next<K extends ChunkAreaEvent["kind"]>(subscription: ChunkAreaSubscription, kind: K): Promise<Extract<ChunkAreaEvent, { kind: K }>> {
  const result = await subscription.next();
  assert.equal(result.done, false);
  assert.equal(result.value.kind, kind, JSON.stringify(result.value, (_, value: unknown) => typeof value === "bigint" ? Number(value) : value));
  return result.value as Extract<ChunkAreaEvent, { kind: K }>;
}

/** Reads events until the cache is a complete copy at the server's revision. */
async function settle(subscription: ChunkAreaSubscription, fake: FakeWorld): Promise<ChunkAreaEvent[]> {
  const events: ChunkAreaEvent[] = [];
  const timer = setInterval(() => { if (!fake.hold) fake.progress(); }, 5);
  try {
    while (!subscription.consistent || subscription.position.revision < BigInt(fake.revision)) {
      const { value, done } = await subscription.next();
      assert.equal(done, false);
      events.push(value);
    }
  } finally { clearInterval(timer); }
  return events;
}

/** Waits for a state that the test can observe. The test's own timeout bounds it. */
async function until(reached: () => boolean): Promise<void> {
  while (!reached()) await timers.setTimeout(1);
}

/** Runs `act` once, at the first statement with this start. */
function once(start: string, act: (line: string) => void | string | null | Promise<void | string | null>) {
  let ran = false;
  return (line: string) => {
    if (ran || !line.startsWith(start)) return undefined;
    ran = true;
    return act(line);
  };
}

test("the call returns the present chunks and next() returns later changes", { timeout }, async (t) => {
  const fake = await world(t);
  fake.commit([0, 0, 5], [1, 0, 6], [9, 9, 7]);
  fake.commit([1, 0, null], [2, 0, 8]);
  const subscription = await subscribe(t, fake);
  assert.deepEqual(cached(subscription), { "0,0": 5, "2,0": 8 });
  assert.equal(subscription.size, 2);
  assert.equal(subscription.complete, true);
  assert.equal(subscription.consistent, true);
  assert.deepEqual(subscription.position, { epoch: fake.epoch, revision: 12n });
  assert.deepEqual(subscription.areas, { area: { cx0: 0, cy0: 0, cx1: 3, cy1: 0 }, area3D: undefined, areas: undefined, areas3D: undefined });
  const chunk = subscription.get(0, 0)!;
  assert.equal(chunk.version, 11n);
  assert.equal(chunk.cz, undefined);
  assert.equal(subscription.get(1, 0), undefined);
  assert.throws(() => subscription.get(0, 0, 0), /2 chunk coordinates/);

  fake.commit([0, 0, 9], [2, 0, null], [8, 0, 1]);
  const event = await next(subscription, "change");
  assert.deepEqual(event.position, { epoch: fake.epoch, revision: 13n });
  assert.equal(event.commitTimeMs, 1n);
  assert.deepEqual(event.chunks.map(({ cx, cy, version, chunk }) => [cx, cy, version, chunk?.decode().columns.id[0]]), [[0n, 0n, 13n, 9], [2n, 0n, 13n, undefined]]);
  assert.equal(event.chunks[1].chunk, null);
  assert.deepEqual(cached(subscription), { "0,0": 9 });
  // An earlier chunk object keeps its version.
  assert.equal(chunk.decode().columns.id[0], 5);
  fake.progress(20);
  assert.deepEqual(await next(subscription, "progress"), { kind: "progress", position: { epoch: fake.epoch, revision: 20n } });
  await subscription.close();
  assert.deepEqual(await subscription.next(), { done: true, value: undefined });
  assert.deepEqual(fake.lines.filter((line) => line.startsWith("WATCH") || line.startsWith("SCAN") || line === "UNWATCH"), [
    `WATCH t ${text(0, 3)} CHUNKS`, `SCAN CHUNKS FROM t ${text(0, 3)} LIMIT 256 WITH DATA`, `SCAN CHUNKS FROM t ${text(0, 3)} SINCE 12 LIMIT 1024`, "UNWATCH"]);
});

test("changes at every point of a load appear exactly once", { timeout }, async (t) => {
  // Each statement of the load, before the server reads and after it answers.
  const statements = ["DESCRIBE", "WATCH t", `SCAN CHUNKS FROM t ${text(0, 5)} LIMIT 2`, `SCAN CHUNKS FROM t ${text(0, 5)} SINCE`,
    `SCAN CHUNKS FROM t ${text(0, 5)} AFTER 1 0 LIMIT 2`, `SCAN CHUNKS FROM t ${text(0, 5)} AFTER 1 0 SINCE`];
  for (const start of statements) for (const point of ["before", "after"] as const) for (const hold of [false, true]) {
    const fake = await world(t);
    fake.commit([0, 0, 1], [1, 0, 2], [2, 0, 3], [3, 0, 4]);
    const write = () => {
      fake.hold = hold;
      fake.commit([0, 0, 11], [3, 0, null]);
      fake.commit([1, 0, null], [4, 0, 14]);
      fake.commit([1, 0, 21], [4, 0, null], [5, 0, 25]);
      fake.commit([2, 0, null]);
    };
    let ran = false;
    fake[point] = (line) => { if (!ran && line.startsWith(start)) { ran = true; write(); } };
    const label = `${point} ${start} ${hold ? "with late pushes" : ""}`;
    const subscription = await subscribe(t, fake, { ...row(0, 5), pageSize: 2 });
    assert.equal(ran, true, label);
    // What the caller holds now, and the version of each change after it.
    const versions = new Map([...subscription.chunks()].map(({ cx, version }) => [cx, version]));
    fake.flush();
    for (const event of await settle(subscription, fake)) {
      if (event.kind !== "change") { assert.equal(event.kind, "progress", label); continue; }
      for (const { cx, version } of event.chunks) {
        assert.ok(version > (versions.get(cx) ?? 0n), `${label}: chunk ${cx} repeats version ${version}`);
        versions.set(cx, version);
      }
    }
    assert.deepEqual(cached(subscription), fake.area(text(0, 5)), label);
    assert.deepEqual(cached(subscription), { "0,0": 11, "1,0": 21, "5,0": 25 }, label);
    await subscription.close();
  }
});

test("a late push of an older form does not bring back a deleted chunk", { timeout }, async (t) => {
  const fake = await world(t);
  fake.commit([0, 0, 1]);
  // The page has the position before both commits and reads the chunk after them.
  fake.before = once("SCAN CHUNKS", (line) => {
    fake.hold = true;
    const position = fake.revision;
    fake.commit([0, 0, 2]);
    fake.commit([0, 0, null]);
    const reply = fake.reply(line, undefined as unknown as Socket);
    return reply.replace(`position\r\n:${fake.revision}`, `position\r\n:${position}`);
  });
  const subscription = await subscribe(t, fake);
  assert.equal(subscription.size, 0);
  assert.equal(subscription.complete, true);
  assert.equal(subscription.consistent, false);
  fake.flush();
  fake.commit([1, 0, 5]);
  const event = await next(subscription, "progress");
  assert.equal(event.position.revision, 13n);
  assert.deepEqual((await next(subscription, "change")).chunks.map(({ cx }) => cx), [1n]);
  assert.deepEqual(cached(subscription), { "1,0": 5 });
});

test("a move releases the chunks that left and loads the new ones", { timeout }, async (t) => {
  const fake = await world(t);
  fake.commit(...Array.from({ length: 8 }, (_, x) => [x, 0, x + 1] as [number, number, number]));
  const subscription = await subscribe(t, fake);
  subscription.move(row(2, 5));
  const move = await next(subscription, "move");
  assert.deepEqual(move.released, [{ cx: 0n, cy: 0n }, { cx: 1n, cy: 0n }]);
  assert.deepEqual(move.areas.area, { cx0: 2, cy0: 0, cx1: 5, cy1: 0 });
  assert.equal(subscription.complete, false);
  assert.deepEqual(cached(subscription), { "2,0": 3, "3,0": 4 });
  const load = await next(subscription, "load");
  assert.equal(load.complete, true);
  assert.deepEqual(load.chunks.map(({ cx }) => cx), [4n, 5n]);
  assert.deepEqual(cached(subscription), { "2,0": 3, "3,0": 4, "4,0": 5, "5,0": 6 });
  // Only the new part is read, and the old part is no longer followed.
  assert.deepEqual(fake.lines.filter((line) => line.startsWith("SCAN")).at(-1), `SCAN CHUNKS FROM t ${text(4, 5)} SINCE 11 LIMIT 1024`);
  fake.commit([0, 0, 99]);
  fake.commit([5, 0, 60]);
  assert.deepEqual((await next(subscription, "change")).chunks.map(({ cx }) => cx), [5n]);
  // The same areas again and calls replaced before they started change nothing.
  subscription.move(row(2, 5));
  subscription.move(row(7, 9));
  subscription.move(row(3, 5));
  assert.deepEqual((await next(subscription, "move")).released, [{ cx: 2n, cy: 0n }]);
  assert.equal(subscription.complete, true);
  await subscription.close();
  assert.throws(() => subscription.move(row(0, 1)), ChunkConnectionError);
});

test("moves and changes during a load keep the shared part", { timeout }, async (t) => {
  for (const moveAt of [`SCAN CHUNKS FROM t ${text(4, 7)} LIMIT`, `SCAN CHUNKS FROM t ${text(4, 7)} SINCE`, `SCAN CHUNKS FROM t ${text(4, 7)} AFTER 5 0 LIMIT`]) {
    const fake = await world(t);
    fake.commit(...Array.from({ length: 12 }, (_, x) => [x, 0, x + 1] as [number, number, number]));
    const subscription = await subscribe(t, fake, { pageSize: 2 });
    subscription.move(row(2, 7));
    await next(subscription, "move");
    let answered!: () => void;
    const area = new Promise<void>((resolve) => { answered = resolve; });
    fake.after = (line) => { if (line.startsWith("WATCH AREA")) answered(); };
    // The page waits until the server has the next areas.
    fake.before = once(moveAt, async () => {
      subscription.move(row(5, 9));
      await area;
      fake.commit([5, 0, 50], [6, 0, null], [8, 0, 80]);
      fake.commit([4, 0, 40], [3, 0, 30]);
    });
    const events = await settle(subscription, fake);
    const kinds = events.map(({ kind }) => kind);
    assert.ok(kinds.includes("move"), moveAt);
    assert.deepEqual(cached(subscription), { "5,0": 50, "7,0": 8, "8,0": 80, "9,0": 10 }, moveAt);
    assert.deepEqual(cached(subscription), fake.area(text(5, 9)));
    // The caller can follow the cache from the events alone.
    const mirror = new Map([0, 1, 2, 3].map((x) => [BigInt(x), 0]));
    for (const x of [0n, 1n]) mirror.delete(x);
    for (const event of events) {
      if (event.kind === "move") for (const { cx } of event.released) assert.equal(mirror.delete(cx), true);
      if (event.kind === "load") for (const { cx } of event.chunks) mirror.set(cx, 0);
      if (event.kind === "change") for (const { cx, chunk } of event.chunks) { if (chunk === null) mirror.delete(cx); else mirror.set(cx, 0); }
    }
    assert.deepEqual([...mirror.keys()].sort(), [...subscription.chunks()].map(({ cx }) => cx).sort());
    await subscription.close();
  }
});

test("a move takes effect at its place in the stream", { timeout }, async (t) => {
  const fake = await world(t);
  fake.commit([0, 0, 1], [3, 0, 4]);
  const subscription = await subscribe(t, fake);
  // The server follows the new areas from its reply on. The change of chunk 0
  // is outside them, and the progress past it comes in the same read.
  fake.before = once("WATCH AREA", (line) => {
    const reply = fake.reply(line, [...fake.watchers][0].socket);
    fake.commit([0, 0, 9]);
    return reply + fake.progressFrame();
  });
  subscription.move(row(3, 5));
  while (subscription.areas.area!.cx0 !== 3) {
    await subscription.next();
    if (subscription.consistent) {
      const { cx0, cx1 } = subscription.areas.area!;
      assert.deepEqual(cached(subscription), fake.area(text(Number(cx0), Number(cx1))));
    }
  }
  await settle(subscription, fake);
  assert.deepEqual(cached(subscription), { "3,0": 4 });
});

test("a loss right after a move does not hide a change outside of it", { timeout }, async (t) => {
  const fake = await world(t);
  fake.commit([0, 0, 1], [3, 0, 4]);
  const subscription = await subscribe(t, fake);
  fake.before = once("WATCH AREA", (line) => {
    const reply = fake.reply(line, [...fake.watchers][0].socket);
    fake.commit([0, 0, 9]);
    return reply + fake.progressFrame();
  });
  subscription.move(row(3, 5));
  // Progress past the change of chunk 0 must not come while it is cached.
  await next(subscription, "move");
  fake.disconnect();
  subscription.move(row(0, 3));
  await until(() => fake.watchers.size === 0);
  await settle(subscription, fake);
  while (subscription.areas.area!.cx0 !== 0) await subscription.next();
  await settle(subscription, fake);
  assert.deepEqual(cached(subscription), { "0,0": 9, "3,0": 4 });
});

test("the last move counts while a reconnect applies an earlier one", { timeout }, async (t) => {
  const fake = await world(t);
  fake.commit([0, 0, 1], [6, 0, 7]);
  const subscription = await subscribe(t, fake);
  fake.disconnect();
  subscription.move(row(5, 8));
  fake.before = once("WATCH t", () => { subscription.move(row(0, 3)); });
  assert.equal((await next(subscription, "move")).areas.area!.cx0, 5);
  const ticks = setInterval(() => fake.progress(), 1);
  try {
    let events = 0;
    while (subscription.areas.area!.cx0 !== 0) {
      assert.ok(events < 100, "the last move was lost");
      events += 1;
      fake.commit([6, 0, events]);
      await subscription.next();
    }
  } finally { clearInterval(ticks); }
  await settle(subscription, fake);
  assert.deepEqual(cached(subscription), { "0,0": 1 });
});

test("a slow caller does not end a move", { timeout: 30_000 }, async (t) => {
  const fake = await world(t);
  fake.commit([0, 0, 1], [3, 0, 4]);
  const client = new ChunkClient({ port: fake.server.port, commandTimeoutMs: 1000 });
  t.after(() => client.close());
  const subscription = await client.subscribeArea("t", { ...row(0, 3), ...fast });
  t.after(() => subscription.close());
  // More pushes of the old area than the client reads ahead precede the reply.
  fake.before = once("WATCH AREA", () => { for (let id = 1; id <= 200; id += 1) fake.commit([0, 0, id]); });
  subscription.move(row(3, 5));
  assert.equal((await next(subscription, "change")).chunks.length, 1);
  await timers.setTimeout(2500);
  let changes = 1;
  for (; ;) {
    const { value } = await subscription.next();
    if (value.kind === "move") break;
    assert.equal(value.kind, "change");
    changes += 1;
  }
  assert.equal(changes, 200);
  assert.equal(fake.lines.filter((line) => line.startsWith("WATCH t")).length, 1);
  assert.equal((await next(subscription, "load")).complete, true);
  // A server that does not answer still ends the attachment.
  fake.before = once("WATCH AREA", () => null);
  subscription.move(row(2, 5));
  assert.equal((await next(subscription, "move")).areas.area!.cx0, 2);
  assert.equal(fake.lines.filter((line) => line.startsWith("WATCH t")).length, 2);
});

test("a signal ends the call while the area is loading", { timeout }, async (t) => {
  const fake = await world(t);
  const client = new ChunkClient({ port: fake.server.port, commandTimeoutMs: 60_000 });
  t.after(() => client.close());
  const stop = new AbortController(), reason = new Error("enough");
  // The server answers neither the page nor UNWATCH.
  fake.before = (line) => {
    if (line.startsWith("SCAN")) stop.abort(reason);
    return line.startsWith("SCAN") || line === "UNWATCH" ? null : undefined;
  };
  await assert.rejects(client.subscribeArea("t", { ...row(0, 3), signal: stop.signal }), (error) => error === reason);
  await assert.rejects(client.subscribeArea("t", { ...row(0, 3), signal: stop.signal }), (error) => error === reason);
  assert.equal(fake.lines.filter((line) => line.startsWith("WATCH t")).length, 1);
  fake.before = () => {};
  const open = new AbortController();
  const subscription = await subscribe(t, fake, { signal: open.signal });
  open.abort();
  fake.commit([0, 0, 1]);
  await next(subscription, "change");
});

test("resync, a new epoch and a new schema load the area again", { timeout }, async (t) => {
  const fake = await world(t);
  fake.commit([0, 0, 1], [1, 0, 2]);
  const subscription = await subscribe(t, fake, { pageSize: 1 });
  // The server drops the changes of a slow reader and says so.
  fake.chunks.set("0,0", { point: [0n, 0n], version: 15, id: 77 });
  fake.chunks.set("1,0", { point: [1n, 0n], version: 16, id: null });
  fake.revision = 16;
  fake.resync();
  assert.deepEqual(await next(subscription, "reset"), { kind: "reset", position: { epoch: fake.epoch, revision: 16n }, reason: "resync" });
  assert.equal(subscription.size, 0);
  assert.equal(subscription.complete, false);
  assert.equal((await next(subscription, "load")).complete, true);
  assert.deepEqual(cached(subscription), { "0,0": 77 });

  // Another resync in the middle of the load discards the pages read so far.
  fake.commit([2, 0, 3], [3, 0, 4]);
  await next(subscription, "change");
  fake.resync();
  await next(subscription, "reset");
  fake.before = once(`SCAN CHUNKS FROM t ${text(0, 3)} AFTER 0 0 LIMIT`, () => {
    fake.chunks.set("0,0", { point: [0n, 0n], version: 30, id: 88 });
    fake.revision = 30;
    fake.resync("b".repeat(32));
    // The page waits until the client has seen the new epoch in the feed.
    return until(() => subscription.position.epoch === fake.epoch);
  });
  assert.deepEqual((await next(subscription, "load")).chunks.map(({ version }) => version), [15n]);
  assert.equal((await next(subscription, "reset")).reason, "epoch");
  await settle(subscription, fake);
  assert.equal(subscription.position.epoch, "b".repeat(32));
  assert.deepEqual(cached(subscription), { "0,0": 88, "2,0": 3, "3,0": 4 });

  fake.alter("height");
  assert.equal((await next(subscription, "reset")).reason, "schema");
  await settle(subscription, fake);
  assert.deepEqual(Object.keys(subscription.get(0, 0)!.decode().columns), ["id", "height"]);
  assert.equal(fake.lines.filter((line) => line.startsWith("WATCH")).length, 1);
});

test("a schema change during a load does not mix two layouts", { timeout }, async (t) => {
  for (const start of [`SCAN CHUNKS FROM t ${text(0, 3)} LIMIT`, `SCAN CHUNKS FROM t ${text(0, 3)} AFTER 0 0 LIMIT`]) for (const hold of [false, true]) {
    const fake = await world(t);
    fake.commit([0, 0, 1], [1, 0, 2]);
    fake.before = once(start, () => { fake.hold = hold; fake.alter("height"); fake.commit([1, 0, 9]); });
    const subscription = await subscribe(t, fake, { pageSize: 1 });
    fake.flush();
    await settle(subscription, fake);
    assert.deepEqual(cached(subscription), { "0,0": 1, "1,0": 9 });
    for (const chunk of subscription.chunks()) assert.deepEqual(Object.keys(chunk.decode().columns), ["id", "height"]);
    await subscription.close();
  }
});

test("a lost connection resumes after the last event", { timeout }, async (t) => {
  const fake = await world(t);
  fake.commit([0, 0, 1], [1, 0, 2]);
  const subscription = await subscribe(t, fake);
  fake.commit([0, 0, 3]);
  await next(subscription, "change");
  let missed = false;
  // The server sends what the watch missed after its position.
  fake.after = (line) => { if (line.includes(" AFTER ") && line.startsWith("WATCH") && !missed) { missed = true; fake.commit([1, 0, 4]); } };
  subscription.move(row(1, 4));
  fake.commit([4, 0, 8]);
  fake.disconnect();
  assert.deepEqual((await next(subscription, "move")).released, [{ cx: 0n, cy: 0n }]);
  const events = await settle(subscription, fake);
  assert.equal(events.some(({ kind }) => kind === "reset"), false);
  assert.deepEqual(cached(subscription), { "1,0": 4, "4,0": 8 });
  assert.equal(fake.lines.filter((line) => line.startsWith("WATCH t")).at(-1), `WATCH t ${text(1, 4)} CHUNKS AFTER ${fake.epoch} 12`);
});

test("a reconnect that the server cannot continue loads the area again", { timeout }, async (t) => {
  const fake = await world(t);
  fake.commit([0, 0, 1]);
  const subscription = await subscribe(t, fake);
  fake.after = (line) => { if (line.startsWith("WATCH t")) fake.resync(); };
  fake.disconnect();
  fake.commit([0, 0, null], [1, 0, 5]);
  assert.equal((await next(subscription, "reset")).reason, "resync");
  await settle(subscription, fake);
  assert.deepEqual(cached(subscription), { "1,0": 5 });
});

test("a connection lost during the load keeps the pages of the same server", { timeout }, async (t) => {
  const fake = await world(t);
  fake.commit([0, 0, 1], [1, 0, 2], [2, 0, 3]);
  fake.before = once(`SCAN CHUNKS FROM t ${text(0, 3)} AFTER 0 0 LIMIT`, () => { fake.disconnect(); });
  const subscription = await subscribe(t, fake, { pageSize: 1 });
  assert.deepEqual(cached(subscription), { "0,0": 1, "1,0": 2, "2,0": 3 });
  fake.commit([1, 0, 7]);
  await next(subscription, "change");
  assert.deepEqual(cached(subscription), fake.area(text(0, 3)));
  assert.equal(fake.lines.filter((line) => line === `SCAN CHUNKS FROM t ${text(0, 3)} LIMIT 1 WITH DATA`).length, 1);
});

test("reconnects end after the configured attempts", { timeout }, async (t) => {
  const fake = await world(t);
  const subscription = await subscribe(t, fake, { maxReconnectAttempts: 2 });
  fake.before = (line, socket) => { if (line.startsWith("WATCH t")) { socket.destroy(); return null; } };
  fake.disconnect();
  await assert.rejects(subscription.next(), ChunkConnectionError);
  await assert.rejects(subscription.next(), ChunkConnectionError);
  assert.throws(() => subscription.move(row(0, 1)), ChunkConnectionError);
  assert.equal(fake.lines.filter((line) => line.startsWith("WATCH t")).length, 3);
});

test("pages of another table or server are not accepted", { timeout }, async (t) => {
  const fake = await world(t);
  fake.commit([0, 0, 1]);
  const other = "c".repeat(32);
  const foreign = (line: string) => line.startsWith("SCAN") ? fake.reply(line, undefined as unknown as Socket).replace(fake.epoch, other) : undefined;
  let left = 1;
  fake.before = (line) => { if (line.startsWith("SCAN") && left-- > 0) return "-ERR NO_TABLE table does not exist\r\n"; };
  await assert.rejects(subscribe(t, fake), ChunkNoTableError);
  // DESCRIBE and the page agree with each other, but not with the watch.
  left = 1;
  fake.before = (line) => {
    if (line.startsWith("SCAN") && left-- > 0) return foreign(line)!.replace(`position\r\n:${fake.revision}`, "position\r\n:3");
  };
  const subscription = await subscribe(t, fake);
  assert.deepEqual(cached(subscription), { "0,0": 1 });
  // A page behind the feed. The table is the same, so the reset does not name another epoch.
  fake.before = once("SCAN", (line) => fake.reply(line, undefined as unknown as Socket).replace(`position\r\n:${fake.revision}`, "position\r\n:3"));
  subscription.move(row(0, 4));
  await next(subscription, "move");
  assert.equal((await next(subscription, "reset")).reason, "resync");
  await next(subscription, "load");
  fake.before = (line) => { if (line.startsWith("SCAN")) return fake.reply(line, undefined as unknown as Socket).replace(`position\r\n:${fake.revision}`, "position\r\n:3"); };
  await assert.rejects(subscribe(t, fake, { maxReconnectAttempts: 2 }), (error) => error instanceof ChunkProtocolError && /one server directly/.test(error.message));
});

test("refused statements run again", { timeout }, async (t) => {
  const fake = await world(t);
  fake.commit([0, 0, 1], [4, 0, 5]);
  const busy = new Map([["SCAN CHUNKS", 2], ["WATCH AREA", 2]]);
  fake.before = (line) => {
    for (const [start, left] of busy) if (line.startsWith(start) && left > 0) {
      busy.set(start, left - 1);
      return left === 1 && start === "SCAN CHUNKS" ? `-ERR RESYNC_REQUIRED reason=history_lost floor=11 epoch=${fake.epoch} history is gone\r\n` :
        "-ERR RATE_LIMITED reason=statements_per_sec retry_after_ms=1 slow down\r\n";
    }
  };
  const subscription = await subscribe(t, fake);
  assert.deepEqual(cached(subscription), { "0,0": 1 });
  subscription.move(row(3, 4));
  await next(subscription, "move");
  await next(subscription, "load");
  assert.deepEqual(cached(subscription), { "4,0": 5 });
});

test("the cache has a bound", { timeout }, async (t) => {
  const fake = await world(t);
  const size = fake.form(1, 1).length + 256;
  fake.commit([0, 0, 1], [1, 0, 2]);
  await assert.rejects(subscribe(t, fake, { maxCacheBytes: 2 * size - 1 }), (error) =>
    error instanceof ChunkAreaCacheError && error.bytes === 2 * size && error.maxCacheBytes === 2 * size - 1);
  const subscription = await subscribe(t, fake, { maxCacheBytes: 2 * size });
  assert.equal(subscription.cacheBytes, 2 * size);
  fake.commit([0, 0, 3]);
  await next(subscription, "change");
  fake.commit([2, 0, 3]);
  await assert.rejects(subscription.next(), ChunkAreaCacheError);
  await assert.rejects(subscription.next(), ChunkAreaCacheError);
});

test("too many changes during a page read it again", { timeout }, async (t) => {
  const fake = await world(t);
  const size = fake.form(1, 1).length + 256;
  fake.commit([0, 0, 1], [1, 0, 2]);
  const pages = () => fake.lines.filter((line) => line.includes("WITH DATA"));
  // Three chunks change while the page is read, which is above the bound.
  // They are empty again before the next page.
  fake.after = once(`SCAN CHUNKS FROM t ${text(0, 5)} LIMIT`, async () => {
    fake.commit([2, 0, 3], [3, 0, 4], [4, 0, 5]);
    // The client gives the page up and asks for another one.
    await until(() => pages().length === 2);
    fake.commit([2, 0, null], [3, 0, null], [4, 0, null]);
  }) as (line: string) => Promise<void>;
  const subscription = await subscribe(t, fake, { ...row(0, 5), maxCacheBytes: 2 * size + 100 });
  assert.equal(pages().length, 2);
  await settle(subscription, fake);
  assert.deepEqual(cached(subscription), { "0,0": 1, "1,0": 2 });
});

test("three axes and a projection", { timeout }, async (t) => {
  const deep = await world(t, 3);
  deep.commit([0, 0, 0, 1], [0, 0, 1, 2], [0, 0, 5, 3]);
  const box = { cx0: 0, cy0: 0, cz0: 0, cx1: 1, cy1: 1, cz1: 2 };
  const volume = await subscribe(t, deep, { area: undefined, area3D: box, pageSize: 1 });
  assert.deepEqual(cached(volume), { "0,0,0": 1, "0,0,1": 2 });
  assert.throws(() => volume.get(0, 0), /3 chunk coordinates/);
  assert.throws(() => volume.move(row(0, 1)), /3 dimensions/);
  volume.move({ areas3D: [{ ...box, cz0: 1, cz1: 5 }] });
  assert.deepEqual((await next(volume, "move")).released, [{ cx: 0n, cy: 0n, cz: 0n }]);
  deep.commit([0, 0, 2, 9]);
  await settle(volume, deep);
  assert.deepEqual(cached(volume), { "0,0,1": 2, "0,0,2": 9, "0,0,5": 3 });

  const flat = await world(t);
  flat.commit([0, 0, 7]);
  const projected = await subscribe(t, flat, { columns: ["id"] });
  flat.commit([1, 0, 8]);
  await next(projected, "change");
  assert.deepEqual([...projected.chunks()].map((chunk) => Object.keys(chunk.decode().columns)), [["id"], ["id"]]);
  assert.ok(flat.lines.includes(`WATCH t ${text(0, 3)} COLUMNS id CHUNKS`));
  assert.ok(flat.lines.includes(`SCAN CHUNKS FROM t ${text(0, 3)} LIMIT 256 WITH DATA COLUMNS id`));
});

test("a projection follows a renamed column", { timeout }, async (t) => {
  for (const late of [false, true]) {
    const fake = await world(t);
    fake.commit([0, 0, 1], [1, 0, 2]);
    // The rename happens between two pages. Its schema push can come later.
    const rename = once(`SCAN CHUNKS FROM t ${text(0, 3)} AFTER 0 0 LIMIT`, () => {
      fake.hold = late;
      fake.alter("height");
      return "-ERR INVALID_ARGUMENT unknown column h\r\n";
    });
    fake.before = (line) => {
      // The late push follows once the client has read the new schema.
      if (line === "DESCRIBE t" && fake.schemaVersion === 2) fake.flush();
      return rename(line);
    };
    const subscription = await subscribe(t, fake, { columns: ["h"], pageSize: 1, maxReconnectAttempts: 1000 });
    await settle(subscription, fake);
    assert.deepEqual([...subscription.chunks()].map((chunk) => Object.keys(chunk.decode().columns)), [["height"], ["height"]]);
    await subscription.close();
  }
});

test("closing ends a load, a reconnect and an iteration", { timeout }, async (t) => {
  const fake = await world(t);
  fake.commit([0, 0, 1], [4, 0, 2]);
  const loading = await subscribe(t, fake);
  let reached!: () => void;
  const scan = new Promise<void>((resolve) => { reached = resolve; });
  fake.before = (line) => { if (line.startsWith("SCAN")) { reached(); return null; } };
  loading.move(row(1, 4));
  await next(loading, "move");
  const waiting = loading.next();
  await scan;
  await loading.close();
  assert.deepEqual(await waiting, { done: true, value: undefined });
  await loading.close();

  fake.before = () => {};
  const lost = await subscribe(t, fake, { initialReconnectDelayMs: 60_000, maxReconnectDelayMs: 60_000 });
  fake.disconnect();
  const reconnecting = lost.next();
  await until(() => !lost.complete);
  await lost.close();
  assert.equal((await reconnecting).done, true);

  const iterated = await subscribe(t, fake);
  fake.commit([0, 0, 5]);
  for await (const event of iterated) { assert.equal(event.kind, "change"); break; }
  assert.equal((await iterated.next()).done, true);
  assert.deepEqual(cached(iterated), { "0,0": 5 });
});

test("options, features and closed clients are checked", { timeout }, async (t) => {
  const fake = await world(t);
  for (const [options, message] of [
    [{ area: undefined }, /needs an area/], [{ areas: [] }, /AREA needs either/], [{ area: { cx0: 1, cy0: 0, cx1: 0, cy1: 0 } }, /reversed/],
    [{ maxCacheBytes: 0 }, /maxCacheBytes/], [{ pageSize: 1025 }, /pageSize/], [{ maxReconnectAttempts: -1 }, /reconnect/],
  ] as const) await assert.rejects(subscribe(t, fake, options), message);
  assert.equal(fake.server.connections, 0);
  fake.features = ["scan_area", "feed_progress"];
  await assert.rejects(subscribe(t, fake), /does not support watch_area_replace/);
  const client = new ChunkClient({ port: fake.server.port });
  await client.close();
  await assert.rejects(client.subscribeArea("t", row(0, 1)), /client is closed/);
  fake.features = ["scan_area", "watch_area_replace", "feed_progress"];
  const pool = new ChunkPool({ port: fake.server.port, maxConnections: 1 });
  const subscription = await pool.subscribeArea("t", row(0, 1));
  await pool.close();
  fake.commit([0, 0, 1]);
  await next(subscription, "change");
  await subscription.close();
  await assert.rejects(pool.subscribeArea("t", row(0, 1)), /pool is closing/);
});
