import test from "node:test";
import assert from "node:assert/strict";
import { connect, ChunkClient } from "../src/client";
import { connectPool } from "../src/pool";
import { captureAreaPage, decodeAreaPage, rawAreaReplyOptions, validAreaProgress } from "../src/area-page";
import { ChunkTimeoutError } from "../src/errors";
import { parseReply } from "../src/protocol";
import { parseDescribe } from "../src/schema";
import { encodeSectionedChunk } from "../src/sectioned-chunk";
import { serializeSectionedForm } from "../src/chunk-sections";
import { describeReply, FAKE_HELLO, startFakeServer } from "./fake-server";
import { emptyChunk } from "../src/chunk-form";
import { extendMap, helloWith, sparseU1Form } from "./wire-fixtures";

const bulk = (value: string | Buffer): Buffer => { const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value); return Buffer.concat([Buffer.from(`$${bytes.length}\r\n`), bytes, Buffer.from("\r\n")]); };
const integer = (value: bigint | number) => Buffer.from(`:${value}\r\n`);
const array = (...items: Buffer[]) => Buffer.concat([Buffer.from(`*${items.length}\r\n`), ...items]);
const map = (items: Record<string, Buffer>) => Buffer.concat([Buffer.from(`%${Object.keys(items).length}\r\n`), ...Object.entries(items).flatMap(([key, value]) => [bulk(key), value])]);
const nil = Buffer.from("_\r\n"), bool = (value: boolean) => Buffer.from(value ? "#t\r\n" : "#f\r\n");
const hello = (maxBytes = 67108864) => FAKE_HELLO.replace("%8\r\n", "%9\r\n").replace(":67108864\r\n", `:${maxBytes}\r\n`) + "$8\r\nfeatures\r\n*1\r\n$11\r\narea_paging\r\n";

function description(dims = 2, columns = 1, blocks = 1): Buffer {
  const column = (id: number) => map({ id: integer(id), name: bulk(columns === 1 ? "n" : `v${id}`), type: bulk(columns === 1 ? "u8" : "text(1)"), null: bool(columns !== 1), required: bool(false), default: nil });
  return map({ table: bulk("t"), version: integer(1), dims: integer(dims), columns: array(...Array.from({ length: columns }, (_, i) => column(i + 1))),
    chunk: array(integer(blocks), integer(1), ...(dims === 3 ? [integer(1)] : [])), large: array(integer(8), integer(8), ...(dims === 3 ? [integer(8)] : [])),
    options: map({ durability_mode: bulk("relaxed"), checkpoint_updates: integer(256), checkpoint_wal_bytes: integer(1048576), wal_group_commit_updates: integer(8), checkpoint_compression: bulk("none"), var_max_chunk_bytes: integer(1048576), feed_buffer_bytes: integer(67108864), slot_max_bytes: integer(1073741824) }) });
}

const page = (rows: Buffer[], more: boolean, after: bigint[] | null) => map({ chunks: array(...rows), more: bool(more), after: after === null ? nil : array(...after.map(integer)) });
const parsed = (wire: Buffer) => parseReply(wire)!.reply;

