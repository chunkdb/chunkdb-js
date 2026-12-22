import test from "node:test";
import assert from "node:assert/strict";
import type { Socket } from "node:net";
import net from "node:net";
import tls from "node:tls";

import { ChunkClient, ChunkConnectionError, ChunkPool, ChunkProtocolError, ChunkRateLimitedError, ChunkServerError, ChunkTimeoutError, parseReply, type ChunkReply } from "../src/index";
import { ReplyReader } from "../src/protocol";
import { describeReply, FAKE_HELLO, startFakeServer, watchPosition } from "./fake-server";
import { testTlsPem } from "./tls-cert";
import { array, extendMap, integer, NULL, push } from "./wire-fixtures";

const EPOCH = "0123456789abcdef0123456789abcdef";
const bulk = (text: string) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`;
const messagesHello = FAKE_HELLO.replace("%8\r\n", "%9\r\n") + bulk("features") + "*1\r\n" + bulk("messages");
const resync = (revision = 2) => `>5\r\n${bulk("resync")}${bulk(EPOCH)}:${revision}\r\n_\r\n_\r\n`;
const change = (revision = 2, version = 1, value = ":7\r\n", coordinate = ":-1\r\n") =>
  `>10\r\n${bulk("change")}${bulk(EPOCH)}:${revision}\r\n:1234\r\n_\r\n:${version}\r\n*1\r\n*4\r\n${coordinate}:2\r\n_\r\n*2\r\n:3\r\n${value}_\r\n_\r\n*0\r\n`;

function encode(reply: ChunkReply): string {
  switch (reply.type) {
    case "bulk": return `$${reply.value.length}\r\n${reply.value.toString("latin1")}\r\n`;
    case "simple": return `+${reply.value}\r\n`;
    case "integer": return `:${reply.value}\r\n`;
    case "boolean": return `#${reply.value ? "t" : "f"}\r\n`;
    case "double": return `,${reply.value}\r\n`;
    case "null": return "_\r\n";
    case "array": case "push": return `${reply.type === "array" ? "*" : ">"}${reply.items.length}\r\n${reply.items.map(encode).join("")}`;
    case "map": return `%${reply.entries.length}\r\n${reply.entries.flatMap(([key, value]) => [encode(key), encode(value)]).join("")}`;
    case "error": return `-ERR ${reply.code} ${reply.message}\r\n`;
  }
}

function schema(version: number, type: string, edit: (columns: ChunkReply) => void = () => {}): string {
  const reply = parseReply(Buffer.from(describeReply(type)))!.reply;
  assert.equal(reply.type, "map");
  const columns = reply.entries.find(([key]) => key.type === "bulk" && key.value.toString() === "columns")![1];
  edit(columns);
  return `>2\r\n${bulk("schema")}%6\r\n${bulk("epoch")}${bulk(EPOCH)}${bulk("revision")}:3\r\n` +
    `${bulk("schema_version")}:${version}\r\n${bulk("dims")}:2\r\n${bulk("columns")}${encode(columns)}${bulk("chunk_columns")}*0\r\n`;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("WATCH pushes parse across every byte boundary", () => {
  const wire = Buffer.from(change() + schema(2, "u64") + resync());
  const expected = ["change", "schema", "resync"];
  for (const step of [1, 2, 7, wire.length]) {
    const reader = new ReplyReader();
    const kinds: string[] = [];
    for (let offset = 0; offset < wire.length; offset += step) {
      reader.push(wire.subarray(offset, offset + step));
      for (let reply = reader.next(); reply !== null; reply = reader.next()) {
        assert.equal(reply.type, "push");
        assert.equal(reply.items[0].type, "bulk");
        kinds.push(reply.items[0].value.toString());
      }
    }
    assert.deepEqual(kinds, expected);
  }
  assert.throws(() => parseReply(Buffer.from(">-1\r\n")), ChunkProtocolError);
  assert.throws(() => parseReply(Buffer.from("*1\r\n>0\r\n")), ChunkProtocolError);
  assert.throws(() => parseReply(Buffer.from(">1\r\n>0\r\n")), ChunkProtocolError);
});

test("WATCH has a dedicated socket, start and typed values", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u64");
    if (line === "WATCH t AREA -2 -1 TO 3 4 AFTER " + EPOCH + " 1") return watchPosition(EPOCH, 1) + change(2, 1, ":18446744073709551615\r\n");
    if (line === "PING") return "+PONG\r\n";
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    await client.connect();
    const watch = await client.watch("t", { area: { cx0: -2, cy0: -1, cx1: 3, cy1: 4 }, after: { epoch: EPOCH, revision: 1n } });
    assert.deepEqual(watch.start, { epoch: EPOCH, revision: 1n });
    assert.equal(await client.ping(), "PONG");
    assert.equal(server.connections, 3);
    assert.deepEqual(await watch.next(), { done: false, value: { kind: "change", position: { epoch: EPOCH, revision: 2n }, commitTimeMs: 1234n, user: null, schemaVersion: 1,
      blocks: [{ x: -1n, y: 2n, before: null, after: { id: 3, h: 18446744073709551615n } }], tag: null, txn: null, chunkChanges: [] } });
    await watch.close();
    assert.equal(await client.ping(), "PONG");
  } finally { await client.close(); await server.close(); }
});

