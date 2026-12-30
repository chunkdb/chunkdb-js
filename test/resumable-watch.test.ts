import assert from "node:assert/strict";
import type { Socket } from "node:net";
import test from "node:test";
import timers from "node:timers/promises";
import { ChunkClient, ChunkConnectionError, ChunkPool, ChunkProtocolError, ChunkRateLimitedError, ChunkSlotBusyError, ChunkSlotLostError, ChunkStatementTimeoutError, type ChunkResumableWatch, type ChunkWatchEvent } from "../src/index";
import { describeReply, FAKE_HELLO, scramResponder, startFakeServer } from "./fake-server";
import { array, helloWith, integer, map, NULL } from "./wire-fixtures";

const epoch = "a".repeat(32), nextEpoch = "b".repeat(32);
const fast = { initialReconnectDelayMs: 1, maxReconnectDelayMs: 2 };
const oldArea = { area: { cx0: 0, cy0: 0, cx1: 1, cy1: 1 } };
const newArea = { areas: [{ cx0: 2, cy0: 2, cx1: 3, cy1: 3 }, { cx0: 5, cy0: 5, cx1: 5, cy1: 5 }] };
const oldFilter = "AREA 0 0 TO 1 1", newFilter = "AREA 2 2 TO 3 3, AREA 5 5 TO 5 5";
const bulk = (value: string) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
const position = (revision: number, id = epoch) => ({ epoch: id, revision: BigInt(revision) });
const replyPosition = (revision: number, id = epoch) => `%2\r\n${bulk("epoch")}${bulk(id)}${bulk("revision")}:${revision}\r\n`;
const progress = (revision: number, id = epoch) => `>3\r\n${bulk("progress")}${bulk(id)}:${revision}\r\n`;
const schema = (revision: number) =>
  `>2\r\n${bulk("schema")}%6\r\n${bulk("epoch")}${bulk(epoch)}${bulk("revision")}:${revision}\r\n` +
  `${bulk("schema_version")}:2\r\n${bulk("dims")}:2\r\n${bulk("columns")}*1\r\n%6\r\n` +
  `${bulk("id")}:1\r\n${bulk("name")}${bulk("id")}${bulk("type")}${bulk("u10")}` +
  `${bulk("null")}#f\r\n${bulk("required")}#t\r\n${bulk("default")}_\r\n${bulk("chunk_columns")}*0\r\n`;
const resync = (revision: number, id = epoch) => `>5\r\n${bulk("resync")}${bulk(id)}:${revision}\r\n_\r\n_\r\n`;
const catalog = (revision: number, id: string, whole: boolean, events: string[] = []) =>
  `>8\r\n${bulk("catalog")}${bulk(id)}:${revision}\r\n:1\r\n_\r\n*${events.length}\r\n${events.join("")}_\r\n#${whole ? "t" : "f"}\r\n`;
const catalogUser = `%5\r\n${bulk("kind")}${bulk("user")}${bulk("action")}${bulk("create")}${bulk("name")}${bulk("observer")}` +
  `${bulk("table")}_\r\n${bulk("data")}%6\r\n${bulk("name")}${bulk("observer")}${bulk("manages_users")}#t\r\n` +
  `${bulk("requires_channel_binding")}#f\r\n${bulk("verifiers")}:1\r\n${bulk("grants")}%0\r\n${bulk("server_rights")}*1\r\n${bulk("MONITOR")}`;
const change = (revision: number, id = epoch, version = 1) =>
  `>10\r\n${bulk("change")}${bulk(id)}:${revision}\r\n:1\r\n_\r\n:${version}\r\n*1\r\n*4\r\n:0\r\n:0\r\n_\r\n*2\r\n:3\r\n:7\r\n_\r\n_\r\n*0\r\n`;
const chunks = (revision: number, ...versions: number[]) =>
  `>9\r\n${bulk("chunks")}${bulk(epoch)}:${revision}\r\n:1\r\n_\r\n:1\r\n*${versions.length}\r\n` +
  versions.map((version, x) => `*4\r\n:${x}\r\n:0\r\n:${version}\r\n_\r\n`).join("") + "_\r\n_\r\n";
const areaHello = FAKE_HELLO.replace("%8\r\n", "%9\r\n") + bulk("features") + "*1\r\n" + bulk("watch_area_replace");

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { resolve, promise };
}