test("area progress agrees with a plain list of cells for cursors inside and outside the area", () => {
  const less = (a: bigint[], b: bigint[]) => { const i = a.findIndex((v, at) => v !== b[at]); return i >= 0 && a[i] < b[i]; };
  for (const request of [
    captureAreaPage({ cx0: -1, cy0: -1, cx1: 1, cy1: 1 }, {}, 2), captureAreaPage({ cx0: -1, cy0: -1, cz0: -1, cx1: 0, cy1: 1, cz1: 0 }, {}, 3),
    captureAreaPage({ cx: 0, cy: 0, radius: 2 }, {}, 2), captureAreaPage({ cx: 0, cy: 0, cz: 0, radius: 1 }, {}, 3),
    captureAreaPage({ cx: 0, cy: 0, radius: 2, within: { cx0: 0, cy0: -1, cx1: 9, cy1: 1 } }, {}, 2),
    captureAreaPage({ cx: 0, cy: 0, radius: 2, within: { cx0: 1, cy0: 1, cx1: 2, cy1: 2 } }, {}, 2),
    captureAreaPage({ cx: 0, cy: 0, radius: 1, within: { cx0: 1, cy0: 1, cx1: 2, cy1: 2 } }, {}, 2),
    captureAreaPage({ cx: 0, cy: 0, cz: 0, radius: 2, within: { cx0: -2, cy0: 0, cz0: 1, cx1: 0, cy1: 2, cz1: 2 } }, {}, 3),
    captureAreaPage({ cx: 0, cy: 0, cz: 0, radius: 2, within: { cx0: 1, cy0: 1, cz0: 1, cx1: 2, cy1: 2, cz1: 2 } }, {}, 3),
  ]) {
    const all: bigint[][] = [], { dims, radius, clause } = request;
    for (let x = -3n; x <= 3n; x += 1n) for (let y = -3n; y <= 3n; y += 1n) for (let z = -3n; z <= 3n; z += 1n) {
      if (dims === 3 || z === 0n) all.push([x, y, z].slice(0, dims));
    }
    const points = all.filter((point) => point.every((v, i) => v >= request.first[i] && v <= request.last[i]) &&
      (radius === undefined || point.reduce((sum, v) => sum + v * v, 0n) <= radius * radius));
    for (const after of [undefined, ...all]) {
      request.after = after;
      const start = after === undefined ? 0 : points.filter((point) => !less(after, point)).length;
      for (let limit = 1; limit <= points.length + 1; limit += 1) {
        assert.equal(validAreaProgress(request, null, limit), points.length - start <= limit, `${clause} after ${after} limit ${limit}`);
        points.forEach((cursor, end) => assert.equal(validAreaProgress(request, cursor, limit),
          end >= start && end - start < limit && end !== points.length - 1, `${clause} after ${after} cursor ${cursor} limit ${limit}`));
      }
      assert.equal(validAreaProgress(request, [3n, 3n, 3n].slice(0, dims), 1000), false);
    }
  }
});

test("ball progress skips whole rows and stops at the deadline", () => {
  for (const [request, rows, cells] of [
    [captureAreaPage({ cx: 0, cy: 0, radius: 2 }, {}, 2), 5, 13], [captureAreaPage({ cx: 0, cy: 0, cz: 0, radius: 2 }, {}, 3), 13, 33],
  ] as const) {
    let calls = 0;
    assert.equal(validAreaProgress(request, null, cells, () => { calls += 1; }), true);
    assert.equal(calls, rows + 2);
    calls = 0;
    const expired = new ChunkTimeoutError("expired", { phase: "timeout", command: "GET AREA" });
    assert.throws(() => validAreaProgress(request, null, cells, () => { calls += 1; if (calls === 3) throw expired; }), (error) => error === expired);
    assert.equal(calls, 3);
  }
});

test("within clips a ball exactly at the ends of the coordinates", () => {
  const low = -(1n << 63n), high = (1n << 63n) - 1n;
  for (const [request, cells] of [
    [captureAreaPage({ cx: 0, cy: 0, cz: 0, radius: high, within: { cx0: high, cy0: -1, cz0: -1, cx1: high, cy1: 1, cz1: 1 } }, {}, 3), 1],
    [captureAreaPage({ cx: low, cy: low, radius: high, within: { cx0: -1, cy0: low, cx1: high, cy1: low } }, {}, 2), 1],
    [captureAreaPage({ cx: low, cy: low, radius: high, within: { cx0: 0, cy0: low, cx1: high, cy1: high } }, {}, 2), 0],
    [captureAreaPage({ cx: high, cy: high, radius: 1, within: { cx0: low, cy0: low, cx1: high, cy1: high } }, {}, 2), 3],
  ] as const) {
    assert.equal(validAreaProgress(request, null, cells), true, request.clause);
    if (cells > 0) assert.equal(validAreaProgress(request, null, cells - 1), false, request.clause);
  }
});

test("pages after a cursor outside the area start at the next chunk of the area", () => {
  const row = (x: number, y: number) => array(integer(x), integer(y), bulk(Buffer.alloc(0)));
  const box = { cx0: 0, cy0: 0, cx1: 2, cy1: 1 }, clipped = { cx: 0, cy: 0, radius: 1, within: { cx0: 0, cy0: 0, cx1: 9, cy1: 9 } };
  for (const [area, after, wire, valid] of [
    [box, { cx: 0, cy: 9 }, page([row(1, 0), row(1, 1)], true, [1n, 1n]), true],
    [box, { cx: 0, cy: 9 }, page([row(0, 1)], true, [1n, 1n]), false],
    [box, { cx: 0, cy: 9 }, page([], true, [2n, 0n]), false],
    [box, { cx: 0, cy: 9 }, page([], false, null), false],
    [box, { cx: 2, cy: 7 }, page([], false, null), true],
    [clipped, { cx: -1, cy: 0 }, page([row(0, 0), row(0, 1)], true, [0n, 1n]), true],
    [clipped, { cx: -1, cy: 0 }, page([row(0, -1), row(0, 0)], true, [0n, 0n]), false],
  ] as const) {
    const request = captureAreaPage(area, { limit: 2, after }, 2);
    if (valid) decodeAreaPage(parsed(wire), request, 4);
    else assert.throws(() => decodeAreaPage(parsed(wire), request, 4), /GET AREA page/);
  }
});

