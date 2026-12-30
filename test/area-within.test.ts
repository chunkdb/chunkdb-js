import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkPool, ChunkProtocolError } from "../src/index";
import { rawAreaReplyOptions } from "../src/area-page";
import { describeReply, startFakeServer } from "./fake-server";
import { array, bulk, extendMap, helloWith, integer, map, NULL } from "./wire-fixtures";

const FEATURES = ["area_within", "area_paging", "area_writes", "area_copy", "explain"];
const describe2D = extendMap(describeReply("u8"), { dims: integer(2) });
const describe3D = extendMap(describeReply("u8")
  .replace("$5\r\nchunk\r\n*2\r\n:4\r\n:4\r\n", "$5\r\nchunk\r\n*3\r\n:4\r\n:4\r\n:4\r\n")
  .replace("$5\r\nlarge\r\n*2\r\n:8\r\n:8\r\n", "$5\r\nlarge\r\n*3\r\n:8\r\n:8\r\n:8\r\n"), { dims: integer(3) });

function reply(line: string): string {
  if (line.startsWith("EXPLAIN")) {
    return map({ statement: bulk("GET AREA"), table: bulk("t"), access: bulk("scan"), index: NULL, residual: NULL,
      reason: bulk("no_condition"), detail: bulk("no condition"), allow_scan: bulk("not_needed"), refused: "#f\r\n" });
  }
  if (line.startsWith("SCAN CHUNKS")) return map({ chunks: array(), more: "#f\r\n", epoch: bulk("0123456789abcdef0123456789abcdef"), position: integer(9), retained_deletion_floor: integer(0) });
  if (line.startsWith("AGGREGATE")) return line.endsWith("BY CHUNK") ? array() : map({ "count(*)": integer(1) });
  if (line.startsWith("CHECK TABLE")) return map({ chunks: integer(1), damaged: array() });
  if (line.startsWith("GET AREA")) {
    const rows = line.includes(" LIMIT ") ? map({ chunks: array(), more: "#f\r\n", after: NULL }) : array();
    return line.includes(" WITH SCHEMA") ? array(integer(1), rows) : rows;
  }
  return map({ chunks: integer(0), blocks: integer(0), versions: array() });
}

async function served(t: TestContext, dims: 2 | 3 = 2, features = FEATURES) {
  const server = await startFakeServer(({ line }) => {
    if (line.startsWith("HELLO")) return helloWith(...features);
    if (line === "DESCRIBE t") return dims === 3 ? describe3D : describe2D;
    if (line === "BEGIN") return "+OK\r\n";
    return line === "COMMIT" ? NULL : reply(line);
  });
  t.after(() => server.close());
  const client = new ChunkClient({ port: server.port, table: "t" });
  t.after(() => client.close());
  return { server, client, lines: () => server.requests.map(({ line }) => line).filter((line) => !/^(?:HELLO|DESCRIBE)/.test(line)) };
}

