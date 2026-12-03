import test from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkPool, ChunkProtocolError, emptyChunk, parseReply } from "../src/index";
import { ReplyReader } from "../src/protocol";
import { parseDescribe } from "../src/schema";
import { encodeSectionedChunk } from "../src/sectioned-chunk";
import { describeReply, startFakeServer } from "./fake-server";
import { array, bulk, extendMap, helloWith, integer, map, NULL, observeRequestSockets, sparseU1Form, unsignedFrame } from "./wire-fixtures";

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
      assert.deepEqual(await tx.getBlocksByValue(where, { ...options, allowScan: false }), first);
      assert.deepEqual(await tx.getBlocksByValue(where, { ...options, allowScan: true }), { rows: [], more: false, after: null });
    }, { readOnly: true });
  } finally { await pool.close(); await server.close(); }
});

test("selectorless GET BLOCKS requires explicit ALLOW SCAN on each scan page", async () => {
  const statement = "GET BLOCKS FROM t WHERE id <> 1 COLUMNS id, h";
  const continuation = statement + " AFTER 'scan=='";
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case "HELLO 3": return helloWith("block_value_lookup");
      case "DESCRIBE t": return describeReply("u8");
      case statement + " ALLOW SCAN": return page(array(), "scan==");
      case continuation: return "-ERR INVALID_ARGUMENT reason=no_index columns=id WHERE needs a usable secondary index or ALLOW SCAN\r\n";
      case continuation + " ALLOW SCAN": return page(array(), null);
      default: throw new Error(line);
    }
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    const where = { text: "id <> 1" };
    const first = await client.getBlocksByValue(where, { allowScan: true });
    assert.deepEqual(first, { rows: [], more: true, after: "scan==" });
    await assert.rejects(client.getBlocksByValue(where, { after: first.after!, allowScan: false }), { keys: { reason: "no_index", columns: "id" } });
    assert.deepEqual(await client.getBlocksByValue(where, { after: first.after!, allowScan: true }), { rows: [], more: false, after: null });
    assert.deepEqual(server.requests.map(({ line }) => line).filter((line) => line.startsWith("GET BLOCKS")), [
      statement + " ALLOW SCAN", continuation, continuation + " ALLOW SCAN",
    ]);
  } finally { await client.close(); await server.close(); }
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
  const limits = { shape: "lookupPage", blockRowWidth: 3, maxAreaChunks: 2, maxBytes: wire.length } as const;
  const reader = new ReplyReader();
  reader.push(wire);
  assert.throws(() => reader.next({ ...limits, maxBytes: wire.length - 1 }), /GET BLOCKS reply exceeds its negotiated limit/);
  assert.throws(() => reader.next({ ...limits, maxAreaChunks: 1 }), /GET BLOCKS reply exceeds its negotiated limit/);
  assert.equal(reader.next(limits)?.type, "map");
});