test("rectangle progress uses bounded ranks for int64-wide and enormous selectors", () => {
  const min = -(1n << 63n), max = (1n << 63n) - 1n;
  const request = captureAreaPage({ cx0: min, cy0: min, cz0: min, cx1: max, cy1: max, cz1: max }, {}, 3);
  const check = (cursor: bigint[] | null, limit: number, want: boolean) => {
    let calls = 0;
    assert.equal(validAreaProgress(request, cursor, limit, () => { calls += 1; assert.ok(calls <= 2, "rectangle validation enumerated cells"); }), want);
    assert.equal(calls, 2);
  };
  check(null, Number.MAX_SAFE_INTEGER, false);
  request.after = [max, max, max - 1n]; check(null, 1, true);
  request.after = [max, max, max - 2n]; check([max, max, max - 1n], 1, true);
  const huge = captureAreaPage({ cx0: 0, cy0: 0, cx1: (1n << 40n) - 1n, cy1: 0 }, {}, 2);
  let calls = 0;
  assert.equal(validAreaProgress(huge, null, 2 ** 40, () => { calls += 1; assert.ok(calls <= 2); }), true);
  assert.equal(calls, 2);
});

test("ball progress observes expiry between complete rows", () => {
  const request = captureAreaPage({ cx: 0, cy: 0, cz: 0, radius: 2 }, {}, 3);
  const expired = new ChunkTimeoutError("expired", { phase: "timeout", command: "GET AREA" });
  let calls = 0;
  assert.throws(() => validAreaProgress(request, null, 33, () => { calls += 1; if (calls === 3) throw expired; }), (error) => error === expired);
  assert.equal(calls, 3);
});

for (const mode of ["client", "pool", "transaction"] as const) for (const expiry of ["reply", "decode"] as const) test(`original area deadline expires during ${expiry} and closes ${mode} ownership`, async (t) => {
  let clock = 0, decoding = false, checks = 0;
  t.mock.method(performance, "now", () => {
    if (expiry === "decode" && decoding && ++checks >= 8) return clock + 20000;
    return clock;
  });
  let peerClosed!: () => void;
  const closed = new Promise<void>((resolve) => { peerClosed = resolve; });
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return hello();
    if (line.startsWith("DESCRIBE")) return description();
    if (line.startsWith("GET AREA")) {
      socket.once("close", peerClosed);
      if (expiry === "reply") clock += 20000;
      decoding = true; checks = 0;
      return array(integer(1), page([], false, null));
    }
    if (line === "PING") return "+PONG\r\n";
    return "+OK\r\n";
  });
  const options = { port: server.port, table: "t", commandTimeoutMs: 10000 };
  const owner = mode === "pool" ? await connectPool({ ...options, maxConnections: 1 }) : await connect(options);
  try {
    const read = (client: Pick<ChunkClient, "getAreaPage">) => client.getAreaPage({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 });
    if (mode === "transaction") {
      await assert.rejects(owner.transaction(async (tx) => { await assert.rejects(read(tx), ChunkTimeoutError); }), ChunkTimeoutError);
      assert.equal(server.requests.some(({ line }) => line === "COMMIT"), false);
    } else await assert.rejects(read(owner), ChunkTimeoutError);
    const prior = server.connections;
    await owner.ping();
    assert.equal(server.connections, prior + 1);
    await closed;
  } finally { await owner.close(); await server.close(); }
});