for (const kind of ["change", "chunks"] as const) {
  test(`WATCH delivers binary messages on a message-only ${kind} push`, async () => {
    const payload = Buffer.from([0x00, 0x0a, 0xff]);
    const prefix = kind === "change" ? ">11" : ">10";
    const push = (revision: number) => `${prefix}\r\n${bulk(kind)}${bulk(EPOCH)}:${revision}\r\n:1234\r\n_\r\n:1\r\n*0\r\n_\r\n_\r\n` +
      (kind === "change" ? "*0\r\n" : "");
    const watched = kind === "chunks" ? "WATCH t CHUNKS" : "WATCH t";
    const server = await startFakeServer(({ line }) => {
      if (line === "HELLO 3") return messagesHello;
      if (line === "DESCRIBE t") return describeReply("u8");
      if (line === watched) return Buffer.concat([
        Buffer.from(watchPosition(EPOCH, 1) + push(2) + `*1\r\n*2\r\n${bulk("jobs.ready")}$3\r\n`),
        payload,
        Buffer.from("\r\n" + push(3) + `*1\r\n*2\r\n${bulk("jobs.empty")}${bulk("")}`),
      ]);
      if (line === "UNWATCH") return "+OK\r\n";
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port });
    try {
      const watch = await client.watch("t", { chunks: kind === "chunks" });
      const { value, done } = await watch.next();
      assert.equal(done, false);
      assert.equal(value.kind, kind);
      assert.equal(value.position.revision, 2n);
      assert.deepEqual(value.kind === "change" ? value.blocks : value.chunks, []);
      assert.deepEqual(value.messages, [{ channel: "jobs.ready", payload }]);
      const empty = await watch.next();
      assert.equal(empty.done, false);
      assert.equal(empty.value.kind, kind);
      assert.equal(empty.value.position.revision, 3n);
      assert.deepEqual(empty.value.messages, [{ channel: "jobs.empty", payload: Buffer.alloc(0) }]);
      await watch.close();
    } finally { await client.close(); await server.close(); }
  });
}

test("the negotiated WATCH message limit rejects an oversized bulk header before its body arrives", () => {
  const wire = Buffer.from(change().replace(">10", ">11") + `*1\r\n*2\r\n${bulk("topic")}$16385\r\n`);
  const legacy = new ReplyReader();
  legacy.push(wire);
  assert.equal(legacy.next(), null);
  const negotiated = new ReplyReader();
  negotiated.push(wire);
  assert.throws(() => negotiated.next(undefined, true), /WATCH message payload exceeds 16384 bytes/);
  const bounded = new ReplyReader();
  bounded.push(Buffer.concat([
    wire.subarray(0, -7), Buffer.from("16384\r\n"), Buffer.alloc(16384), Buffer.from("\r\n"),
  ]));
  assert.equal(bounded.next(undefined, true)?.type, "push");
});