async function next(watch: ChunkResumableWatch): Promise<ChunkWatchEvent> {
  const result = await watch.next();
  assert.equal(result.done, false);
  return result.value;
}

test("plain reconnect uses delivered progress and then the resync epoch", { timeout: 5000 }, async () => {
  const sockets: Socket[] = [];
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "UNWATCH") return "+OK\r\n";
    sockets.push(socket);
    if (line === `WATCH t AFTER ${epoch} 1`) return replyPosition(1) + change(2) + progress(4);
    if (line === `WATCH t AFTER ${epoch} 4`) return replyPosition(4) + resync(9, nextEpoch);
    if (line === `WATCH t AFTER ${nextEpoch} 9`) return replyPosition(9, nextEpoch) + change(10, nextEpoch);
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, after: position(1) });
  try {
    assert.deepEqual(watch.start, position(1));
    assert.deepEqual((await next(watch)).position, position(2));
    assert.deepEqual(await next(watch), { kind: "progress", position: position(4) });
    sockets[0].end();
    assert.deepEqual(await next(watch), { kind: "resync", position: position(9, nextEpoch), parentEpoch: null, forkRevision: null });
    sockets[1].end();
    assert.deepEqual((await next(watch)).position, position(10, nextEpoch));
    assert.deepEqual(watch.start, position(1));
  } finally { await watch.close(); await client.close(); await server.close(); }
});

test("plain reconnect uses a delivered schema revision at the retained floor", { timeout: 5000 }, async () => {
  let initial!: Socket;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "UNWATCH") return "+OK\r\n";
    if (line === "WATCH t") {
      initial = socket;
      return replyPosition(8) + progress(9) + schema(10);
    }
    if (line === `WATCH t AFTER ${epoch} 10`) return replyPosition(10) + progress(11);
    return replyPosition(9) + resync(11, epoch);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", fast);
  try {
    assert.deepEqual(await next(watch), { kind: "progress", position: position(9) });
    const event = await next(watch);
    assert.equal(event.kind, "schema");
    assert.deepEqual(event.position, position(10));
    initial.end();
    assert.deepEqual(await next(watch), { kind: "progress", position: position(11) });
    assert.deepEqual(server.requests.filter(({ line }) => line.startsWith("WATCH ")).map(({ line }) => line),
      ["WATCH t", `WATCH t AFTER ${epoch} 10`]);
  } finally { await watch.close(); await client.close(); await server.close(); }
});

test("a schema event does not advance the slot ACK limit", { timeout: 5000 }, async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "UNWATCH") return "+OK\r\n";
    if (line === "WATCH t SLOT 's'") return replyPosition(8) + progress(9) + schema(10);
    return null;
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, slot: "s" });
  try {
    assert.equal((await next(watch)).kind, "progress");
    assert.equal((await next(watch)).kind, "schema");
    await assert.rejects(watch.ack(position(10)), /ACK exceeds the last returned/);
    assert.equal(server.requests.some(({ line }) => line.startsWith("ACK ")), false);
  } finally { await watch.close(); await client.close(); await server.close(); }
});

for (const translated of [false, true]) test(`table reconnect keeps the saved cursor ${translated ? "after a parent epoch translation" : "before a resync push"}`, { timeout: 5000 }, async () => {
  const resume = `WATCH t AFTER ${epoch} 1`;
  const resyncEpoch = translated ? "c".repeat(32) : nextEpoch;
  let attempts = 0;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "UNWATCH") return "+OK\r\n";
    assert.equal(line, resume);
    if (++attempts === 1) {
      socket.end(replyPosition(1, translated ? nextEpoch : epoch));
      return null;
    }
    return replyPosition(1) + resync(9, resyncEpoch);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, after: position(1) });
  try {
    assert.deepEqual(watch.start, position(1, translated ? nextEpoch : epoch));
    assert.deepEqual(await next(watch), { kind: "resync", position: position(9, resyncEpoch), parentEpoch: null, forkRevision: null });
    assert.equal(attempts, 2);
  } finally { await watch.close(); await client.close(); await server.close(); }
});

