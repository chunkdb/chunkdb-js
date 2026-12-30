import test from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkInvalidArgumentError, ChunkNoTableError, ChunkPool, ChunkProtocolError, type ChunkExplain } from "../src/index";
import { describeReply, startFakeServer } from "./fake-server";
import { array, bulk, extendMap, helloWith, integer, map, NULL, unsignedFrame } from "./wire-fixtures";

const FEATURES = ["explain", "area_paging", "block_selection", "block_value_lookup", "area_scale"];
const YES = "#t\r\n", NO = "#f\r\n";
const describe2D = extendMap(describeReply("u8"), { dims: integer(2) });
const describe3D = extendMap(describeReply("u8")
  .replace("$5\r\nchunk\r\n*2\r\n:4\r\n:4\r\n", "$5\r\nchunk\r\n*3\r\n:4\r\n:4\r\n:4\r\n")
  .replace("$5\r\nlarge\r\n*2\r\n:8\r\n:8\r\n", "$5\r\nlarge\r\n*3\r\n:8\r\n:8\r\n:8\r\n"), { dims: integer(3) });
const planFields: Record<string, string> = {
  statement: bulk("GET BLOCKS"), table: bulk("t"), access: bulk("scan"), index: NULL, residual: NULL,
  reason: bulk("no_condition"), detail: bulk("no condition"), allow_scan: bulk("not_needed"), refused: NO,
};
const scanPlan = {
  statement: "GET BLOCKS", table: "t", access: "scan", index: null, residual: null,
  reason: "no_condition", detail: "no condition", allowScan: "not_needed", refused: false,
};
const planReply = (changes: Record<string, string> = {}) => map({ ...planFields, ...changes });

/** Describes `t`, answers EXPLAIN with `reply` and refuses the reads themselves. */
function explainServer(reply: string | Buffer, describe = describe2D, features = FEATURES) {
  return startFakeServer(({ line }) => {
    if (line.startsWith("HELLO")) return helloWith(...features);
    if (line === "DESCRIBE t") return describe;
    if (line.startsWith("BEGIN")) return "+OK\r\n";
    if (line === "COMMIT") return NULL;
    return line.startsWith("EXPLAIN ") ? reply : "-ERR NO_TABLE the test runs no reads\r\n";
  });
}

const where = { text: "id > $1", args: [{ column: "id", value: 3 }] };
const functions = [{ fn: "count" }, { fn: "sum", column: "h" }] as const;
const box = { cx0: 0, cy0: 0, cx1: 2, cy1: 2 }, box3D = { ...box, cz0: 0, cz1: 2 };
type Reads = { [K in keyof ChunkExplain]: (...args: Parameters<ChunkExplain[K]>) => Promise<unknown> };
const cases: Array<{ name: string; dims: 2 | 3; read: (reads: Reads) => Promise<unknown>; statement: string }> = [
  { name: "getBlocksByValue", dims: 2, read: (r) => r.getBlocksByValue(where, { columns: ["h"], limit: 5, after: "cursor", allowScan: true }),
    statement: "GET BLOCKS FROM t WHERE id > $1 COLUMNS h LIMIT 5 AFTER 'cursor' ALLOW SCAN" },
  { name: "getBlocksInRange", dims: 2, read: (r) => r.getBlocksInRange([[0, 0], [9, 9]], where, { limit: 8, after: { cx: 1, cy: 1 }, allowScan: true }),
    statement: "GET BLOCKS 0 0 TO 9 9 FROM t COLUMNS id, h LIMIT 8 AFTER 1 1 WITH SCHEMA WHERE id > $1 ALLOW SCAN" },
  { name: "getBlocksInRangeUnpaged", dims: 3, read: (r) => r.getBlocksInRangeUnpaged([[0, 0, 0], [9, 9, 9]]),
    statement: "GET BLOCKS 0 0 0 TO 9 9 9 FROM t COLUMNS id, h WITH SCHEMA" },
  { name: "getArea", dims: 2, read: (r) => r.getArea({ cx: 1, cy: 1, radius: 2 }, { where }),
    statement: "GET AREA AROUND 1 1 RADIUS 2 FROM t COLUMNS id, h WHERE id > $1" },
  { name: "getArea3D", dims: 3, read: (r) => r.getArea3D(box3D, { columns: ["h"] }),
    statement: "GET AREA 0 0 0 TO 2 2 2 FROM t COLUMNS h" },
  { name: "getAreaPage", dims: 2, read: (r) => r.getAreaPage(box, { limit: 4, where }),
    statement: "GET AREA 0 0 TO 2 2 FROM t COLUMNS id, h LIMIT 4 WITH SCHEMA WHERE id > $1" },
  { name: "getAreaPage3D", dims: 3, read: (r) => r.getAreaPage3D(box3D, { limit: 4, after: { cx: 0, cy: 0, cz: 1 } }),
    statement: "GET AREA 0 0 0 TO 2 2 2 FROM t COLUMNS id, h LIMIT 4 AFTER 0 0 1 WITH SCHEMA" },
  { name: "scanChunks", dims: 2, read: (r) => r.scanChunks({ area: box, after: { cx: 0, cy: 1 }, limit: 7 }),
    statement: "SCAN CHUNKS FROM t AREA 0 0 TO 2 2 AFTER 0 1 LIMIT 7" },
  { name: "scanChunks2D", dims: 2, read: (r) => r.scanChunks2D({ blocks: [[0, 0], [9, 9]], since: 4n, where, withData: true }),
    statement: "SCAN CHUNKS FROM t BLOCKS 0 0 TO 9 9 SINCE 4 WHERE id > $1 WITH DATA" },
  { name: "scanChunks3D", dims: 3, read: (r) => r.scanChunks3D({ after: { cx: 0, cy: 0, cz: 1 } }),
    statement: "SCAN CHUNKS FROM t AFTER 0 0 1" },
  { name: "aggregate", dims: 2, read: (r) => r.aggregate(box, functions, { where }),
    statement: "AGGREGATE AREA 0 0 TO 2 2 FROM t COUNT(*), SUM(h) WHERE id > $1" },
  { name: "aggregateByChunk", dims: 3, read: (r) => r.aggregateByChunk({ chunk: [1, 2, 3] }, functions),
    statement: "AGGREGATE CHUNK 1 2 3 FROM t COUNT(*), SUM(h) BY CHUNK" },
];