test("WATCH caches schemas by version and preserves overflow coordinates", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t") return watchPosition(EPOCH, 1) + schema(2, "u64") + change(4, 2, ":9007199254740993\r\n", "*2\r\n:9223372036854775807\r\n:3\r\n") + change(5, 1) + resync(6);
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watch("t");
    const event = (await watch.next()).value;
    assert.equal(event.kind, "schema");
    assert.equal(event.version, 2);
    assert.equal(event.columns[1].typeName, "u64");
    // Public column descriptions do not own the decoder's cached schema.
    event.columns[1].name = "changed_by_caller";
    if (event.columns[1].type.kind === "u") event.columns[1].type.bits = 8;
    event.columns.reverse();
    const wide = (await watch.next()).value;
    assert.equal(wide.kind, "change");
    assert.deepEqual(wide.blocks[0].x, { chunk: 9223372036854775807n, offset: 3 });
    assert.equal(wide.blocks[0].after!.h, 9007199254740993n);
    const older = (await watch.next()).value;
    assert.equal(older.kind, "change");
    assert.equal(older.blocks[0].after!.h, 7);
    assert.deepEqual((await watch.next()).value, { kind: "resync", position: { epoch: EPOCH, revision: 6n }, parentEpoch: null, forkRevision: null });
    assert.equal(server.requests.filter(({ line }) => line === "DESCRIBE t").length, 1);
    await watch.close();
  } finally { await client.close(); await server.close(); }
});

test("WATCH fetches an uncached event schema on another socket", async () => {
  let descriptions = 0;
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") {
      descriptions += 1;
      return descriptions === 1 ? describeReply("u8") : describeReply("u64").replace(`${bulk("version")}:1`, `${bulk("version")}:2`);
    }
    if (line === "WATCH t") return watchPosition(EPOCH, 1) + change(2, 2, ":9007199254740993\r\n");
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watch("t");
    const event = (await watch.next()).value;
    assert.equal(event.kind, "change");
    assert.equal(event.blocks[0].after!.h, 9007199254740993n);
    assert.equal(descriptions, 2);
    assert.equal(server.connections, 3);
    await watch.close();
  } finally { await client.close(); await server.close(); }
});

test("WATCH fallback keeps projected column IDs and order after a rename", async () => {
  let descriptions = 0;
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") {
      return ++descriptions <= 2 ? extendMap(describeReply("u8"), { epoch: bulk(EPOCH) }) : describeReply("u64")
        .replace(`${bulk("version")}:1`, `${bulk("version")}:2`).replace(bulk("h"), bulk("renamed"));
    }
    if (line === "WATCH t COLUMNS h, id") return watchPosition(EPOCH, 1) +
      `>10\r\n${bulk("change")}${bulk(EPOCH)}:2\r\n:1234\r\n_\r\n:2\r\n*1\r\n*4\r\n:-1\r\n:2\r\n_\r\n*2\r\n:9007199254740993\r\n:3\r\n_\r\n_\r\n*0\r\n`;
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watch("t", { columns: ["h", "id"] });
    try {
      const event = (await watch.next()).value;
      assert.equal(event.kind, "change");
      assert.deepEqual(event.blocks[0].after, { renamed: 9007199254740993n, id: 3 });
      assert.deepEqual(Object.keys(event.blocks[0].after!), ["renamed", "id"]);
      assert.equal(descriptions, 3);
    } finally { await watch.close(); }
  } finally { await client.close(); await server.close(); }
});

test("WATCH returns the server error for an unknown projected column", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t COLUMNS missing") return "-ERR INVALID_ARGUMENT unknown feed column: missing\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    await assert.rejects(client.watch("t", { columns: ["missing"] }), (error: unknown) =>
      error instanceof ChunkServerError && error.serverCode === "INVALID_ARGUMENT" && error.serverMessage === "unknown feed column: missing");
  } finally { await client.close(); await server.close(); }
});

test("WATCH refuses a projected column added after its description", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return extendMap(describeReply("u8"), { epoch: bulk(EPOCH) });
    if (line === "WATCH t COLUMNS added, id") return watchPosition(EPOCH, 1);
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    await assert.rejects(client.watch("t", { columns: ["added", "id"] }), (error: unknown) =>
      error instanceof ChunkProtocolError && /projected column added is unavailable/.test(error.message));
  } finally { await client.close(); await server.close(); }
});

test("WATCH refuses to decode an unavailable historical schema", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t") return watchPosition(EPOCH, 1) + change(2, 9);
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watch("t");
    await assert.rejects(watch.next(), (error: unknown) => error instanceof ChunkProtocolError && /version 9 is unavailable/.test(error.message));
    await watch.close();
  } finally { await client.close(); await server.close(); }
});

