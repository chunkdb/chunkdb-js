import test from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkPool, ChunkProtocolError, emptyChunk, parseReply } from "../src/index";
import { ReplyReader } from "../src/protocol";
import { parseDescribe } from "../src/schema";
import { encodeSectionedChunk } from "../src/sectioned-chunk";
import { describeReply, startFakeServer } from "./fake-server";
import { array, bulk, extendMap, helloWith, integer, map, NULL, observeRequestSockets, unsignedFrame } from "./wire-fixtures";

const page = (rows: string, after: string | null) => map({
  rows, more: after === null ? "#f\r\n" : "#t\r\n", after: after === null ? NULL : bulk(after), future: map({}),
});
const max = (1n << 64n) - 1n;
const min = -(1n << 63n);
const where = { text: "id = $1", args: [{ column: "id", value: 7 }] };
const lookup = "GET BLOCKS FROM t WHERE id = $1 COLUMNS h, id LIMIT 1";
const describe3D = extendMap(describeReply("u64")
  .replace("$5\r\nchunk\r\n*2\r\n:4\r\n:4\r\n", "$5\r\nchunk\r\n*3\r\n:4\r\n:4\r\n:4\r\n")
  .replace("$5\r\nlarge\r\n*2\r\n:8\r\n:8\r\n", "$5\r\nlarge\r\n*3\r\n:8\r\n:8\r\n:8\r\n"), { dims: integer(3) });

test("GET BLOCKS WHERE decodes 3D rows, an empty continuation and a terminal page", async () => {
  const server = await startFakeServer(({ line, frames }) => {
    if (line === "HELLO 3") return helloWith("block_value_lookup", "future");
    if (line === "DESCRIBE t") return describe3D;
    if (line === "BEGIN READ ONLY") return "+OK\r\n";
    if (line === "COMMIT") return NULL;
    assert.deepEqual(frames, [unsignedFrame(7)]);
    if (line === lookup) return page(array(), "opaque==");
    if (line === lookup + " AFTER 'opaque==' ALLOW SCAN") {
      return page(array(array(integer(min), integer(-1), integer(0), integer(max), integer(7))), null);
    }
    if (line === lookup + " ALLOW SCAN") return page(array(), null);
    throw new Error(line);
  });
  const pool = new ChunkPool({ port: server.port, table: "t", maxConnections: 1 });
  try {
    const options = { columns: ["h", "id"], limit: 1 };
    const first = await pool.getBlocksByValue(where, options);
    assert.deepEqual(first, { rows: [], more: true, after: "opaque==" });
    assert.deepEqual(await pool.getBlocksByValue(where, { ...options, after: first.after!, allowScan: true }), {
      rows: [{ x: min, y: -1n, z: 0n, values: { h: max, id: 7 } }], more: false, after: null,
    });
    await pool.transaction(async (tx) => {
      assert.deepEqual(await tx.getBlocksByValue(where, { ...options, allowScan: true }), { rows: [], more: false, after: null });
    }, { readOnly: true });
  } finally { await pool.close(); await server.close(); }
});

test("GET BLOCKS keeps a refused scan visible and rejects a malformed page", async () => {
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case "HELLO 3": return helloWith("block_value_lookup");
      case "DESCRIBE t": return describeReply("u8");
      case "GET BLOCKS FROM t WHERE id = 1 COLUMNS id, h": return "-ERR INVALID_ARGUMENT reason=no_index columns=id WHERE needs a usable secondary index or ALLOW SCAN\r\n";
      case "GET BLOCKS FROM t WHERE id = 1 COLUMNS id, h ALLOW SCAN": return map({ rows: array(), more: "#t\r\n", after: NULL });
      default: throw new Error(line);
    }
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    await assert.rejects(client.getBlocksByValue({ text: "id = 1" }), { keys: { reason: "no_index", columns: "id" } });
    assert.equal(server.requests.filter(({ line }) => line.startsWith("GET BLOCKS")).length, 1);
    await assert.rejects(client.getBlocksByValue({ text: "id = 1" }, { allowScan: true }), ChunkProtocolError);
  } finally { await client.close(); await server.close(); }
});

