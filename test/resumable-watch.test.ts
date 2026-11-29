import assert from "node:assert/strict";
import type { Socket } from "node:net";
import test from "node:test";
import { ChunkClient, ChunkConnectionError, ChunkSlotBusyError, ChunkSlotLostError, type ChunkResumableWatch, type ChunkWatchEvent } from "../src/index";
import { describeReply, FAKE_HELLO, startFakeServer } from "./fake-server";

const epoch = "a".repeat(32), nextEpoch = "b".repeat(32);
const fast = { initialReconnectDelayMs: 1, maxReconnectDelayMs: 2 };
const oldArea = { area: { cx0: 0, cy0: 0, cx1: 1, cy1: 1 } };
const newArea = { areas: [{ cx0: 2, cy0: 2, cx1: 3, cy1: 3 }, { cx0: 5, cy0: 5, cx1: 5, cy1: 5 }] };
const oldFilter = "AREA 0 0 TO 1 1", newFilter = "AREA 2 2 TO 3 3, AREA 5 5 TO 5 5";
const bulk = (value: string) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
const position = (revision: number, id = epoch) => ({ epoch: id, revision: BigInt(revision) });
const replyPosition = (revision: number, id = epoch) => `%2\r\n${bulk("epoch")}${bulk(id)}${bulk("revision")}:${revision}\r\n`;
const progress = (revision: number, id = epoch) => `>3\r\n${bulk("progress")}${bulk(id)}:${revision}\r\n`;
const resync = (revision: number, id = epoch) => `>5\r\n${bulk("resync")}${bulk(id)}:${revision}\r\n_\r\n_\r\n`;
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

test("a reconnect keeps the plain column projection through a rename", { timeout: 5000 }, async () => {
  let watchSocket!: Socket;
  let described = 0;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") {
      const description = describeReply("u8").replace("%6\r\n", "%7\r\n") + bulk("epoch") + bulk(epoch);
      return ++described === 1 ? description : description.replace(bulk("h"), bulk("renamed")).replace(`${bulk("version")}:1`, `${bulk("version")}:2`);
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
    if (line === "WATCH t SLOT 's' PARTITION 0, 255") return replyPosition(2) + change(3);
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
    if (line === "WATCH t SLOT 's'") {
      if (++attempts === 1) { first = socket; return replyPosition(1); }
      return lost ? "-ERR SLOT_LOST reason=retention_limit lost\r\n" : "-ERR SLOT_BUSY still attached\r\n";
    }
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchResumable("t", { ...fast, slot: "s", maxReconnectAttempts: 2 });
  try {
    first.end();
    const error = lost ? ChunkSlotLostError : ChunkSlotBusyError;
    await assert.rejects(watch.next(), error);
    await assert.rejects(watch.next(), error);
    assert.equal(attempts, lost ? 2 : 3);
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