test("WATCH close drains pushes and waits for UNWATCH acknowledgment", async () => {
  const unwatch = deferred();
  const acknowledge = deferred();
  const server = await startFakeServer(async ({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    // More than the receive queue: close must resume and drain it.
    if (line === "WATCH t") return watchPosition(EPOCH, 1) + resync().repeat(128);
    if (line === "UNWATCH") { unwatch.resolve(); await acknowledge.promise; return resync(3) + "+OK\r\n"; }
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watch("t");
    let closed = false;
    const closing = watch.close().then(() => { closed = true; });
    assert.equal(watch.close(), watch.close());
    await unwatch.promise;
    assert.equal(closed, false);
    acknowledge.resolve();
    await closing;
    assert.deepEqual(await watch.next(), { done: true, value: undefined });
    assert.equal(server.requests.filter(({ line }) => line === "UNWATCH").length, 1);
  } finally { acknowledge.resolve(); await client.close(); await server.close(); }
});

test("WATCH close wakes idle and concurrent next calls", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t") return watchPosition(EPOCH, 1);
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port, commandTimeoutMs: 100 });
  try {
    const watch = await client.watch("t");
    const pending = [watch.next(), watch.next()];
    await watch.close();
    assert.deepEqual(await Promise.all(pending), [{ done: true, value: undefined }, { done: true, value: undefined }]);
  } finally { await client.close(); await server.close(); }
});

test("WATCH close aborts a schema connection stalled during TLS setup", { timeout: 3000 }, async (t) => {
  const stalled = deferred();
  const sockets = new Set<Socket>();
  let connections = 0;
  const secureContext = tls.createSecureContext({
    ...testTlsPem(),
  });
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    if (++connections === 3) { stalled.resolve(); return; }
    const secure = new tls.TLSSocket(socket, { isServer: true, secureContext });
    secure.on("error", () => {});
    let buffer = "";
    secure.on("data", (data) => {
      buffer += data.toString();
      for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
        const line = buffer.slice(0, at).replace(/\r$/, "");
        buffer = buffer.slice(at + 1);
        if (line === "HELLO 3") secure.write(FAKE_HELLO);
        else if (line === "DESCRIBE t") secure.write(describeReply("u8"));
        else if (line === "WATCH t") secure.write(watchPosition(EPOCH, 1) + change(2, 9));
        else if (line === "UNWATCH") secure.write("+OK\r\n");
        else throw new Error(line);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const client = new ChunkClient({ port: address.port, tls: true, tlsInsecure: true, connectTimeoutMs: 60000 });
  try {
    const watch = await client.watch("t");
    const pending = watch.next();
    await stalled.promise;
    await watch.close();
    assert.deepEqual(await pending, { done: true, value: undefined });
  } finally { await client.close(); }
});

test("WATCH transport loss ends iteration without reconnecting", async () => {
  const watching = deferred<Socket>();
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t") { watching.resolve(socket); return watchPosition(EPOCH, 1); }
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watch("t");
    const next = watch.next();
    (await watching.promise).destroy();
    await assert.rejects(next, ChunkConnectionError);
    await assert.rejects(watch.next(), ChunkConnectionError);
    await watch.close();
    assert.equal(server.connections, 2);
    assert.equal(server.requests.some(({ line }) => line === "UNWATCH"), false);
  } finally { await client.close(); await server.close(); }
});

test("WATCH errors at startup and during streaming retain their codes", async () => {
  for (const code of ["NO_TABLE", "BUSY", "SLOT_LOST"]) {
    const socketReady = deferred<Socket>();
    let rejectStart = true;
    const server = await startFakeServer(({ line }, socket) => {
      if (line === "HELLO 3") return FAKE_HELLO;
      if (line === "DESCRIBE t") return describeReply("u8");
      if (line === "WATCH t") {
        if (rejectStart) return `-ERR ${code} refused\r\n`;
        socketReady.resolve(socket);
        return watchPosition(EPOCH, 1);
      }
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port });
    try {
      const typed = (error: unknown) => error instanceof ChunkServerError && error.serverCode === code;
      await assert.rejects(client.watch("t"), typed);
      rejectStart = false;
      const watch = await client.watch("t");
      const next = watch.next();
      (await socketReady.promise).write(`-ERR ${code} ended\r\n`);
      await assert.rejects(next, typed);
      await watch.close();
    } finally { await client.close(); await server.close(); }
  }
});

test("WATCH validates options before opening any socket", async () => {
  const client = new ChunkClient();
  await assert.rejects(client.watch("t\r\nPING"), ChunkProtocolError);
  await assert.rejects(client.watch("t", { after: { epoch: "no", revision: 1n } }), ChunkProtocolError);
  await assert.rejects(client.watch("t", { after: { epoch: EPOCH, revision: -1n } }), ChunkProtocolError);
  await assert.rejects(client.watch("t", { area: { cx0: 1, cy0: 0, cx1: 0, cy1: 0 } }), ChunkProtocolError);
  await client.close();
  await assert.rejects(client.watch("t"), ChunkConnectionError);
});

test("WATCH rejects a push before the start acknowledgment", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t") return resync() + watchPosition(EPOCH, 1);
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    await assert.rejects(client.watch("t"), (error: unknown) => error instanceof ChunkProtocolError && /preceded/.test(error.message));
  } finally { await client.close(); await server.close(); }
});