test("area page validation retains exact axes, empty-cell progress and terminal cursors", () => {
  const min = -(1n << 63n);
  const request = captureAreaPage({ cx0: min, cy0: 0, cx1: min + 2n, cy1: 0 }, { limit: 2 }, 2);
  const progress = decodeAreaPage(parsed(page([], true, [min + 1n, 0n])), request, 2);
  assert.deepEqual(progress.after, [min + 1n, 0n]);
  const resumed = captureAreaPage({ cx0: min, cy0: 0, cx1: min + 2n, cy1: 0 }, { limit: 2, after: { cx: min + 1n, cy: 0 } }, 2);
  assert.equal(decodeAreaPage(parsed(page([], false, null)), resumed, 2).after, null);
  const complete = captureAreaPage({ cx0: min, cy0: 0, cx1: min + 2n, cy1: 0 }, { after: { cx: min + 2n, cy: 0 } }, 2);
  assert.equal(decodeAreaPage(parsed(page([], false, null)), complete, 2).after, null);
  for (const wire of [page([], true, null), page([], false, [min + 1n, 0n]), page([], true, [min + 2n, 0n]), page([], true, [min, 0n, 0n]), page([], false, null),
    page([array(integer(min + 2n), integer(0), bulk(Buffer.alloc(0)))], true, [min + 1n, 0n])]) {
    assert.throws(() => decodeAreaPage(parsed(wire), request, 2), /GET AREA page/);
  }
  const three = captureAreaPage({ cx: 0, cy: 0, cz: 0, radius: 1 }, { limit: 1 }, 3);
  assert.throws(() => decodeAreaPage(parsed(page([], true, [1n, 0n, 1n])), three, 2), /selector/);
  const wide = captureAreaPage({ cx: min, cy: 0, cz: 0, radius: (1n << 63n) - 1n }, { limit: 1 }, 3);
  assert.deepEqual(decodeAreaPage(parsed(page([], true, [min, -((1n << 63n) - 1n), 0n])), wide, 2).after, [min, -((1n << 63n) - 1n), 0n]);
});

test("completed box and Euclidean pages allow populated or empty final rows only with a null cursor", () => {
  for (const dims of [2, 3] as const) for (const around of [false, true]) {
    const area = dims === 2 ? around ? { cx: 0, cy: 0, radius: 1 } : { cx0: 0, cy0: 0, cx1: 1, cy1: 0 }
      : around ? { cx: 0, cy: 0, cz: 0, radius: 1 } : { cx0: 0, cy0: 0, cz0: 0, cx1: 1, cy1: 0, cz1: 0 };
    const limit = around ? dims === 2 ? 5 : 7 : 2;
    const request = captureAreaPage(area, { limit }, dims);
    const point = Array.from({ length: dims }, () => 0n), row = array(...point.map(integer), bulk(Buffer.alloc(0)));
    assert.equal(decodeAreaPage(parsed(page([row], false, null)), request, limit).rows.length, 1);
    assert.equal(decodeAreaPage(parsed(page([], false, null)), request, limit).after, null);
    const last = around ? [1n, 0n, ...(dims === 3 ? [0n] : [])] : [1n, 0n, ...(dims === 3 ? [0n] : [])];
    assert.throws(() => decodeAreaPage(parsed(page([row], false, last)), request, limit), /continuation cursor/);
    assert.throws(() => decodeAreaPage(parsed(page([row], true, last)), request, limit), /remaining cells/);
  }
});