const ball = { cx: 1, cy: 2, radius: 3, within: { cx0: -1, cy0: 0, cx1: 1, cy1: 9 } };
const ball3D = { cx: 0, cy: 0, cz: 0, radius: 2n, within: { cx0: 0, cy0: 0, cz0: 1n, cx1: 1, cy1: 1, cz1: 4 } };
const text = "AREA AROUND 1 2 RADIUS 3 WITHIN -1 0 TO 1 9", text3D = "AREA AROUND 0 0 0 RADIUS 2 WITHIN 0 0 1 TO 1 1 4";
const count = [{ fn: "count" }] as const;
const cases: Array<[2 | 3, (client: ChunkClient) => Promise<unknown>, string]> = [
  [2, (c) => c.getArea(ball, { columns: ["h"] }), `GET ${text} FROM t COLUMNS h`],
  [2, (c) => c.getAreaRaw(ball), `GET ${text} FROM t`],
  [2, (c) => c.getAreaWithSchema(ball, { columns: ["h"] }), `GET ${text} FROM t COLUMNS h WITH SCHEMA`],
  [2, (c) => c.getAreaPage(ball, { limit: 100, after: { cx: -5, cy: 7 }, columns: ["h"] }), `GET ${text} FROM t COLUMNS h LIMIT 100 AFTER -5 7 WITH SCHEMA`],
  [3, (c) => c.getArea3D(ball3D, { columns: ["h"] }), `GET ${text3D} FROM t COLUMNS h`],
  [3, (c) => c.getAreaPage3D(ball3D, { limit: 100, columns: ["h"] }), `GET ${text3D} FROM t COLUMNS h LIMIT 100 WITH SCHEMA`],
  [2, (c) => c.scanChunks({ area: ball, limit: 4 }), `SCAN CHUNKS FROM t ${text} LIMIT 4`],
  [3, (c) => c.scanChunks3D({ area: ball3D }), `SCAN CHUNKS FROM t ${text3D}`],
  [2, (c) => c.aggregate(ball, count), `AGGREGATE ${text} FROM t COUNT(*)`],
  [3, (c) => c.aggregateByChunk(ball3D, count), `AGGREGATE ${text3D} FROM t COUNT(*) BY CHUNK`],
  [2, (c) => c.setArea(ball, { h: 5 }), `SET ${text} IN t h = $1`],
  [3, (c) => c.deleteArea(ball3D), `DELETE ${text3D} FROM t`],
  [2, (c) => c.copyArea(ball, [4, 0]), `COPY ${text} FROM t INTO t AT 4 0`],
  [3, (c) => c.moveArea(ball3D, [0, 0, 4]), `MOVE ${text3D} IN t AT 0 0 4`],
  [2, (c) => c.checkTable("t", ball), `CHECK TABLE t ${text}`],
  [2, (c) => c.explain.getAreaPage(ball, { limit: 100, columns: ["h"] }), `EXPLAIN GET ${text} FROM t COLUMNS h LIMIT 100 WITH SCHEMA`],
  [3, (c) => c.explain.aggregate(ball3D, count), `EXPLAIN AGGREGATE ${text3D} FROM t COUNT(*)`],
];

for (const [dims, call, statement] of cases) {
  test(`within is sent in ${statement} and refused on an older server`, async (t) => {
    const { client, lines } = await served(t, dims);
    await call(client);
    assert.deepEqual(lines(), [statement]);
    const older = await served(t, dims, FEATURES.slice(1));
    await assert.rejects(call(older.client), (error: unknown) => error instanceof ChunkProtocolError && error.phase === "request" && /does not support area_within/.test(error.message));
    assert.deepEqual(older.server.requests.map(({ line }) => line), ["HELLO 3"]);
  });
}

test("within works in pools and transactions, and a queued page keeps its box", async (t) => {
  const { server, client, lines } = await served(t);
  const pool = new ChunkPool({ port: server.port, table: "t", maxConnections: 1 });
  t.after(() => pool.close());
  const area = { ...ball, within: { ...ball.within } }, options = { limit: 100, columns: ["h"] };
  const pending = pool.getAreaPage(area, options);
  area.within.cx1 = 99;
  await pending;
  await client.transaction(async (tx) => { await tx.getArea(ball, { columns: ["h"] }); });
  assert.deepEqual(lines(), [`GET ${text} FROM t COLUMNS h LIMIT 100 WITH SCHEMA`, "BEGIN", `GET ${text} FROM t COLUMNS h`, "COMMIT"]);
});

test("a wrong within box is refused before sending", async (t) => {
  const { client, server } = await served(t);
  const reversed = { cx: 0, cy: 0, radius: 1, within: { cx0: 1, cy0: 0, cx1: 0, cy1: 0 } };
  const box = { cx0: 0, cy0: 0, cx1: 1, cy1: 1, within: ball.within };
  for (const [area, expected] of [
    [reversed, /ordered/], [box, /center and a radius/], [{ ...ball, within: ball3D.within }, /different dimensions/], [{ ...ball, within: { ...ball.within, cx1: 0.5 } }, /int64/],
  ] as const) {
    for (const call of [() => client.getArea(area as never), () => client.getAreaPage(area as never), () => client.deleteArea(area as never)]) {
      await assert.rejects(call(), expected);
    }
  }
  await assert.rejects(client.getArea3D({ ...ball3D, within: ball.within } as never), /different dimensions/);
  assert.deepEqual(server.requests, []);
});

test("raw GET AREA statements with WITHIN keep their reply limits", () => {
  assert.deepEqual(rawAreaReplyOptions("GET AREA AROUND 0 0 RADIUS 1WITHIN-1 0TO 1 1FROM within COLUMNS within"), { shape: "rows", limit: undefined });
  assert.deepEqual(rawAreaReplyOptions("GET AREA AROUND 0 0 0 RADIUS 1 WITHIN 0 0 0 TO 1 1 1 FROM t LIMIT 2 AFTER -9 0 0 WITH SCHEMA"), { shape: "schemaPage", limit: 2 });
});