for (const { name, dims, read, statement } of cases) {
  test(`EXPLAIN stands before the statement and parameters of ${name}`, async () => {
    const server = await explainServer(planReply({ future: array() }), dims === 3 ? describe3D : describe2D);
    const client = new ChunkClient({ port: server.port, table: "t" }), pool = new ChunkPool({ port: server.port, table: "t", maxConnections: 1 });
    try {
      await assert.rejects(read(client), ChunkNoTableError);
      const sent = server.requests.at(-1)!;
      assert.equal(sent.line, statement);
      assert.deepEqual(sent.frames, statement.includes("$1") ? [unsignedFrame(3)] : []);
      const explain = async (reads: ChunkExplain) => {
        const before = server.requests.length;
        assert.deepEqual(await read(reads), scanPlan);
        const requests = server.requests.slice(before).filter(({ line }) => !/^(?:HELLO|DESCRIBE)/.test(line));
        assert.deepEqual(requests, [{ line: `EXPLAIN ${statement}`, frames: sent.frames }]);
      };
      await explain(client.explain);
      await explain(pool.explain);
      await client.transaction((tx) => explain(tx.explain), { readOnly: true });
    } finally { await client.close(); await pool.close(); await server.close(); }
  });
}

test("EXPLAIN decodes every kind of bound and keeps bytes that are not UTF-8", async () => {
  const range = (low: string, high: string, includeHigh = true) => map({ low, include_low: YES, high, include_high: includeHigh ? YES : NO, future: NULL });
  const ranges = array(
    range(integer(-5), integer((1n << 64n) - 1n), false), range(",1.5\r\n", NULL), range(NULL, YES), range("$2\r\na\xff\r\n", "$0\r\n\r\n"));
  const index = map({ name: bulk("by_h"), column: bulk("h"), prefix: integer(2), ranges, kind: bulk("future") });
  const reply = planReply({ access: bulk("index"), index, residual: bulk("h > 1"), reason: NULL, detail: NULL, allow_scan: bulk("on_index_limit") });
  const server = await explainServer(Buffer.from(reply, "latin1"));
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    assert.deepEqual(await client.explain.getBlocksByValue(where), {
      ...scanPlan, access: "index", residual: "h > 1", reason: null, detail: null, allowScan: "on_index_limit",
      index: { name: "by_h", column: "h", prefix: 2, ranges: [
        { low: -5n, includeLow: true, high: (1n << 64n) - 1n, includeHigh: false },
        { low: 1.5, includeLow: true, high: null, includeHigh: true },
        { low: null, includeLow: true, high: true, includeHigh: true },
        { low: Buffer.from([0x61, 0xff]), includeLow: true, high: Buffer.alloc(0), includeHigh: true },
      ] },
    });
  } finally { await client.close(); await server.close(); }
});

