import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkConflictError, ChunkInvalidArgumentError, ChunkPool, ChunkProtocolError, ChunkReturningDecodeError } from "../src/index";
import { describeReply, startFakeServer, type FakeRequest } from "./fake-server";
import { array, bulk, helloWith, integer, map, NULL, unsignedFrame } from "./wire-fixtures";

// The source table: h is wider than in t, and it has wide in place of id.
const plans = describeReply("u16").replace(bulk("table") + bulk("t"), bulk("table") + bulk("plans"))
  .replace(bulk("name") + bulk("id"), bulk("name") + bulk("wide"));

async function served(t: TestContext, answer: (request: FakeRequest) => string, hello = helloWith("area_copy")) {
  const server = await startFakeServer((request) => {
    if (request.line === "HELLO 3") return hello;
    if (request.line === "DESCRIBE t") return describeReply("u8");
    if (request.line === "DESCRIBE plans") return plans;
    return answer(request);
  });
  t.after(() => server.close());
  const client = new ChunkClient({ port: server.port, table: "t" });
  t.after(() => client.close());
  return { server, client, lines: () => server.requests.map(({ line }) => line).filter((line) => !line.startsWith("HELLO")) };
}
const nothing = map({ chunks: integer(0), blocks: integer(0), versions: array() });
const point = { cx: 0, cy: 0, radius: 0 } as const;

test("copyArea encodes WHERE with the source table and decodes rows with the target table", async (t) => {
  const { server, client, lines } = await served(t, () => map({ chunks: integer(1), blocks: integer(2),
    versions: array(array(integer(-1), integer(0), integer(42))),
    rows: array(array(integer(-5), integer(40), integer(1), integer(12))) }));
  const result = await client.copyArea({ blocks: [[0, 0], [9, 4]] }, [-5, 40], { from: "plans", clearAbsent: true,
    where: { text: "h > $1 AND wide = $2", args: [{ column: "h", value: 300 }, { column: "wide", value: 2 }] },
    returning: {}, tag: Buffer.from("a") });
  assert.deepEqual(result, { chunks: 1n, blocks: 2n, versions: [{ cx: -1n, cy: 0n, version: 42n }],
    rows: [{ x: -5n, y: 40n, values: { id: 1, h: 12 } }] });
  // 300 fits only the column of the source table.
  assert.deepEqual(server.requests.at(-1)!.frames, [unsignedFrame(300), unsignedFrame(2), Buffer.from("a")]);
  assert.deepEqual(lines(), ["DESCRIBE plans", "DESCRIBE t",
    "COPY BLOCKS 0 0 TO 9 4 FROM plans INTO t AT -5 40 CLEAR ABSENT WHERE h > $1 AND wide = $2 RETURNING * TAG $3"]);
});

test("copyArea and moveArea send every selector and default to the client's table", async (t) => {
  const { server, client, lines } = await served(t, () => nothing);
  assert.deepEqual(await client.copyArea({ cx0: 0, cy0: 0, cx1: 1, cy1: 1 }, [4n, 4]), { chunks: 0n, blocks: 0n, versions: [] });
  await client.copyArea({ cx: 1, cy: 2, radius: 3 }, [0, 0], { from: "plans", into: "t", where: { text: "wide IS NOT NULL" } });
  await client.moveArea({ blocks: [[-5, 30], [4, 34]] }, [-3, 31], { where: { text: "h = $1", args: [{ column: "h", value: 5 }] }, tag: new Uint8Array() });
  const pool = new ChunkPool({ port: server.port, table: "t", maxConnections: 1 });
  t.after(() => pool.close());
  await pool.copyArea({ blocks: [[0, 0], [1, 1]] }, [2, 2], { from: "plans" });
  await pool.moveArea({ cx: 0, cy: 0, radius: 1 }, [3, 3], { table: "t", clearAbsent: true });
  assert.deepEqual(lines().filter((line) => !line.startsWith("DESCRIBE")), [
    "COPY AREA 0 0 TO 1 1 FROM t INTO t AT 4 4",
    "COPY AREA AROUND 1 2 RADIUS 3 FROM plans INTO t AT 0 0 WHERE wide IS NOT NULL",
    "MOVE BLOCKS -5 30 TO 4 34 IN t AT -3 31 WHERE h = $1 TAG $2",
    "COPY BLOCKS 0 0 TO 1 1 FROM plans INTO t AT 2 2",
    "MOVE AREA AROUND 0 0 RADIUS 1 IN t AT 3 3 CLEAR ABSENT",
  ]);
});