test("WATCH rejects empty schemas and duplicate column names or IDs", async () => {
  for (const field of ["empty", "name", "id"]) {
    const frame = schema(2, "u64", (columns) => {
      assert.equal(columns.type, "array");
      if (field === "empty") { columns.items = []; return; }
      const [first, second] = columns.items;
      assert.equal(first.type, "map");
      assert.equal(second.type, "map");
      const keyIs = (key: ChunkReply) => key.type === "bulk" && key.value.toString() === field;
      second.entries.find(([key]) => keyIs(key))![1] = first.entries.find(([key]) => keyIs(key))![1];
    });
    const server = await startFakeServer(({ line }) => {
      if (line === "HELLO 3") return FAKE_HELLO;
      if (line === "DESCRIBE t") return describeReply("u8");
      if (line === "WATCH t") return watchPosition(EPOCH, 1) + frame;
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port });
    try {
      const watch = await client.watch("t");
      await assert.rejects(watch.next(), (error: unknown) => error instanceof ChunkProtocolError && /nonempty|duplicate/.test(error.message));
      await watch.close();
    } finally { await client.close(); await server.close(); }
  }
});

test("WATCH rows preserve a column named __proto__ as an own value", async () => {
  const frame = schema(2, "u8", (columns) => {
    assert.equal(columns.type, "array");
    assert.equal(columns.items[0].type, "map");
    const name = columns.items[0].entries.find(([key]) => key.type === "bulk" && key.value.toString() === "name")!;
    name[1] = { type: "bulk", value: Buffer.from("__proto__") };
  });
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t") return watchPosition(EPOCH, 1) + frame + change(4, 2);
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watch("t");
    assert.equal((await watch.next()).value.kind, "schema");
    const event = (await watch.next()).value;
    assert.equal(event.kind, "change");
    assert.equal(Object.hasOwn(event.blocks[0].after!, "__proto__"), true);
    assert.equal(event.blocks[0].after!.__proto__, 3);
    assert.equal(Object.getPrototypeOf(event.blocks[0].after!), Object.prototype);
    await watch.close();
  } finally { await client.close(); await server.close(); }
});

test("WATCH fails malformed event rows, message payloads and unsolicited replies", async () => {
  const nullPayload = change().replace(">10", ">11") + `*1\r\n*2\r\n${bulk("topic")}_\r\n`;
  for (const frame of [change().replace("*2\r\n:3\r\n:7\r\n", "*1\r\n:3\r\n"), nullPayload, "+PONG\r\n"]) {
    const ready = deferred<Socket>();
    const server = await startFakeServer(({ line }, socket) => {
      if (line === "HELLO 3") return messagesHello;
      if (line === "DESCRIBE t") return describeReply("u8");
      if (line === "WATCH t") { ready.resolve(socket); return watchPosition(EPOCH, 1); }
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port });
    try {
      const watch = await client.watch("t");
      const next = watch.next();
      (await ready.promise).write(frame);
      await assert.rejects(next, ChunkProtocolError);
      await watch.close();
    } finally { await client.close(); await server.close(); }
  }
});

test("WATCH UNWATCH timeout closes the dedicated socket", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t") return watchPosition(EPOCH, 1);
    if (line === "UNWATCH") return null;
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port, commandTimeoutMs: 100 });
  try {
    const watch = await client.watch("t");
    await assert.rejects(watch.close(), ChunkTimeoutError);
    assert.deepEqual(await watch.next(), { done: true, value: undefined });
  } finally { await client.close(); await server.close(); }
});