test("EXPLAIN keeps values that this version does not know and rejects broken plans", async () => {
  let reply = planReply({ reason: bulk("future_reason"), allow_scan: bulk("future_permission"), refused: YES });
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? helloWith(...FEATURES) : line === "DESCRIBE t" ? describe2D : reply);
  const client = new ChunkClient({ port: server.port, table: "t" });
  const index = (changes: Record<string, string>) => planReply({ access: bulk("index"), index: map({
    name: bulk("by_h"), column: bulk("h"), prefix: NULL, ranges: array(), ...changes }) });
  const without = (key: string) => map(Object.fromEntries(Object.entries(planFields).filter(([name]) => name !== key)));
  try {
    assert.deepEqual(await client.explain.getBlocksByValue(where), {
      ...scanPlan, reason: "future_reason", allowScan: "future_permission", refused: true,
    });
    for (const broken of [
      array(), planReply({ access: bulk("index") }), planReply({ index: bulk("by_h") }), planReply({ index: map({}) }),
      planReply({ table: NULL }), planReply({ residual: integer(1) }), planReply({ refused: bulk("true") }),
      index({ prefix: bulk("2") }), index({ ranges: NULL }), index({ ranges: array(NULL) }),
      index({ ranges: array(map({ low: NULL, include_low: YES })) }),
      index({ ranges: array(map({ low: array(), include_low: YES, high: NULL, include_high: YES })) }),
      ...Object.keys(planFields).map(without),
    ]) {
      reply = broken;
      await assert.rejects(client.explain.getBlocksByValue(where), (error: unknown) =>
        error instanceof ChunkProtocolError && error.phase === "protocol" && error.command === "EXPLAIN", JSON.stringify(broken));
    }
  } finally { await client.close(); await server.close(); }
});

test("EXPLAIN needs the feature and returns the error of the read", async () => {
  const older = await explainServer(planReply(), describe2D, FEATURES.slice(1));
  const server = await explainServer("-ERR INVALID_ARGUMENT unknown cursor\r\n");
  const client = new ChunkClient({ port: older.port, table: "t" }), pool = new ChunkPool({ port: older.port, table: "t", maxConnections: 1 });
  const current = new ChunkClient({ port: server.port, table: "t" });
  try {
    for (const source of [client, pool]) {
      await assert.rejects(source.explain.getBlocksByValue(where), /the server does not support explain/);
    }
    assert.deepEqual(older.requests.map(({ line }) => line), ["HELLO 3", "HELLO 3"]);
    await assert.rejects(current.explain.getBlocksByValue(where), (error: unknown) =>
      error instanceof ChunkInvalidArgumentError && error.command === "EXPLAIN");
    await assert.rejects(current.explain.getBlocksByValue(where, { limit: 0 }), /limit must be an integer/);
    // A read on the same client still runs as a read.
    await assert.rejects(current.getBlocksByValue(where), ChunkNoTableError);
  } finally { await client.close(); await pool.close(); await current.close(); await older.close(); await server.close(); }
});

test("an explained read pipelines with reads and refreshes a stale schema", async () => {
  let version = 1;
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith(...FEATURES);
    if (line === "DESCRIBE t") return describe2D.replace(bulk("version") + integer(1), bulk("version") + integer(version));
    if (line.startsWith("EXPLAIN")) {
      if (version === 1) {
        version = 2;
        return "-ERR SCHEMA_MISMATCH current=2 actual=1 table=t reason=schema_mismatch changed\r\n";
      }
      return planReply();
    }
    return array(integer(1), integer(2));
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    const [plan, row] = await Promise.all([client.explain.getArea(box, { where }), client.getBlock(0, 0)]);
    assert.deepEqual(plan, scanPlan);
    assert.deepEqual(row, { id: 1, h: 2 });
    assert.equal(server.requests.filter(({ line }) => line.startsWith("EXPLAIN GET AREA")).length, 2);
    assert.equal(server.requests.some(({ line }) => line.startsWith("GET AREA")), false);
  } finally { await client.close(); await server.close(); }
});