test("copies of three-axis tables send three coordinates and decode z", async (t) => {
  const deep = describeReply("u8").replace(/^%6/, "%7") + bulk("dims") + integer(3);
  const flat = bulk("chunk") + array(integer(4), integer(4)) + bulk("large") + array(integer(8), integer(8));
  const box = bulk("chunk") + array(integer(4), integer(4), integer(4)) + bulk("large") + array(integer(8), integer(8), integer(8));
  const { client, lines } = await served(t, ({ line }) => line === "DESCRIBE deep"
    ? deep.replace(flat, box).replace(bulk("table") + bulk("t"), bulk("table") + bulk("deep"))
    : map({ chunks: integer(1), blocks: integer(1), versions: array(array(integer(0), integer(0), integer(-1), integer(4))),
      rows: array(array(integer(1), integer(2), integer(-3), integer(9))) }));
  const result = await client.moveArea({ cx0: 0, cy0: 0, cz0: 0, cx1: 1, cy1: 1, cz1: 1 }, [1, 2, -3], { table: "deep", returning: { old: true, columns: ["h"] } });
  assert.deepEqual(result, { chunks: 1n, blocks: 1n, versions: [{ cx: 0n, cy: 0n, cz: -1n, version: 4n }], rows: [{ x: 1n, y: 2n, z: -3n, values: { h: 9 } }] });
  await client.copyArea({ blocks: [[0, 0, 0], [1, 1, 1]] }, [0, 0, 9], { from: "deep", into: "deep" });
  await client.copyArea({ cx: 0, cy: 0, cz: 0, radius: 1 }, [0, 0, 0], { from: "deep", into: "deep" });
  assert.deepEqual(lines().slice(1), [
    "MOVE AREA 0 0 0 TO 1 1 1 IN deep AT 1 2 -3 RETURNING OLD h",
    "COPY BLOCKS 0 0 0 TO 1 1 1 FROM deep INTO deep AT 0 0 9",
    "COPY AREA AROUND 0 0 0 RADIUS 1 FROM deep INTO deep AT 0 0 0",
  ]);
});

test("copies inside a transaction have null versions", async (t) => {
  const staged = map({ chunks: integer(1), blocks: integer(1), versions: NULL });
  const { client, lines } = await served(t, ({ line }) => line === "BEGIN" ? "+OK\r\n" : line === "COMMIT" ? integer(5) : staged);
  assert.equal(await client.transaction(async (tx) => {
    assert.equal((await tx.copyArea(point, [4, 0], { from: "plans" })).versions, null);
    assert.equal((await tx.moveArea(point, [8, 0])).blocks, 1n);
  }), 5n);
  assert.deepEqual(lines().filter((line) => !line.startsWith("DESCRIBE")), ["BEGIN", "COPY AREA AROUND 0 0 RADIUS 0 FROM plans INTO t AT 4 0",
    "MOVE AREA AROUND 0 0 RADIUS 0 IN t AT 8 0", "COMMIT"]);
});

test("copies are refused before sending on an older server or with options they do not take", async (t) => {
  const older = await served(t, ({ line }) => { throw new Error(line); }, helloWith("area_writes"));
  await assert.rejects(older.client.copyArea(point, [0, 0], { from: "plans" }), /does not support area_copy/);
  await assert.rejects(older.client.moveArea(point, [0, 0]), /does not support area_copy/);
  const { client, lines } = await served(t, () => nothing);
  for (const [call, expected] of [
    [() => client.copyArea({ chunk: [0, 0] } as never, [0, 0]), /selects an area/],
    [() => client.copyArea(point, [0, 0, 0]), /different dimensions/],
    [() => client.moveArea({ blocks: [[0, 0, 0], [1, 1, 1]] }, [0, 0]), /different dimensions/],
    [() => client.moveArea({ blocks: [[1, 0], [0, 0]] }, [0, 0]), /ordered/],
    [() => client.copyArea(point, [0, 0], { where: { text: " " } }), /nonempty/],
    [() => client.copyArea(point, [0, 0], { tag: new Uint8Array(257) }), /256/],
    [() => client.copyArea(point, [0, 0], { id: "a" } as object), /takes no id/],
    [() => client.copyArea(point, [0, 0], { table: "t" } as object), /from and into/],
    [() => client.moveArea(point, [0, 0], { into: "plans" } as object), /one table/],
    [() => client.copyArea(point, [0, 0], { from: "Plans" }), /table name/],
  ] as const) await assert.rejects(call(), (error: unknown) => error instanceof ChunkProtocolError && expected.test(error.message), String(expected));
  assert.deepEqual(lines().filter((line) => !line.startsWith("DESCRIBE")), []);
});

test("copies report refusals and malformed replies without a repeat", async (t) => {
  const versions = array(array(integer(0), integer(0), integer(8)));
  const replies = [
    "-ERR INVALID_ARGUMENT reason=incompatible_columns column wide\r\n",
    "-ERR CONFLICT reason=table_changed the table was replaced\r\n",
    integer(1),
    map({ chunks: integer(1), versions }),
    map({ chunks: integer(1), blocks: integer(1), versions: integer(8) }),
    map({ chunks: integer(1), blocks: integer(1), versions }),
    map({ chunks: integer(1), blocks: integer(1), versions, rows: array(array(integer(0), integer(0), integer(1), integer(2), integer(3))) }),
  ];
  const count = replies.length;
  const { client, lines } = await served(t, () => replies.shift()!);
  const copy = () => client.copyArea(point, [0, 0], { from: "plans", where: { text: "wide = $1", args: [{ column: "wide", value: 1 }] }, returning: {} });
  await assert.rejects(copy(), (error: unknown) => error instanceof ChunkInvalidArgumentError && error.reason === "incompatible_columns");
  const before = lines().length;
  await assert.rejects(copy(), (error: unknown) => error instanceof ChunkConflictError && error.reason === "table_changed");
  for (let i = 0; i < 4; i++) await assert.rejects(copy(), ChunkProtocolError);
  // The conflict made the next copy read both tables again.
  assert.deepEqual(lines().slice(before + 1, before + 3), ["DESCRIBE plans", "DESCRIBE t"]);
  await assert.rejects(copy(), (error: unknown) => error instanceof ChunkReturningDecodeError && error.applied && error.version === 8n);
  assert.equal(lines().filter((line) => line.startsWith("COPY")).length, count);
});