for (const after of [undefined, position(1)]) test(`catalog reconnect requests a snapshot interrupted ${after ? "after server resync" : "on first attach"}`, { timeout: 5000 }, async () => {
  let first!: Socket;
  let attempts = 0;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "UNWATCH") return "+OK\r\n";
    if (++attempts === 1) {
      first = socket;
      assert.equal(line, after === undefined ? "WATCH CATALOG" : `WATCH CATALOG AFTER ${epoch} 1`);
      return replyPosition(8, nextEpoch) + (after === undefined ? "" : resync(8, nextEpoch));
    }
    assert.equal(attempts, 2);
    assert.equal(line, "WATCH CATALOG");
    return replyPosition(9, nextEpoch) + catalog(9, nextEpoch, true);
  });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  const watch = await pool.watchCatalogResumable({ ...fast, after });
  try {
    assert.deepEqual(watch.start, position(8, nextEpoch));
    if (after !== undefined) {
      assert.deepEqual(await next(watch), { kind: "resync", position: position(8, nextEpoch), parentEpoch: null, forkRevision: null });
    }
    first.end();
    for await (const snapshot of watch) {
      assert.equal(snapshot.kind, "catalog");
      assert.deepEqual(snapshot.position, position(9, nextEpoch));
      assert.equal(snapshot.whole, true);
      break;
    }
    assert.deepEqual(await watch.next(), { done: true, value: undefined });
    assert.equal(server.requests.at(-1)?.line, "UNWATCH");
    assert.equal(server.connections, 2);
  } finally { await watch.close(); await pool.close(); await server.close(); }
});

test("catalog reconnect rebuilds a restricted view after MANAGES USERS is granted", { timeout: 5000 }, async () => {
  let first!: Socket;
  let managesUsers = false;
  const password = "catalog credentials";
  const login = scramResponder("observer", password);
  const server = await startFakeServer((request, socket) => {
    const loginReply = login(request);
    if (loginReply !== null) return loginReply;
    const { line } = request;
    if (line === "UNWATCH") return "+OK\r\n";
    if (line === `WATCH CATALOG AFTER ${epoch} 5`) return replyPosition(5) + progress(6);
    assert.equal(line, "WATCH CATALOG");
    if (managesUsers) return replyPosition(5) + catalog(5, epoch, false, [catalogUser]);
    first = socket;
    return replyPosition(2) + catalog(2, epoch, true);
  });
  const client = new ChunkClient({ port: server.port, user: "observer", password });
  const watch = await client.watchCatalogResumable(fast);
  try {
    assert.deepEqual(await next(watch), { kind: "catalog", position: position(2), commitTimeMs: 1n, user: null, events: [], txn: null, whole: true,
      wire: Buffer.from(catalog(2, epoch, true)) });
    managesUsers = true;
    // The old watch retains its restricted view and advances past the grant.
    first.write(progress(5));
    assert.deepEqual(await next(watch), { kind: "progress", position: position(5), wire: Buffer.from(progress(5)) });
    first.end("-ERR INTERNAL reason=watch_feed_failed the catalog feed failed; watch the catalog again\r\n");
    assert.deepEqual(await next(watch), { kind: "resync", position: position(5), parentEpoch: null, forkRevision: null });
    const snapshot = await next(watch);
    assert.equal(snapshot.kind, "catalog");
    assert.equal(snapshot.whole, false);
    assert.deepEqual(snapshot.events.map(({ kind, action, name, data }) => [kind, action, name, data?.type]), [["user", "create", "observer", "map"]]);
    assert.deepEqual(server.requests.filter(({ line }) => line.startsWith("WATCH ")).map(({ line }) => line), ["WATCH CATALOG", "WATCH CATALOG"]);
  } finally { await watch.close(); await client.close(); await server.close(); }
});