for (const dims of [2, 3] as const) test(`area pages ${dims}D forward exact commands through client, transaction and pool`, async () => {
  const describe = description(dims), layout = parseDescribe(parsed(describe));
  const form = encodeSectionedChunk(layout, { present: [true], columns: { n: [9] } }, undefined, { version: 7n, commitTimeMs: 11n });
  const coord = (x: number) => [BigInt(x), 0n, ...(dims === 3 ? [0n] : [])];
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return hello();
    if (line.startsWith("DESCRIBE")) return describe;
    if (line.startsWith("GET AREA")) {
      const after = line.includes(" AFTER ");
      return array(integer(1), page([array(...coord(after ? 3 : 0).map(integer), bulk(form))], !after, after ? null : coord(1)));
    }
    if (line === "COMMIT") return nil;
    return "+OK\r\n";
  });
  const client = await connect({ port: server.port, table: "t" });
  const pool = await connectPool({ port: server.port, table: "t", maxConnections: 1 });
  try {
    if (dims === 2) {
      const area = { cx0: 0n, cy0: 0n, cx1: 3n, cy1: 0n }, after = { cx: 1n, cy: 0n };
      const first = await client.getAreaPage(area, { limit: 2 });
      assert.equal(first.chunks[0].chunk.columns.n[0], 9); assert.deepEqual(first.after, after); assert.equal(first.schemaVersion, 1n);
      const pending = client.getAreaRawPage(area, { after, limit: 2 });
      after.cx = 99n; area.cx1 = 99n;
      const last = await pending;
      assert.equal(server.requests.at(-1)!.line, "GET AREA 0 0 TO 3 0 FROM t COLUMNS n LIMIT 2 AFTER 1 0 WITH SCHEMA");
      assert.deepEqual(last.chunks[0].chunk, form); assert.equal(last.more, false);
      await client.transaction(async (tx) => { assert.equal((await tx.getAreaPage({ cx0: 0, cy0: 0, cx1: 3, cy1: 0 }, { limit: 2 })).more, true); });
      assert.equal((await pool.getAreaRawPage({ cx0: 0, cy0: 0, cx1: 3, cy1: 0 }, { limit: 2 })).chunks.length, 1);
    } else {
      const area = { cx0: 0n, cy0: 0n, cz0: 0n, cx1: 3n, cy1: 0n, cz1: 0n }, after = { cx: 1n, cy: 0n, cz: 0n };
      const first = await client.getAreaPage3D(area, { limit: 2 });
      assert.equal(first.chunks[0].cz, 0n); assert.deepEqual(first.after, after);
      const pending = client.getAreaRawPage3D(area, { after, limit: 2 });
      after.cz = 99n; area.cz1 = 99n;
      const last = await pending;
      assert.equal(server.requests.at(-1)!.line, "GET AREA 0 0 0 TO 3 0 0 FROM t COLUMNS n LIMIT 2 AFTER 1 0 0 WITH SCHEMA");
      assert.deepEqual(last.chunks[0].chunk, form);
      await client.transaction(async (tx) => { assert.equal((await tx.getAreaPage3D({ cx0: 0, cy0: 0, cz0: 0, cx1: 3, cy1: 0, cz1: 0 }, { limit: 2 })).more, true); });
      assert.equal((await pool.getAreaRawPage3D({ cx0: 0, cy0: 0, cz0: 0, cx1: 3, cy1: 0, cz1: 0 }, { limit: 2 })).chunks.length, 1);
    }
    const count = server.requests.length;
    await assert.rejects(client.getAreaPage({ cx0: 0, cy0: 0, cx1: 1, cy1: 0 }, { limit: 0 }), /positive/);
    await assert.rejects(client.getAreaPage({ cx0: 1, cy0: 0, cx1: 0, cy1: 0 }), /ordered/);
    assert.equal(server.requests.length, count);
  } finally { await pool.close(); await client.close(); await server.close(); }
});

test("unsupported area paging fails before DESCRIBE or data requests", async () => {
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : "+PONG\r\n");
  const client = await connect({ port: server.port });
  try {
    await assert.rejects(client.getAreaPage({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 }), /area_paging/);
    assert.deepEqual(server.requests.map(({ line }) => line), ["HELLO 3"]);
  } finally { await client.close(); await server.close(); }
});

test("page limit advertisements are checked before DESCRIBE or data requests", async () => {
  for (const wire of [hello(0), hello().replace(":256\r\n", ":0\r\n"), hello() + ""]) {
    const inconsistent = wire === hello() ? wire.replace("%9\r\n", "%10\r\n") + bulk("limits").toString() + map({ max_area_chunks: integer(1) }).toString() : wire;
    const server = await startFakeServer(({ line }) => line === "HELLO 3" ? inconsistent : "+PONG\r\n");
    const client = await connect({ port: server.port });
    try {
      await assert.rejects(client.getAreaPage({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 }), /positive|inconsistent/);
      assert.deepEqual(server.requests.map(({ line }) => line), ["HELLO 3"]);
      await client.ping();
      assert.equal(server.connections, 1);
    } finally { await client.close(); await server.close(); }
  }
});

test("raw area reply shapes preserve clause-named identifiers", () => {
  for (const [statement, shape] of [
    ["GET AREA 0 0 TO 0 0 FROM after COLUMNS limit", "rows"],
    ["GET AREA 0 0 TO 0 0 FROM t COLUMNS n, after WITH SCHEMA", "schemaRows"],
    ["GET AREA 0 0 TO 0 0 FROM t LIMIT 1", "page"],
    ['GET AREA 0 0 TO 0 0 FROM t COLUMNS "limit","after" AFTER 0 0 WITH SCHEMA', "schemaPage"],
    ['GET AREA -1 0TO 1 0FROM"after"COLUMNS"limit",after LIMIT 1AFTER-1 0WITH SCHEMA', "schemaPage"],
    ["GET AREA-1-2 TO 0 0FROM after COLUMNS limit LIMIT 1AFTER-1-2 WITH SCHEMA", "schemaPage"],
  ] as const) assert.equal(rawAreaReplyOptions(statement).shape, shape);
});