test("pool WATCH uses dedicated connections and for-await break closes it", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t") return watchPosition(EPOCH, 1) + resync();
    if (line === "UNWATCH") return "+OK\r\n";
    if (line === "PING") return "+PONG\r\n";
    throw new Error(line);
  });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    const watch = await pool.watch("t");
    assert.equal(await pool.ping(), "PONG");
    for await (const event of watch) { assert.equal(event.kind, "resync"); break; }
    assert.equal(server.requests.filter(({ line }) => line === "UNWATCH").length, 1);
    assert.equal(await pool.ping(), "PONG");
    await pool.close();
    await assert.rejects(pool.watch("t"), ChunkConnectionError);
  } finally { await pool.close(); await server.close(); }
});

test("slot WATCH sends write-only ACKs in order before UNWATCH and validates returned positions", { timeout: 3000 }, async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === `WATCH t SLOT 'consumer' AREA -1 0 TO 1 2 AFTER ${EPOCH} 1`) return watchPosition(EPOCH, 1) + change(2) + change(3);
    if (line.startsWith("ACK ")) return null; // There is intentionally no successful reply.
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port, commandTimeoutMs: 100 });
  try {
    const watch = await client.watch("t", { slot: "consumer", area: { cx0: -1, cy0: 0, cx1: 1, cy1: 2 }, after: { epoch: EPOCH, revision: 1n } });
    await watch.ack(1n); // The starting position is eligible even before any event.
    const first = (await watch.next()).value;
    first.position.revision = 1000n; watch.start.revision = 1000n; // Public objects do not own ACK bounds.
    await assert.rejects(watch.ack(1000n), ChunkProtocolError);
    for (const revision of [-1n, 4n, 1n << 64n, 2 as unknown as bigint]) await assert.rejects(watch.ack(revision), ChunkProtocolError);
    assert.equal((await watch.next()).value.position.revision, 3n);
    const sending = [watch.ack(2n), watch.ack(3n), watch.ack(2n)];
    const closing = watch.close(); await Promise.all([...sending, closing]);
    await assert.rejects(watch.ack(3n), ChunkConnectionError);
    assert.deepEqual(server.requests.filter(({ line }) => /^(ACK|UNWATCH)/.test(line)).map(({ line }) => line), ["ACK 1", "ACK 2", "ACK 3", "ACK 2", "UNWATCH"]);
  } finally { await client.close(); await server.close(); }
});

test("slot ACK rejection allows a lower ACK and leaves iteration usable", { timeout: 3000 }, async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t SLOT 'consumer'") return watchPosition(EPOCH, 1) + change(2);
    if (line === "ACK 2") return "-ERR INVALID_ARGUMENT rejected ACK\r\n" + change(3);
    if (line === "ACK 1" || line === "ACK 3") return null;
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watch("t", { slot: "consumer" });
    assert.equal((await watch.next()).value.position.revision, 2n); await watch.ack(2n);
    await assert.rejects(watch.next(), (error: unknown) => error instanceof ChunkServerError && error.serverCode === "INVALID_ARGUMENT" && error.command === "ACK");
    await watch.ack(1n);
    assert.equal((await watch.next()).value.position.revision, 3n);
    await watch.ack(3n); await watch.close();
    assert.deepEqual(server.requests.filter(({ line }) => line.startsWith("ACK ")).map(({ line }) => line), ["ACK 2", "ACK 1", "ACK 3"]);
  } finally { await client.close(); await server.close(); }
});

for (const kind of ["schema", "resync"] as const) {
  test(`slot ${kind} events do not advance the ACK upper bound`, { timeout: 3000 }, async () => {
    const server = await startFakeServer(({ line }) => {
      if (line === "HELLO 3") return FAKE_HELLO;
      if (line === "DESCRIBE t") return describeReply("u8");
      if (line === "WATCH t SLOT 'consumer'") {
        return watchPosition(EPOCH, 1) + change(2) + (kind === "schema" ? schema(1, "u8") : resync(3)) + change(3);
      }
      if (line.startsWith("ACK ")) return null;
      if (line === "UNWATCH") return "+OK\r\n";
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port });
    try {
      const watch = await client.watch("t", { slot: "consumer" });
      await watch.ack(1n);
      await assert.rejects(watch.ack(2n), ChunkProtocolError); // Queued changes have not been returned.
      assert.equal((await watch.next()).value.kind, "change");
      const event = (await watch.next()).value;
      assert.equal(event.kind, kind);
      assert.equal(event.position.revision, 3n);
      await assert.rejects(watch.ack(3n), ChunkProtocolError);
      await watch.ack(2n);
      assert.equal((await watch.next()).value.kind, "change");
      await watch.ack(3n); await watch.close();
      assert.deepEqual(server.requests.filter(({ line }) => line.startsWith("ACK ")).map(({ line }) => line), ["ACK 1", "ACK 2", "ACK 3"]);
    } finally { await client.close(); await server.close(); }
  });
}