for (const retryAfterMs of [50, 1000]) test(`reconnect handles a ${retryAfterMs} ms retry hint with a 100 ms ceiling`, { timeout: 5000 }, async (t) => {
  let initial!: Socket;
  let attempts = 0;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "UNWATCH") return "+OK\r\n";
    if (++attempts === 1) {
      assert.equal(line, `WATCH CATALOG AFTER ${epoch} 1`);
      initial = socket;
      return replyPosition(1);
    }
    assert.equal(line, "WATCH CATALOG");
    if (attempts === 2) {
      return `-ERR RATE_LIMITED reason=statements_per_sec retry_after_ms=${retryAfterMs} the user's statement limit is reached\r\n`;
    }
    return replyPosition(2) + catalog(2, epoch, true);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchCatalogResumable({ after: position(1), initialReconnectDelayMs: 1, maxReconnectDelayMs: 100 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scheduleTimeout = timers.setTimeout;
  const registered = [deferred(), deferred()];
  let registrations = 0;
  let retryEligible = false;
  const timer = t.mock.method(timers, "setTimeout", (...args: Parameters<typeof scheduleTimeout>) => {
    const wait = scheduleTimeout(...args);
    if (registrations === 1) void wait.then(() => { retryEligible = true; }, () => {});
    registered[registrations++]?.resolve();
    return wait;
  });
  try {
    initial.end();
    const reading = watch.next();
    void reading.catch(() => {});
    await registered[0].promise;
    t.mock.timers.tick(1);
    if (retryAfterMs > 100) {
      await assert.rejects(reading, (error: unknown) => error instanceof ChunkRateLimitedError && error.retryAfterMs === BigInt(retryAfterMs));
      assert.equal(attempts, 2);
      assert.equal(timer.mock.callCount(), 1);
    } else {
      await registered[1].promise;
      assert.equal(timer.mock.calls[1].arguments[0], retryAfterMs);
      t.mock.timers.tick(retryAfterMs - 1);
      await Promise.resolve();
      assert.equal(retryEligible, false);
      assert.equal(attempts, 2);
      t.mock.timers.tick(1);
      assert.deepEqual(await reading, { done: false, value: { kind: "resync", position: position(2), parentEpoch: null, forkRevision: null } });
      assert.equal(retryEligible, true);
      assert.equal(attempts, 3);
    }
  } finally {
    t.mock.reset();
    t.mock.timers.reset();
    await watch.close(); await client.close(); await server.close();
  }
});

test("a reconnect keeps the plain column projection through a rename", { timeout: 5000 }, async () => {
  let watchSocket!: Socket;
  let described = 0;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") {
      const description = describeReply("u8").replace("%6\r\n", "%7\r\n") + bulk("epoch") + bulk(epoch);
      return ++described <= 2 ? description : description.replace(bulk("h"), bulk("renamed")).replace(`${bulk("version")}:1`, `${bulk("version")}:2`);
    }
    if (line === "WATCH t COLUMNS h, id") { watchSocket = socket; return replyPosition(1) + change(2); }
    if (line === `WATCH t COLUMNS renamed, id AFTER ${epoch} 2`) return replyPosition(2) + change(3, epoch, 2);
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, columns: ["h", "id"] });
  try {
    const first = await next(watch);
    assert.equal(first.kind, "change");
    assert.deepEqual(first.blocks[0].after, { h: 3, id: 7 });
    watchSocket.end();
    const renamed = await next(watch);
    assert.equal(renamed.kind, "change");
    assert.deepEqual(renamed.blocks[0].after, { renamed: 3, id: 7 });
  } finally { await watch.close(); await client.close(); await server.close(); }
});

test("slot reattaches at the server cut, redrives an applied ACK and replays an unapplied change", { timeout: 5000 }, async () => {
  const reissued = deferred();
  const sockets: Socket[] = [];
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === `WATCH t SLOT 's' TAKEOVER AFTER ${epoch} 1`) {
      sockets.push(socket); return replyPosition(1) + change(2);
    }
    if (line === "WATCH t SLOT 's'") {
      sockets.push(socket);
      return sockets.length === 2 ? replyPosition(1) + change(2) + change(3) : replyPosition(2) + change(3);
    }
    if (line === "ACK 2") {
      if (socket === sockets[0]) socket.end();
      else reissued.resolve();
      return null;
    }
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, slot: "s", takeover: true, after: position(1) });
  try {
    const first = await next(watch);
    assert.deepEqual(first.position, position(2));
    await assert.rejects(watch.ack(position(2, nextEpoch)), /current slot epoch/);
    await assert.rejects(watch.ack(position(3)), /last returned/);
    await assert.rejects(watch.replaceAreas(oldArea), /slot watch keeps the areas/);
    await watch.ack(first.position);
    assert.deepEqual((await next(watch)).position, position(3));
    await reissued.promise;
    sockets[1].end();
    assert.deepEqual((await next(watch)).position, position(3));
    assert.equal(server.requests.filter(({ line }) => line === "ACK 2").length, 2);
  } finally { await watch.close(); await client.close(); await server.close(); }
});