test("raw area arrays and page chunk arrays enforce cardinality at the header", async () => {
  for (const [statement, header] of [
    ["GET AREA 0 0 TO 0 0 FROM after COLUMNS limit", "*2\r\n"],
    ["GET AREA 0 0 TO 0 0 FROM t COLUMNS n, after WITH SCHEMA", "*2\r\n:1\r\n*2\r\n"],
    ["GET AREA 0 0 TO 0 0 FROM t LIMIT 1", "%3\r\n+chunks\r\n*2\r\n"],
    ['GET AREA 0 0 TO 0 0 FROM t COLUMNS "limit","after" AFTER 0 0 WITH SCHEMA', "*2\r\n:1\r\n%3\r\n+chunks\r\n*2\r\n"],
    ["GET AREA-1-2 TO 0 0FROM after COLUMNS limit LIMIT 1AFTER-1-2 WITH SCHEMA", "*2\r\n:1\r\n%3\r\n+chunks\r\n*2\r\n"],
    ['GET AREA -1 0TO 1 0FROM"after"COLUMNS"limit",after LIMIT 1AFTER-1 0WITH SCHEMA', "*2\r\n:1\r\n%3\r\n+chunks\r\n*2\r\n"],
  ] as const) {
    const server = await startFakeServer(({ line }) => line === "HELLO 3" ? hello().replace(":256\r\n", ":1\r\n") : header);
    const client = await connect({ port: server.port, commandTimeoutMs: 1000 });
    try { await assert.rejects(client.execute(statement), /negotiated limit/); }
    finally { await client.close(); await server.close(); }
  }
});

test("oversized area header poisons the socket before waiting for its absent body", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return hello(80);
    if (line.startsWith("DESCRIBE")) return description();
    if (line.startsWith("GET AREA")) return "*1\r\n*3\r\n:0\r\n:0\r\n$33554432\r\n";
    return "+PONG\r\n";
  });
  const client = new ChunkClient({ port: server.port, table: "t", commandTimeoutMs: 1000 });
  try {
    await assert.rejects(client.getAreaRaw({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 }), /negotiated limit/);
    await client.ping();
    assert.equal(server.connections, 2);
    assert.equal(server.requests.filter(({ line }) => line.startsWith("GET AREA")).length, 1);
  } finally { await client.close(); await server.close(); }
});

test("typed areas preflight the aggregate dense cells, including unpaged and projected reads", async () => {
  const describe = description(2, 1024, 1024);
  const form = (projected: boolean) => serializeSectionedForm({ version: 1n, schemaVersion: 1n, commitTimeMs: 1n, flags: projected ? 1 : 0, sections: new Map([[1, Buffer.alloc(128)], [6, Buffer.alloc(4)]]) });
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return hello();
    if (line.startsWith("DESCRIBE")) return describe;
    if (line === "BEGIN" || line === "ROLLBACK") return "+OK\r\n";
    if (line === "COMMIT") return nil;
    if (line === "PING") return "+PONG\r\n";
    const projected = line.includes("COLUMNS v1 ") || line.endsWith("COLUMNS v1");
    const rows = Array.from({ length: 5 }, (_, i) => array(integer(i), integer(0), bulk(form(projected))));
    const value = line.includes(" LIMIT ") ? page(rows, false, null) : array(...rows);
    return line.includes("WITH SCHEMA") ? array(integer(1), value) : value;
  });
  const client = await connect({ port: server.port, table: "t" });
  try {
    const area = { cx0: 0, cy0: 0, cx1: 4, cy1: 0 };
    await assert.rejects(client.getArea(area), /decoded area/);
    await assert.rejects(client.getAreaWithSchema(area), /decoded area/);
    await assert.rejects(client.getAreaPage(area, { limit: 5 }), /decoded area/);
    assert.equal((await client.getAreaPage(area, { limit: 5, columns: ["v1"] })).chunks.length, 5);
    assert.equal((await client.getAreaRaw(area)).length, 5);
    await client.ping();
    await client.transaction(async (tx) => {
      await assert.rejects(tx.getAreaPage(area, { limit: 5 }), /decoded area/);
      assert.equal((await tx.getAreaPage(area, { limit: 5, columns: ["v1"] })).chunks.length, 5);
    });
    assert.equal(server.connections, 1, "local decode admission must preserve its synchronized socket");
  } finally { await client.close(); await server.close(); }
});