test("rectangular GET BLOCKS WHERE sends block bounds and continues with a chunk cursor", async () => {
  const prefix = "GET BLOCKS -5 0 TO 0 0 FROM t COLUMNS h LIMIT 2";
  const desc = describeReply("u64");
  const layout = parseDescribe(parseReply(Buffer.from(desc))!.reply);
  const state = emptyChunk(layout.schema);
  state.present[0] = true;
  state.columns.h[0] = max;
  const form = encodeSectionedChunk(layout, state, [1], { version: 9n });
  const marker = "x".repeat(form.length);
  const terminal = array(integer(1), map({ chunks: array(array(integer(0), integer(0), bulk(marker))), more: "#f\r\n", after: NULL }));
  const at = terminal.indexOf(marker);
  const emptyPage = array(integer(1), map({ chunks: array(), more: "#t\r\n", after: array(integer(-1), integer(0)) }));
  const server = await startFakeServer(({ line, frames }) => {
    if (line === "HELLO 3 WITH block_value_lookup = TRUE") {
      return extendMap(helloWith("block_value_lookup", "area_paging"), { options: map({ block_value_lookup: "#t\r\n", future: array() }) });
    }
    if (line === "DESCRIBE t") return desc;
    assert.deepEqual(frames, [unsignedFrame(7)]);
    if (line === prefix + " WITH SCHEMA WHERE id = $1") return emptyPage;
    if (line === prefix + " AFTER -1 0 WITH SCHEMA WHERE id = $1 ALLOW SCAN") {
      return Buffer.concat([Buffer.from(terminal.slice(0, at)), form, Buffer.from(terminal.slice(at + marker.length))]);
    }
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port, table: "t", helloOptions: { block_value_lookup: true } });
  try {
    const options = { limit: 2, columns: ["h"] };
    const first = await client.getBlocksInRange([[-5, 0], [0, 0]], where, options);
    assert.deepEqual(first, { schemaVersion: 1n, chunks: [], more: true, after: { cx: -1n, cy: 0n } });
    const last = await client.getBlocksInRange([[-5, 0], [0, 0]], where, { ...options, after: first.after!, allowScan: true });
    assert.equal(last.more, false);
    assert.equal(last.after, null);
    assert.equal(last.schemaVersion, 1n);
    assert.equal(last.chunks.length, 1);
    const [{ cx, cy, chunk }] = last.chunks;
    assert.deepEqual([cx, cy, chunk.version, chunk.projected], [0n, 0n, 9n, true]);
    assert.equal(chunk.columns.h[0], max);
    assert.equal(client.serverInfo()?.options?.block_value_lookup, true);
  } finally { await client.close(); await server.close(); }
});

function describeColumns(names: readonly string[], version = 1, ids?: readonly number[]): string {
  const template = describeReply("u8").replace(bulk("version") + integer(1), bulk("version") + integer(version));
  const start = template.indexOf(bulk("columns"));
  const end = template.indexOf(bulk("chunk"), start);
  return template.slice(0, start) + bulk("columns") + array(...names.map((name, i) => map({
    id: integer(ids?.[i] ?? i + 1), name: bulk(name), type: bulk("u8"), null: "#f\r\n", required: "#f\r\n", default: NULL,
  }))) + template.slice(end);
}

test("GET BLOCKS refreshes a cached projection after a same-type schema change", async () => {
  let changed = false;
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case "HELLO 3": return helloWith("block_value_lookup");
      case "DESCRIBE t": return changed ? describeColumns(["k", "b", "c"], 3, [1, 3, 4]) : describeColumns(["k", "a", "b"]);
      case "ALTER TABLE t DROP COLUMN a": return "+OK\r\n";
      case "ALTER TABLE t ADD COLUMN c u8": changed = true; return "+OK\r\n";
      case "GET BLOCKS FROM t WHERE k = 1 COLUMNS k, a, b":
        return "-ERR INVALID_ARGUMENT reason=invalid_argument the table has no column a; use DESCRIBE <table> to check column names\r\n";
      case "GET BLOCKS FROM t WHERE k = 1 COLUMNS k, b, c":
      case "GET BLOCKS FROM t WHERE k = 1":
        return page(array(array(...[0, 0, 1, 20, 30].map(integer))), null);
      default: throw new Error(line);
    }
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  const ddl = new ChunkClient({ port: server.port });
  try {
    assert.deepEqual((await client.describe()).columns.map(({ name }) => name), ["k", "a", "b"]);
    await ddl.alterTable("t", { kind: "dropColumn", column: "a" });
    await ddl.alterTable("t", { kind: "addColumn", column: { name: "c", type: "u8" } });
    assert.deepEqual((await client.getBlocksByValue({ text: "k = 1" })).rows, [
      { x: 0n, y: 0n, values: { k: 1, b: 20, c: 30 } },
    ]);
    assert.deepEqual(server.requests.map(({ line }) => line).filter((line) => line.startsWith("DESCRIBE") || line.startsWith("GET")), [
      "DESCRIBE t", "GET BLOCKS FROM t WHERE k = 1 COLUMNS k, a, b",
      "DESCRIBE t", "GET BLOCKS FROM t WHERE k = 1 COLUMNS k, b, c",
    ]);
  } finally { await client.close(); await ddl.close(); await server.close(); }
});