test("slot reconnect refuses a same-named slot on a replacement table", { timeout: 5000 }, async () => {
  let first!: Socket;
  let attempts = 0;
  const replacementClosed = deferred();
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") {
      return describeReply("u8").replace("%6\r\n", "%7\r\n") + bulk("epoch") + bulk(attempts === 0 ? epoch : nextEpoch);
    }
    if (line === "UNWATCH") return "+OK\r\n";
    assert.equal(line, "WATCH t SLOT 's'");
    if (++attempts === 1) { first = socket; return replyPosition(1) + change(2); }
    assert.equal(attempts, 2);
    socket.once("close", replacementClosed.resolve);
    return replyPosition(1, nextEpoch) + change(2, nextEpoch);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, slot: "s" });
  try {
    assert.deepEqual((await next(watch)).position, position(2));
    first.end("-ERR INTERNAL reason=watch_feed_failed watched table was renamed; watch it again\r\n");
    for (let read = 0; read < 2; read++) {
      await assert.rejects(watch.next(), (error: unknown) => error instanceof ChunkProtocolError &&
        error.command === "WATCH" && error.message.includes(`from ${epoch} to ${nextEpoch}`));
    }
    await replacementClosed.promise;
    await assert.rejects(watch.ack(position(1, nextEpoch)), { command: "ACK" });
    assert.equal(attempts, 2);
    assert.equal(server.requests.some(({ line }) => line.startsWith("ACK ")), false);
  } finally { await watch.close(); await client.close(); await server.close(); }
});

function partitionListing(acks: number[]): string {
  return array(map({ table: bulk("t"), name: bulk("s"), epoch: bulk(epoch), acked: integer(Math.min(...acks)),
    retained_bytes: integer(0), lost: "#f\r\n", partitions: array(...acks.map((acked, partition) => map({
      partition: integer(partition), acked: integer(acked), attached: "#t\r\n", peer: NULL, last_ack_ms: NULL,
    }))) }));
}

test("slot reconnect holds only the original requested partitions", { timeout: 5000 }, async () => {
  let original: Socket | undefined;
  const partitions = [0, 255];
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t SLOT 's' PARTITION 0, 255 TAKEOVER") {
      original = socket;
      return replyPosition(1) + change(2);
    }
    if (line === "WATCH t SLOT 's' PARTITION 0, 255") return replyPosition(1) + change(3);
    if (line === "SHOW SLOTS ON t PREFIX 's'") return partitionListing(Array.from({ length: 256 }, (_, i) => i === 1 ? 9 : 1));
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, slot: "s", partitions, takeover: true });
  try {
    assert.deepEqual((await next(watch)).position, position(2));
    partitions.push(1);
    original!.end();
    assert.deepEqual((await next(watch)).position, position(3));
  } finally { await watch.close(); await client.close(); await server.close(); }
});

test("a resumable slot cannot confirm close after losing a written ACK and exhausting reconnects", { timeout: 5000 }, async () => {
  const received = deferred();
  let stream!: Socket;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t SLOT 's'") { stream = socket; return replyPosition(1) + change(2); }
    if (line === "ACK 2") { received.resolve(); return null; }
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watchResumable("t", { slot: "s", maxReconnectAttempts: 0 });
    await watch.ack((await next(watch)).position);
    await received.promise;
    stream.end();
    await assert.rejects(watch.next(), ChunkConnectionError);
    await assert.rejects(watch.close(), { command: "UNWATCH" });
    assert.equal(server.requests.some(({ line }) => line === "UNWATCH"), false);
  } finally { await client.close(); await server.close(); }
});

test("slot replay removes applied chunk versions from a merged push", { timeout: 5000 }, async () => {
  const redriven = deferred();
  let acks = 0;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t SLOT 's' CHUNKS") return replyPosition(1) + chunks(2, 2);
    if (line === "WATCH t SLOT 's'") return replyPosition(1) + chunks(3, 2, 3);
    if (line === "ACK 2") {
      if (++acks === 1) socket.end(); else redriven.resolve();
      return null;
    }
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, slot: "s", chunks: true });
  try {
    await watch.ack((await next(watch)).position);
    const event = await next(watch);
    assert.equal(event.kind, "chunks");
    assert.deepEqual(event.position, position(3));
    assert.deepEqual(event.chunks.map(({ version }) => version), [3n]);
    await redriven.promise;
  } finally { await watch.close(); await client.close(); await server.close(); }
});