test("default HELLO permits rectangular GET BLOCKS coordinate scans above sixteen chunks", async () => {
  const complete = array(integer(1), map({ chunks: array(), more: "#f\r\n", after: NULL }));
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("block_value_lookup", "area_paging");
    if (line === "DESCRIBE t") return describeReply("u8");
    if (!line.includes(" LIMIT ")) return array(integer(1), array());
    return complete;
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  const condition = { text: "id = 1" };
  try {
    await client.getBlocksInRange([[0, 0], [0, 0]], condition);
    await client.getBlocksInRange([[0, 0], [63, 0]], condition);
    await client.getBlocksInRange([[0, 0], [64, 0]], condition);
    assert.deepEqual(await client.getBlocksInRangeUnpaged([[0, 0], [64, 0]], condition), { entries: [], schemaVersion: 1n });
    await client.getBlocksInRange([[0, 0], [64, 0]], condition, { allowScan: true });
    await client.getBlocksInRangeUnpaged([[0, 0], [64, 0]], condition, { allowScan: true });
    await assert.rejects(client.getBlocksInRangeUnpaged([[0, 0], [64, 0]], undefined, { allowScan: true }), /ALLOW SCAN requires WHERE/);
    assert.deepEqual(server.requests.map(({ line }) => line).filter((line) => line.startsWith("GET")), [
      "GET BLOCKS 0 0 TO 0 0 FROM t COLUMNS id, h LIMIT 256 WITH SCHEMA WHERE id = 1",
      "GET BLOCKS 0 0 TO 63 0 FROM t COLUMNS id, h LIMIT 256 WITH SCHEMA WHERE id = 1",
      "GET BLOCKS 0 0 TO 64 0 FROM t COLUMNS id, h LIMIT 256 WITH SCHEMA WHERE id = 1",
      "GET BLOCKS 0 0 TO 64 0 FROM t COLUMNS id, h WITH SCHEMA WHERE id = 1",
      "GET BLOCKS 0 0 TO 64 0 FROM t COLUMNS id, h LIMIT 256 WITH SCHEMA WHERE id = 1 ALLOW SCAN",
      "GET BLOCKS 0 0 TO 64 0 FROM t COLUMNS id, h WITH SCHEMA WHERE id = 1 ALLOW SCAN",
    ]);
  } finally { await client.close(); await server.close(); }
});

test("applied framed HELLO requires ALLOW SCAN above sixteen chunks even with LIMIT 1", async () => {
  const hello = "HELLO 3 WITH block_value_lookup = $1";
  const small = "GET BLOCKS 0 0 TO 63 0 FROM t COLUMNS h LIMIT 1 WITH SCHEMA WHERE id = 1";
  const large = "GET BLOCKS 0 0 TO 64 0 FROM t COLUMNS h LIMIT 1 WITH SCHEMA WHERE id = 1";
  const form = sparseU1Form(16, 9n);
  const marker = "x".repeat(form.length);
  const wire = array(integer(1), map({
    chunks: array(array(integer(0), integer(0), bulk(marker))), more: "#t\r\n", after: array(integer(0), integer(0)),
  }));
  const at = wire.indexOf(marker);
  const scanned = Buffer.concat([Buffer.from(wire.slice(0, at)), form, Buffer.from(wire.slice(at + marker.length))]);
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case hello: return extendMap(helloWith("block_value_lookup", "area_paging"), { options: map({ block_value_lookup: "#t\r\n" }) });
      case "DESCRIBE t": return describeReply("u1");
      case small:
      case large + " ALLOW SCAN": return scanned;
      case large: return "-ERR INVALID_ARGUMENT reason=no_index columns=id WHERE needs a usable secondary index or ALLOW SCAN\r\n";
      default: return "-ERR INVALID_ARGUMENT reason=unexpected_statement unexpected statement\r\n";
    }
  });
  const enabled = Buffer.from([1]);
  const client = new ChunkClient({ port: server.port, table: "t", helloOptionParameters: { block_value_lookup: enabled } });
  const condition = { text: "id = 1" };
  const options = { columns: ["h"], limit: 1 };
  const range = [[0, 0], [64, 0]] as const;
  try {
    assert.equal((await client.getBlocksInRange([[0, 0], [63, 0]], condition, options)).chunks.length, 1);
    assert.equal(client.serverInfo()?.options?.block_value_lookup, true);
    await assert.rejects(client.getBlocksInRange(range, condition, options), {
      serverCode: "INVALID_ARGUMENT", keys: { reason: "no_index", columns: "id" },
    });
    const page = await client.getBlocksInRange(range, condition, { ...options, allowScan: true });
    assert.equal(page.schemaVersion, 1n);
    assert.equal(page.more, true);
    assert.deepEqual(page.after, { cx: 0n, cy: 0n });
    assert.equal(page.chunks.length, 1);
    const [{ cx, cy, chunk }] = page.chunks;
    assert.deepEqual([cx, cy, chunk.version, chunk.present[0], chunk.columns.h[0]], [0n, 0n, 9n, true, 1]);
    assert.deepEqual(server.requests[0], { line: hello, frames: [enabled] });
    assert.deepEqual(server.requests.map(({ line }) => line).filter((line) => line.startsWith("GET BLOCKS")), [
      small, large, large + " ALLOW SCAN",
    ]);
  } finally { await client.close(); await server.close(); }
});