const rateLimitedAck = "-ERR RATE_LIMITED reason=statements_per_sec retry_after_ms=7 limited\r\n";
const busyAck = "-ERR BUSY reason=user_admission_memory allocation refused\r\n";

test("a rate-limited ACK on a resumable slot is reported once and the stream continues", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t SLOT 'consumer'") return watchPosition(EPOCH, 1) + change(2);
    if (line === "ACK 2") return rateLimitedAck + change(3);
    if (line === "ACK 3") return null;
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watchResumable("t", { slot: "consumer" });
    const first = await watch.next();
    assert.equal(first.done, false);
    await watch.ack(first.value.position);
    await assert.rejects(watch.next(), (error: unknown) => error instanceof ChunkRateLimitedError &&
      error.command === "ACK" && error.retryAfterMs === 7n);
    const second = await watch.next();
    assert.equal(second.done, false);
    assert.equal(second.value.position.revision, 3n);
    await watch.ack(second.value.position);
    await watch.close();
    assert.equal(server.requests.filter(({ line }) => line.startsWith("WATCH ")).length, 1);
  } finally { await client.close(); await server.close(); }
});

for (const refusal of ["-ERR INVALID_ARGUMENT rejected ACK\r\n", rateLimitedAck, busyAck]) {
  test(`an ACK ${refusal.split(" ")[1]} during close cannot consume the UNWATCH acknowledgment`, async () => {
    const received = deferred(); const rejected = deferred();
    const server = await startFakeServer(async ({ line }) => {
      if (line === "HELLO 3") return FAKE_HELLO;
      if (line === "DESCRIBE t") return describeReply("u8");
      if (line === "WATCH t SLOT 'consumer'") return watchPosition(EPOCH, 1) + change(2);
      if (line === "ACK 2") { received.resolve(); await rejected.promise; return refusal + change(3); }
      if (line === "UNWATCH") return "+OK\r\n";
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port });
    try {
      const watch = await client.watch("t", { slot: "consumer" });
      await watch.next(); await watch.ack(2n); await received.promise;
      const closing = watch.close(); rejected.resolve(); await closing;
      assert.deepEqual(await watch.next(), { done: true, value: undefined });
      assert.equal(server.requests.filter(({ line }) => line === "UNWATCH").length, 1);
    } finally { rejected.resolve(); await client.close(); await server.close(); }
  });
}

test("a rate-limited UNWATCH without outstanding ACKs reaches close", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t SLOT 'consumer'") return watchPosition(EPOCH, 1);
    if (line === "UNWATCH") return rateLimitedAck;
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watch("t", { slot: "consumer" });
    await assert.rejects(watch.close(), (error: unknown) => error instanceof ChunkRateLimitedError && error.command === "UNWATCH");
  } finally { await client.close(); await server.close(); }
});

test("a silent ACK cannot make an unconfirmed UNWATCH succeed", { timeout: 3000 }, async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t SLOT 'consumer'") return watchPosition(EPOCH, 1);
    if (line === "ACK 1") return null;
    if (line === "UNWATCH") return rateLimitedAck;
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port, commandTimeoutMs: 500 });
  try {
    const watch = await client.watch("t", { slot: "consumer" });
    await watch.ack(1n);
    await assert.rejects(watch.close(), (error: unknown) => error instanceof ChunkTimeoutError && error.command === "UNWATCH");
    assert.deepEqual(server.requests.slice(-2).map(({ line }) => line), ["ACK 1", "UNWATCH"]);
  } finally { await client.close(); await server.close(); }
});