for (const mode of ["client", "pool", "transaction"] as const) for (const defect of ["cursor", "envelope", "form"] as const) test(`semantic area ${defect} failure closes ${mode} socket without committing`, async () => {
  let peerClosed!: () => void;
  const closed = new Promise<void>((resolve) => { peerClosed = resolve; });
  let staged = 0, applied = 0;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return hello();
    if (line.startsWith("DESCRIBE")) return description();
    if (line === "BEGIN" || line === "ROLLBACK") return "+OK\r\n";
    if (line.startsWith("SET BLOCK")) { staged += 1; return nil; }
    if (line === "COMMIT") { applied += staged; return nil; }
    if (line.startsWith("GET BLOCK")) return array(integer(1));
    if (line.startsWith("GET AREA")) {
      socket.once("close", peerClosed);
      if (defect === "envelope") return array(integer(1));
      return array(integer(1), defect === "cursor" ? page([], true, null) : page([array(integer(0), integer(0), bulk(Buffer.from("invalid form")))], false, null));
    }
    return "+PONG\r\n";
  });
  const owner = mode === "pool" ? await connectPool({ port: server.port, table: "t", maxConnections: 1 }) : await connect({ port: server.port, table: "t" });
  try {
    const area = { cx0: 0, cy0: 0, cx1: 1, cy1: 0 };
    if (mode === "transaction") {
      await assert.rejects(owner.transaction(async (tx) => {
        await tx.setBlock(0, 0, { n: 1 });
        await assert.rejects(tx.getAreaPage(area, { limit: 2 }), /GET AREA|chunk form/);
        await assert.rejects(tx.getBlock(0, 0), /GET AREA|chunk form/);
      }), /GET AREA|chunk form/);
      assert.equal(staged, 1); assert.equal(applied, 0);
      assert.equal(server.requests.some(({ line }) => line === "COMMIT" || line.startsWith("GET BLOCK")), false);
    } else await assert.rejects(owner.getAreaPage(area, { limit: 2 }), /GET AREA|chunk form/);
    const prior = server.connections;
    await owner.ping();
    assert.equal(server.connections, prior + 1, "the malformed reply socket must not be reused");
    await closed;
  } finally { await owner.close(); await server.close(); }
});

test("a legitimate area schema refresh preserves its connection", async () => {
  let revision = 1;
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return hello();
    if (line.startsWith("DESCRIBE")) return description().toString().replace("$7\r\nversion\r\n:1\r\n", `$7\r\nversion\r\n:${revision}\r\n`);
    if (line.startsWith("GET AREA")) { revision = 2; return array(integer(2), page([], false, null)); }
    return "+PONG\r\n";
  });
  const client = await connect({ port: server.port, table: "t" });
  try {
    const result = await client.getAreaPage({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 });
    assert.equal(result.schemaVersion, 2n); assert.equal(server.connections, 1);
    assert.equal(server.requests.filter(({ line }) => line.startsWith("DESCRIBE")).length, 2);
  } finally { await client.close(); await server.close(); }
});

test("a cold area page gets its layout before a later pipelined block read", { timeout: 5000 }, async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return hello();
    if (line.startsWith("DESCRIBE")) return description();
    if (line.startsWith("GET AREA")) return array(integer(1), page([], false, null));
    return array(integer(9));
  });
  const client = await connect({ port: server.port, table: "t" });
  try {
    const [area, block] = await Promise.all([
      client.getAreaRawPage({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 }),
      client.getBlock(0, 0),
    ]);
    assert.deepEqual(area.chunks, []);
    assert.deepEqual(block, { n: 9 });
    assert.deepEqual(server.requests.map(({ line }) => line.split(" ", 2).join(" ")),
      ["HELLO 3", "DESCRIBE t", "GET AREA", "GET BLOCK"]);
  } finally { await client.close(); await server.close(); }
});