test("GET BLOCKS accepts a page of 1024 rows with 1024 projected columns", async (t) => {
  const names = Array.from({ length: 1024 }, (_, i) => `c${i}`);
  const description = describeColumns(names);
  const values = integer(7).repeat(names.length);
  const rows = Array.from({ length: 1024 }, (_, i) => {
    const x = Math.floor(i / 16) * 4 + (i % 4);
    const y = Math.floor((i % 16) / 4);
    return `*${names.length + 2}\r\n${integer(x)}${integer(y)}${values}`;
  });
  const wire = Buffer.from(page(array(...rows), null));
  assert.ok(wire.length < 5 * 1024 * 1024);
  const statement = `GET BLOCKS FROM t WHERE c0 = 7 COLUMNS ${names.join(", ")} LIMIT 1024 ALLOW SCAN`;
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("block_value_lookup");
    if (line === "DESCRIBE t") return description;
    assert.equal(line, statement);
    socketFor(statement).emit("data", wire);
    return null;
  });
  const socketFor = observeRequestSockets(t, server.port);
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    const result = await client.getBlocksByValue({ text: "c0 = 7" }, { limit: 1024, allowScan: true });
    assert.equal(result.rows.length, 1024);
    assert.deepEqual(result.rows[0].values, Object.fromEntries(names.map((name) => [name, 7])));
    assert.equal(result.rows[1023].values.c1023, 7);
    assert.equal(result.after, null);
  } finally { await client.close(); await server.close(); }
});

test("lookup pages still enforce the byte bound and requested row count", () => {
  const row = array(integer(0), integer(0), integer(7));
  const wire = Buffer.from(page(array(row, row), null));
  const limits = { shape: "lookupPage", lookupRowWidth: 3, maxAreaChunks: 2, maxBytes: wire.length } as const;
  const reader = new ReplyReader();
  reader.push(wire);
  assert.throws(() => reader.next({ ...limits, maxBytes: wire.length - 1 }), /GET BLOCKS reply exceeds its negotiated limit/);
  assert.throws(() => reader.next({ ...limits, maxAreaChunks: 1 }), /GET BLOCKS reply exceeds its negotiated limit/);
  assert.equal(reader.next(limits)?.type, "map");
});

test("rectangular GET BLOCKS requires scan admission only above sixteen chunks", async () => {
  const complete = array(integer(1), map({ chunks: array(), more: "#f\r\n", after: NULL }));
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("block_value_lookup", "area_paging");
    if (line === "DESCRIBE t") return describeReply("u8");
    return complete;
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  const condition = { text: "id = 1" };
  try {
    await client.getBlocksInRange([[0, 0], [0, 0]], condition);
    await client.getBlocksInRange([[0, 0], [63, 0]], condition);
    await assert.rejects(client.getBlocksInRange([[0, 0], [64, 0]], condition), /over 16 chunks/);
    await client.getBlocksInRange([[0, 0], [64, 0]], condition, { allowScan: true });
    assert.deepEqual(server.requests.map(({ line }) => line).filter((line) => line.startsWith("GET")), [
      "GET BLOCKS 0 0 TO 0 0 FROM t COLUMNS id, h LIMIT 256 WITH SCHEMA WHERE id = 1",
      "GET BLOCKS 0 0 TO 63 0 FROM t COLUMNS id, h LIMIT 256 WITH SCHEMA WHERE id = 1",
      "GET BLOCKS 0 0 TO 64 0 FROM t COLUMNS id, h LIMIT 256 WITH SCHEMA WHERE id = 1 ALLOW SCAN",
    ]);
  } finally { await client.close(); await server.close(); }
});