test("WATCH AREA drains old pushes and retains only confirmed filters across reconnects", { timeout: 5000 }, async () => {
  let first!: Socket;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return areaHello;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === `WATCH t ${oldFilter}`) { first = socket; return replyPosition(1); }
    if (line === `WATCH ${newFilter}`) {
      return Array.from({ length: 70 }, (_, i) => progress(i + 2)).join("") + replyPosition(71) + change(72);
    }
    if (line === `WATCH ${oldFilter}`) return "-ERR INVALID_ARGUMENT refused\r\n";
    if (line === `WATCH t ${newFilter} AFTER ${epoch} 72`) return replyPosition(72) + change(73);
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, ...oldArea });
  try {
    const replacement = watch.replaceAreas(newArea);
    for (let revision = 2; revision <= 71; revision++) {
      assert.deepEqual(await next(watch), { kind: "progress", position: position(revision) });
    }
    assert.deepEqual(await replacement, position(71));
    assert.deepEqual((await next(watch)).position, position(72));
    await assert.rejects(watch.replaceAreas(oldArea), /INVALID_ARGUMENT/);
    first.end();
    assert.deepEqual((await next(watch)).position, position(73));
  } finally { await watch.close(); await client.close(); await server.close(); }
});

test("disconnect just after a WATCH AREA reply reports missing old-area pushes", { timeout: 5000 }, async () => {
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return areaHello;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === `WATCH t ${oldFilter} CHUNKS`) return replyPosition(18) + progress(19);
    if (line === `WATCH ${newFilter}`) {
      // The server dropped the buffered old-area CHUNKS push at 20 and
      // disconnects after the reply, before its resync reaches the client.
      socket.end(replyPosition(20));
      return null;
    }
    if (line === `WATCH t ${newFilter} CHUNKS AFTER ${epoch} 20`) return replyPosition(20) + progress(21);
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, ...oldArea, chunks: true });
  try {
    assert.deepEqual(await next(watch), { kind: "progress", position: position(19) });
    assert.deepEqual(await watch.replaceAreas(newArea), position(20));
    assert.deepEqual(await next(watch), { kind: "resync", position: position(20) });
    assert.deepEqual(await next(watch), { kind: "progress", position: position(21) });
  } finally { await watch.close(); await client.close(); await server.close(); }
});

for (const state of ["unconfirmed", "confirmed", "undecodable"] as const) test(`loss with a ${state} WATCH AREA cut`, { timeout: 5000 }, async () => {
  const confirmed = state !== "unconfirmed";
  const lostSchema = state === "undecodable";
  let first!: Socket;
  let descriptions = 0;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return areaHello;
    if (line === "DESCRIBE t") {
      descriptions += 1;
      if (lostSchema && descriptions === 2) { socket.end(); return null; }
      return lostSchema && descriptions === 3 ? describeReply("u8").replace(`${bulk("version")}:1`, `${bulk("version")}:2`) : describeReply("u8");
    }
    if (line === `WATCH t ${oldFilter}`) { first = socket; return replyPosition(1); }
    if (line === `WATCH ${newFilter}`) {
      if (confirmed) return change(2, epoch, lostSchema ? 2 : 1) + replyPosition(2);
      socket.end(); return null;
    }
    if (confirmed && line === `WATCH t ${newFilter} AFTER ${epoch} 2`) return replyPosition(2) + change(3, epoch, lostSchema ? 2 : 1);
    if (!confirmed && line === `WATCH t ${oldFilter} AFTER ${epoch} 1`) return replyPosition(1) + change(2);
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, ...oldArea });
  try {
    if (confirmed) {
      assert.deepEqual(await watch.replaceAreas(newArea), position(2));
      // Wait for the server's FIN to reach the client before asking for an event.
      const ended = new Promise<void>((resolve) => first.once("close", () => resolve()));
      first.end();
      await ended;
      if (lostSchema) assert.deepEqual(await next(watch), { kind: "resync", position: position(2) });
      else {
        const oldChange = await next(watch);
        assert.equal(oldChange.kind, "change");
        assert.deepEqual(oldChange.position, position(2));
      }
    } else {
      await assert.rejects(watch.replaceAreas(newArea), { retryClass: "unknown_outcome" });
    }
    const event = await next(watch);
    assert.equal(event.kind, "change");
    assert.deepEqual(event.position, position(confirmed ? 3 : 2));
  } finally { await watch.close(); await client.close(); await server.close(); }
});