test("pooled area pages copy selector, cursor, projection and binary WHERE parameters before waiting for a lease", async () => {
  const describe = Buffer.from(extendMap(describeReply("bytes(8)"), { dims: ":2\r\n" }));
  const layout = parseDescribe(parsed(describe));
  const state = emptyChunk(layout.schema);
  state.present[0] = true;
  state.columns.id[0] = 9;
  const original = Buffer.from([0, 255]);
  state.columns.h[0] = original;
  const form = encodeSectionedChunk(layout, state, [0]);
  const server = await startFakeServer(({ line, frames }) => {
    if (line === "HELLO 3") return hello();
    if (line === "DESCRIBE t") return describe;
    assert.deepEqual(frames, [original]);
    return array(integer(1), page([array(integer(3), integer(0), bulk(form))], false, null));
  });
  const pool = await connectPool({ port: server.port, table: "t", maxConnections: 1 });
  let acquired!: () => void, release!: () => void;
  const held = new Promise<void>((resolve) => { acquired = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const lease = pool.withClient(async () => { acquired(); await gate; });
  try {
    await held;
    const area = { cx0: 0, cy0: 0, cx1: 3, cy1: 0 }, after = { cx: 1, cy: 0 }, columns = ["id"];
    const input = Buffer.from(original);
    const where = { text: "h = $1", args: [{ column: "h", value: input }] };
    const pending = pool.getAreaPage(area, { limit: 2, after, columns, where });
    area.cx1 = 99; after.cx = 99; columns[0] = "missing"; input.fill(42);
    release(); await lease;
    assert.equal((await pending).chunks[0].cx, 3n);
    assert.equal(server.requests.at(-1)!.line, "GET AREA 0 0 TO 3 0 FROM t COLUMNS id LIMIT 2 AFTER 1 0 WITH SCHEMA WHERE h = $1");
  } finally { release(); await lease; await pool.close(); await server.close(); }
});

test("GET AREA WHERE sends typed frames for an unpaged read and a schema page", async () => {
  const desc = description();
  const layout = parseDescribe(parsed(desc));
  const form = encodeSectionedChunk(layout, { present: [true], columns: { n: [7] } }, [0], { version: 9n });
  const row = array(integer(0), integer(0), bulk(form));
  const server = await startFakeServer(({ line, frames }) => {
    if (line === "HELLO 3") return hello();
    if (line === "DESCRIBE t") return desc;
    assert.deepEqual(frames, [Buffer.from([7, 0, 0, 0, 0, 0, 0, 0])]);
    if (line === "GET AREA AROUND 0 0 RADIUS 0 FROM t COLUMNS n WHERE n = $1") return array(row);
    assert.equal(line, "GET AREA AROUND 0 0 RADIUS 0 FROM t COLUMNS n LIMIT 1 WITH SCHEMA WHERE n = $1");
    return array(integer(1), page([row], false, null));
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    const area = { cx: 0, cy: 0, radius: 0 };
    const where = { text: "n = $1", args: [{ column: "n", value: 7 }] };
    assert.equal((await client.getArea(area, { where }))[0].chunk.columns.n[0], 7);
    const result = await client.getAreaPage(area, { where, limit: 1 });
    assert.deepEqual([result.schemaVersion, result.more, result.after, result.chunks[0].chunk.version], [1n, false, null, 9n]);
  } finally { await client.close(); await server.close(); }
});

test("scaled area and block-range budgets charge the samples, including unpaged reads", async () => {
  const source = extendMap(describeReply("u1"), { dims: ":2\r\n" })
    .replace("$5\r\nchunk\r\n*2\r\n:4\r\n:4\r\n", "$5\r\nchunk\r\n*2\r\n:1024\r\n:1024\r\n");
  const form = sparseU1Form(512 * 512, 7n, 2);
  const rows = Array.from({ length: 8 }, (_, cx) => array(integer(cx), integer(0), bulk(form)));
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("area_paging", "area_scale");
    if (line === "DESCRIBE t") return source;
    assert.match(line, / COLUMNS h(?: LIMIT 8)?(?: WITH SCHEMA)? SCALE 2 USING FIRST$/);
    const reply = line.includes(" LIMIT ") ? page(rows, false, null) : array(...rows);
    return line.includes(" WITH SCHEMA") ? array(integer(1), reply) : reply;
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  const area = { cx0: 0, cy0: 0, cx1: 7, cy1: 0 };
  const range = [[0, 0], [7 * 1024, 0]] as const;
  const options = { columns: ["h"], scale: 2, reduction: "FIRST" } as const;
  const check = (entries: { chunk: { width: number; columns: Record<string, readonly unknown[]> } }[]) => {
    assert.equal(entries.length, 8);
    assert.equal(entries[0].chunk.width, 512);
    assert.equal(entries[0].chunk.columns.h.length, 512 * 512);
    assert.equal(entries[0].chunk.columns.h[0], 1);
  };
  try {
    check(await client.getArea(area, options));
    check((await client.getAreaPage(area, { ...options, limit: 8 })).chunks);
    check((await client.getBlocksInRangeUnpaged(range, undefined, options)).entries);
    check((await client.getBlocksInRange(range, undefined, { ...options, limit: 8 })).chunks);
  } finally { await client.close(); await server.close(); }
});