test("point reads encode independent metadata clauses and preserve 3D point-list ordering", async () => {
  const batch = "GET BLOCKS (-9223372036854775808 0 2), (1 0 2), (-9223372036854775808 0 2) FROM t COLUMNS h";
  const versioned = array(integer(max), array(integer(7n)));
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case "HELLO 3": return helloWith("future");
      case "DESCRIBE t": return describe3D;
      case "GET BLOCK 1 0 2 FROM t COLUMNS h WITH VERSION": return array(integer(max), NULL);
      case "GET BLOCK 1 0 2 FROM t COLUMNS h WITH SCHEMA": return array(integer(1), NULL);
      case batch: return array(array(integer(7)), NULL, array(integer(7)));
      case batch + " WITH VERSION WITH SCHEMA": return array(integer(1), array(versioned, array(NULL, NULL), versioned));
      case batch + " WITH SCHEMA": return array(integer(1), array(NULL));
      default: throw new Error(line);
    }
  });
  const pool = new ChunkPool({ port: server.port, table: "t", maxConnections: 1 });
  const points = [[min, 0, 2], [1, 0, 2], [min, 0, 2]] as const;
  const columns = ["h"];
  try {
    assert.deepEqual(await pool.getBlockAt([1, 0, 2], { columns, withVersion: true }), { version: max, row: null });
    assert.deepEqual(await pool.getBlockAt([1, 0, 2], { columns, withSchema: true }), { schemaVersion: 1n, row: null });
    assert.deepEqual(await pool.getBlocksAt(points, { columns }), { entries: [{ row: { h: 7n } }, { row: null }, { row: { h: 7n } }] });
    assert.deepEqual(await pool.getBlocksAt(points, { columns, withVersion: true, withSchema: true }), {
      schemaVersion: 1n, entries: [{ version: max, row: { h: 7n } }, { version: null, row: null }, { version: max, row: { h: 7n } }],
    });
    await assert.rejects(pool.getBlocksAt(points, { columns, withSchema: true }), /one entry per point/);
    await assert.rejects(pool.getBlocksAt([[1, 2], [1, 2, 3]], { columns }), /same number of axes/);
  } finally { await pool.close(); await server.close(); }
});