test("slot close reports a disconnect after a written ACK and before UNWATCH", async () => {
  const received = deferred<Socket>();
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t SLOT 'consumer'") return watchPosition(EPOCH, 1) + change(2);
    if (line === "ACK 2") { received.resolve(socket); return null; }
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watch("t", { slot: "consumer" });
    assert.equal((await watch.next()).value.position.revision, 2n);
    await watch.ack(2n);
    (await received.promise).end();
    await assert.rejects(watch.next(), ChunkConnectionError);
    await assert.rejects(watch.close(), (error: unknown) => error instanceof ChunkConnectionError &&
      error.command === "UNWATCH" && error.cause instanceof ChunkConnectionError);
    assert.equal(server.requests.some(({ line }) => line === "UNWATCH"), false);
  } finally { await client.close(); await server.close(); }
});

test("ordinary WATCH rejects ACK locally and retains its stream", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t") return watchPosition(EPOCH, 1) + change(2);
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watch("t"); await assert.rejects(watch.ack(1n), ChunkProtocolError);
    assert.equal((await watch.next()).value.kind, "change"); await watch.close();
    assert.equal(server.requests.some(({ line }) => line.startsWith("ACK ")), false);
  } finally { await client.close(); await server.close(); }
});

test("WATCH refuses two same-type renames during setup before exposing a projected push", async () => {
  let opened = false;
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") {
      const initial = describeReply("u10");
      const renamed = initial.replace(bulk("name") + bulk("id"), bulk("name") + bulk("c"))
        .replace(bulk("name") + bulk("h"), bulk("name") + bulk("id"))
        .replace(bulk("version") + integer(1), bulk("version") + integer(3));
      return extendMap(opened ? renamed : initial, { epoch: bulk(EPOCH) });
    }
    if (line === "WATCH t COLUMNS id") {
      opened = true;
      const row = array(integer(0), integer(0), NULL, array(integer(7)));
      return watchPosition(EPOCH, 3) + push(bulk("change"), bulk(EPOCH), integer(4), integer(1), NULL, integer(3), array(row), NULL, NULL, array());
    }
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    await assert.rejects(client.watch("t", { columns: ["id"] }), /projected schema changed/);
    assert.deepEqual(server.requests.map(({ line }) => line), ["HELLO 3", "DESCRIBE t", "WATCH t COLUMNS id", "HELLO 3", "DESCRIBE t"]);
  } finally { await client.close(); await server.close(); }
});

test("drained WATCH bounds schema history and fails closed on an evicted, unavailable layout", async () => {
  const updates = Array.from({ length: 100 }, (_, i) => schema(i + 2, "u8").replace(bulk("h"), bulk(i % 2 ? "h" : "renamed")));
  let describes = 0;
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") {
      return describeReply("u8").replace(bulk("version") + integer(1), bulk("version") + integer(++describes === 1 ? 1 : 101));
    }
    if (line === "WATCH t") return watchPosition(EPOCH, 1) + updates.join("") + change(102, 101) + change(103, 2);
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watch("t");
    try {
      for (let i = 0; i < updates.length; i++) assert.equal((await watch.next()).value.kind, "schema");
      assert.equal((await watch.next()).value.kind, "change");
      assert.ok(watch["schemas"].size <= 8);
      await assert.rejects(watch.next(), /schema version 2 is unavailable/);
      assert.equal(describes, 2);
    } finally { await watch.close(); }
  } finally { await client.close(); await server.close(); }
});

for (const resumable of [true, false]) test("BUSY admission rejects only the outstanding ACK on " + (resumable ? "a resumable" : "a plain") + " watch", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t SLOT 'consumer'") return watchPosition(EPOCH, 1) + change(2);
    if (line === "ACK 2") return busyAck + change(3);
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = resumable ? await client.watchResumable("t", { slot: "consumer" }) : await client.watch("t", { slot: "consumer" });
    try {
      const first = (await watch.next()).value;
      if ("assignment" in watch) await watch.ack(first.position.revision);
      else await watch.ack(first.position);
      await assert.rejects(watch.next(), { command: "ACK", serverCode: "BUSY", reason: "user_admission_memory" });
      assert.equal((await watch.next()).value.position.revision, 3n);
      assert.equal(server.requests.filter(({ line }) => line.startsWith("WATCH ")).length, 1);
    } finally { await watch.close(); }
  } finally { await client.close(); await server.close(); }
});