for (const lost of [false, true]) test(`reconnect ${lost ? "surfaces SLOT_LOST" : "bounds retries on SLOT_BUSY"}`, { timeout: 5000 }, async () => {
  let first!: Socket;
  let attempts = 0;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t SLOT 's' ACK TIMEOUT 50") {
      if (++attempts === 1) { first = socket; return replyPosition(1) + change(2); }
      return lost ? "-ERR SLOT_LOST reason=retention_limit lost\r\n" : "-ERR SLOT_BUSY reason=slot_attached still attached\r\n";
    }
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, slot: "s", ackTimeoutMs: 50, maxReconnectAttempts: 2 });
  try {
    assert.deepEqual((await next(watch)).position, position(2));
    first.end("-ERR INTERNAL reason=slot_watch_failed the table needs recovery\r\n");
    const error = lost ? ChunkSlotLostError : ChunkSlotBusyError;
    await assert.rejects(watch.next(), error);
    await assert.rejects(watch.next(), error);
    assert.equal(attempts, lost ? 2 : 3);
  } finally { await watch.close(); await client.close(); await server.close(); }
});

test("a consumer that is too slow ends its resumable slot watch", { timeout: 5000 }, async () => {
  let first!: Socket;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t SLOT 's' ACK TIMEOUT 50") { first = socket; return replyPosition(1) + change(2); }
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, slot: "s", ackTimeoutMs: 50 });
  try {
    assert.deepEqual((await next(watch)).position, position(2));
    first.end("-ERR TIMEOUT reason=ack_timeout oldest mutation was not acknowledged\r\n");
    for (let call = 0; call < 2; call++) {
      await assert.rejects(watch.next(), (error) => error instanceof ChunkStatementTimeoutError && error.reason === "ack_timeout");
    }
    assert.equal(server.requests.filter(({ line }) => line.startsWith("WATCH ")).length, 1);
  } finally { await watch.close(); await client.close(); await server.close(); }
});

test("closing a resumable watch cancels an in-flight reconnect", { timeout: 5000 }, async () => {
  const reconnect = deferred();
  let first!: Socket;
  let described = false;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") {
      if (described) { reconnect.resolve(); return null; }
      described = true;
      return describeReply("u8");
    }
    if (line === "WATCH t") { first = socket; return replyPosition(1); }
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", fast);
  try {
    first.end();
    const pending = watch.next();
    await reconnect.promise;
    await watch.close();
    assert.deepEqual(await pending, { done: true, value: undefined });
    assert.equal(server.requests.filter(({ line }) => line.startsWith("WATCH ")).length, 1);
  } finally { await watch.close(); await client.close(); await server.close(); }
});

for (const split of [false, true]) test("manual slot rejects an initial AFTER behind " + (split ? "one partition" : "the slot"), async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return split ? helloWith("slot_partitions") : FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line.startsWith("WATCH t SLOT")) return replyPosition(split ? 10 : 20) + change(21);
    if (line === "SHOW SLOTS ON t PREFIX 's'") return partitionListing([10, 20]);
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const options = { slot: "s", after: position(10) };
    await assert.rejects(client.watch("t", options), /advanced beyond the saved revision/);
    await assert.rejects(client.watchResumable("t", options), /advanced beyond the saved revision/);
    assert.ok(server.requests.every(({ line }) => !line.startsWith("ACK ")));
  } finally { await client.close(); await server.close(); }
});

for (const split of [false, true]) test("reconnect detects a same-epoch gap on " + (split ? "a faster selected partition" : "a recreated slot"), { timeout: 5000 }, async () => {
  let first: Socket | undefined;
  let attaches = 0;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return split ? helloWith("slot_partitions") : FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line.startsWith("WATCH t SLOT")) {
      if (++attaches === 1) { first = socket; return replyPosition(10) + change(11); }
      return replyPosition(split ? 10 : 20) + change(21);
    }
    if (line === "SHOW SLOTS ON t PREFIX 's'") return partitionListing([10, 50, attaches === 1 ? 13 : 20]);
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, slot: "s", partitions: split ? [0, 2] : undefined });
  try {
    assert.deepEqual((await next(watch)).position, position(11));
    first!.end();
    await assert.rejects(watch.next(), /advanced beyond the saved revision/);
    await assert.rejects(watch.ack(position(21)), { command: "ACK" });
    assert.equal(attaches, 2);
    assert.ok(server.requests.every(({ line }) => !line.startsWith("ACK ")));
  } finally { await watch.close(); await client.close(); await server.close(); }
});