test("BLOCKS selectors work in unfiltered ranges, filtered scans and aggregates", async () => {
  const area = [[-5, 0, 0], [0, 0, 0]] as const;
  const filter = "BLOCKS -5 0 0 TO 0 0 0";
  const description = extendMap(describe3D, { revision: integer(9), chunk_columns: array(map({
    id: integer(1), name: bulk("score"), type: bulk("u64"), null: "#f\r\n", required: "#f\r\n", default: NULL,
  })) });
  const layout = parseDescribe(parseReply(Buffer.from(description))!.reply);
  const partial = { ...emptyChunk(layout.schema), metadata: { score: max } };
  partial.present[0] = true;
  partial.columns.h[0] = 42n;
  const form = encodeSectionedChunk(layout, partial, [1], { version: 9n });
  const marker = "X".repeat(form.length);
  const scanData = map({
    chunks: array(array(integer(0), integer(0), integer(0), integer(9), bulk(marker))), more: "#f\r\n", after: NULL,
    epoch: bulk("0123456789abcdef0123456789abcdef"), position: integer(9), retained_deletion_floor: integer(0),
  });
  const at = scanData.indexOf(marker);
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case "HELLO 3": return helloWith("area_paging");
      case "DESCRIBE t": return description;
      case "BEGIN READ ONLY": return "+OK\r\n";
      case "COMMIT": return NULL;
      case "GET " + filter + " FROM t COLUMNS h WITH SCHEMA": return array(integer(1), array());
      case "GET " + filter + " FROM t COLUMNS h LIMIT 2 WITH SCHEMA":
        return array(integer(1), map({ chunks: array(), more: "#t\r\n", after: array(integer(-1), integer(0), integer(0)) }));
      case "GET " + filter + " FROM t COLUMNS h LIMIT 2 AFTER -1 0 0 WITH SCHEMA":
        return array(integer(1), map({ chunks: array(), more: "#f\r\n", after: NULL }));
      case "AGGREGATE " + filter + " FROM t COUNT(*) BY CHUNK":
        return array(array(integer(-1), integer(0), integer(0), integer(1)));
      case "SCAN CHUNKS FROM t " + filter + " SINCE 8 LIMIT 2 WITH DATA COLUMNS h":
        return Buffer.concat([Buffer.from(scanData.slice(0, at)), form, Buffer.from(scanData.slice(at + marker.length))]);
      case "SCAN CHUNKS FROM t " + filter + " LIMIT 1":
        return map({ chunks: array(), more: "#t\r\n", after: array(integer(-1), integer(0), integer(0)),
          epoch: bulk("0123456789abcdef0123456789abcdef"), position: integer(9), retained_deletion_floor: integer(0) });
      case "SCAN CHUNKS FROM t " + filter + " AFTER -1 0 0 LIMIT 1":
        return map({ chunks: array(array(integer(0), integer(0), integer(0), integer(9))), more: "#f\r\n", after: NULL,
          epoch: bulk("0123456789abcdef0123456789abcdef"), position: integer(9), retained_deletion_floor: integer(0) });
      default: throw new Error(line);
    }
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    assert.deepEqual(await client.getBlocksInRangeUnpaged(area, undefined, { columns: ["h"] }), { entries: [], schemaVersion: 1n });
    const firstRange = await client.getBlocksInRange(area, undefined, { columns: ["h"], limit: 2 });
    assert.deepEqual(firstRange, { chunks: [], more: true, after: { cx: -1n, cy: 0n, cz: 0n }, schemaVersion: 1n });
    assert.deepEqual(await client.getBlocksInRange(area, undefined, { columns: ["h"], limit: 2, after: firstRange.after! }),
      { chunks: [], more: false, after: null, schemaVersion: 1n });
    const requests = server.requests.length;
    for (const options of [{ columns: ["h"], limit: 1 }, { columns: ["h"], after: { cx: -1n, cy: 0n, cz: 0n } }]) {
      await assert.rejects(client.getBlocksInRangeUnpaged(area, undefined, options), /does not take limit or after/);
    }
    assert.equal(server.requests.length, requests);
    assert.deepEqual(await client.aggregateByChunk({ blocks: area }, [{ fn: "count" }]), [{ cx: -1n, cy: 0n, cz: 0n, values: [1n] }]);
    const scan = await client.scanChunks3D({ blocks: area, since: 8n, limit: 2, withData: true, columns: ["h"] });
    const [entry] = scan.chunks;
    assert.deepEqual([entry.version, entry.deleted, entry.chunk?.depth], [9n, false, 4]);
    assert.deepEqual(entry.chunk?.metadata, { score: max });
    assert.equal(entry.chunk?.present.filter(Boolean).length, 1);
    assert.equal(entry.chunk?.columns.h[0], 42n);
    await client.transaction(async (tx) => {
      assert.equal((await tx.describe()).revision, 9n);
      const first = await tx.scanChunks3D({ blocks: area, limit: 1 });
      assert.deepEqual([first.chunks, first.more, first.after], [[], true, { cx: -1n, cy: 0n, cz: 0n }]);
      const last = await tx.scanChunks3D({ blocks: area, after: first.after, limit: 1 });
      assert.deepEqual([last.chunks, last.more, last.after], [[{ cx: 0n, cy: 0n, cz: 0n, version: 9n }], false, undefined]);
    }, { readOnly: true });
  } finally { await client.close(); await server.close(); }
});

test("scan pages preflight all forms and charge only materialized chunks", async () => {
  const description = describeReply("u1")
    .replace(bulk("chunk") + array(integer(4), integer(4)), bulk("chunk") + array(integer(1024), integer(1024)));
  const makePage = (since: boolean) => {
    const marker = bulk("CKCF");
    const rows = Array.from({ length: 5 }, (_, i) =>
      array(integer(i), integer(0), integer(i + 2), since && i !== 0 ? NULL : marker));
    const wire = map({ chunks: array(...rows), more: "#f\r\n", after: NULL, epoch: bulk("0123456789abcdef0123456789abcdef"),
      position: integer(6), retained_deletion_floor: integer(0) });
    const parts = wire.split(marker);
    return Buffer.concat(parts.flatMap((part, i) => {
      if (i === parts.length - 1) return [Buffer.from(part)];
      const form = sparseU1Form(1024 * 1024, BigInt(i + 2));
      return [Buffer.from(part + `$${form.length}\r\n`), form, Buffer.from("\r\n")];
    }));
  };
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("scan_area");
    if (line === "DESCRIBE t") return description;
    if (line === "PING") return "+PONG\r\n";
    const select = "SCAN CHUNKS FROM t BLOCKS 0 0 TO 4096 0";
    if (line === select + " LIMIT 5 WITH DATA COLUMNS h") return makePage(false);
    assert.equal(line, select + " SINCE 1 LIMIT 5 WITH DATA COLUMNS h");
    return makePage(true);
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  const options = { blocks: [[0, 0], [4096, 0]], withData: true, columns: ["h"], limit: 5 } as const;
  try {
    await assert.rejects(client.scanChunksWithOptions(options), /decoded scan page exceeds 4194304 column values/);
    const result = await client.scanChunksWithOptions({ ...options, since: 1n });
    assert.deepEqual(result.chunks.map(({ deleted }) => deleted), [false, true, true, true, true]);
    assert.equal(result.chunks[0].chunk?.columns.h[0], 1);
    assert.equal(await client.ping(), "PONG");
    assert.equal(server.connections, 1);
  } finally { await client.close(); await server.close(); }
});

test("exact 2D block scans round-trip an int64 cursor above Number.MAX_SAFE_INTEGER", async () => {
  const x = 9007199254740992n;
  const selector = `SCAN CHUNKS FROM t BLOCKS ${x} 0 TO ${x + 1n} 0`;
  const reply = (at: bigint, more: boolean) => map({
    chunks: array(array(integer(at), integer(0), integer(9))), more: more ? "#t\r\n" : "#f\r\n",
    after: more ? array(integer(at), integer(0)) : NULL, epoch: bulk("0123456789abcdef0123456789abcdef"),
    position: integer(9), retained_deletion_floor: integer(0),
  });
  const description = describeReply("u8")
    .replace(bulk("chunk") + array(integer(4), integer(4)), bulk("chunk") + array(integer(1), integer(1)));
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("scan_area");
    if (line === "DESCRIBE t") return description;
    if (line === "BEGIN READ ONLY") return "+OK\r\n";
    if (line === "COMMIT") return NULL;
    if (line === selector + " LIMIT 1") return reply(x, true);
    assert.equal(line, selector + ` AFTER ${x} 0 LIMIT 1`);
    return reply(x + 1n, false);
  });
  const pool = new ChunkPool({ port: server.port, table: "t", maxConnections: 1 });
  const options = { blocks: [[x, 0], [x + 1n, 0]], limit: 1 } as const;
  try {
    const first = await pool.scanChunks2D(options);
    assert.deepEqual(first.chunks, [{ cx: x, cy: 0n, version: 9n }]);
    assert.deepEqual(first.after, { cx: x, cy: 0n });
    const last = await pool.scanChunks2D({ ...options, after: first.after });
    assert.deepEqual(last.chunks, [{ cx: x + 1n, cy: 0n, version: 9n }]);
    assert.equal(last.after, undefined);
    await pool.transaction(async (tx) => {
      assert.deepEqual((await tx.scanChunks2D(options)).after, { cx: x, cy: 0n });
    }, { readOnly: true });
  } finally { await pool.close(); await server.close(); }
});
