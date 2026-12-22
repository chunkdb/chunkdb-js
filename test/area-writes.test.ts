import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkPool, ChunkProtocolError, ChunkReturningDecodeError, ChunkVersionMismatchError, emptyChunk, expr } from "../src/index";
import { describeReply, startFakeServer, type FakeRequest } from "./fake-server";
import { array, bulk, helloWith, integer, map, NULL, unsignedFrame } from "./wire-fixtures";

async function served(t: TestContext, answer: (request: FakeRequest) => string, hello = helloWith("area_writes")) {
  const server = await startFakeServer((request) => {
    if (request.line === "HELLO 3") return hello;
    if (request.line === "DESCRIBE t") return describeReply("u8");
    return answer(request);
  });
  t.after(() => server.close());
  const client = new ChunkClient({ port: server.port, table: "t" });
  t.after(() => client.close());
  return { server, client, lines: () => server.requests.map(({ line }) => line).filter((line) => !/^(HELLO|DESCRIBE)/.test(line)) };
}
const nothing = map({ chunks: integer(0), blocks: integer(0), versions: array() });

test("area writes send every selector, WHERE, RETURNING and TAG and decode counts, versions and rows", async (t) => {
  const { server, client, lines } = await served(t, ({ line }) => line.includes("RETURNING NEW") || line.includes("RETURNING h")
    ? map({ chunks: integer(2), blocks: integer(2), versions: array(array(integer(-1), integer(0), integer(1n << 63n)), array(integer(0), integer(0), integer(1n << 63n))),
      rows: array(array(integer(-1), integer(0), integer(12)), array(integer(0), integer(0), integer(13))) })
    : nothing);
  const result = await client.setArea({ blocks: [[-1, 0], [1, 0]] }, { h: expr("h + $2"), id: 7 }, {
    where: { text: "h = $1" }, args: [{ column: "h", value: 10 }, { column: "h", value: 2 }], returning: { columns: ["h"] }, tag: Buffer.from("fill"),
  });
  assert.deepEqual(result, { chunks: 2n, blocks: 2n,
    versions: [{ cx: -1n, cy: 0n, version: 1n << 63n }, { cx: 0n, cy: 0n, version: 1n << 63n }],
    rows: [{ x: -1n, y: 0n, values: { h: 12 } }, { x: 0n, y: 0n, values: { h: 13 } }] });
  assert.deepEqual(server.requests.at(-1)!.frames, [unsignedFrame(10), unsignedFrame(2), unsignedFrame(7), Buffer.from("fill")]);
  assert.deepEqual(await client.setArea({ cx: 0, cy: 0, radius: 1 }, { h: 3 }, { where: { text: "NOT EXISTS" } }), { chunks: 0n, blocks: 0n, versions: [] });
  await client.deleteArea({ cx0: 0, cy0: 0, cx1: 1, cy1: 1 }, { where: { text: "h = $1", args: [{ column: "h", value: 3 }] } });
  const pool = new ChunkPool({ port: server.port, table: "t", maxConnections: 1 });
  t.after(() => pool.close());
  await pool.deleteArea({ blocks: [[0, 0], [3, 3]] });
  assert.deepEqual(lines(), [
    "SET BLOCKS -1 0 TO 1 0 IN t h = h + $2, id = $3 WHERE h = $1 RETURNING h TAG $4",
    "SET AREA AROUND 0 0 RADIUS 1 IN t h = $1 WHERE NOT EXISTS",
    "DELETE AREA 0 0 TO 1 1 FROM t WHERE h = $1",
    "DELETE BLOCKS 0 0 TO 3 3 FROM t",
  ]);
});

test("SET CHUNKS binds one form per chunk with its own guard and names the chunk that refused", async (t) => {
  let refuse = false;
  const { server, client, lines } = await served(t, () => refuse
    ? "-ERR VERSION_MISMATCH reason=if_absent chunk=-1,0 current=43 the chunk exists\r\n"
    : map({ chunks: integer(2), blocks: integer(1), versions: array(array(integer(-1), integer(0), integer(9)), array(integer(0), integer(0), integer(9))) }));
  const state = emptyChunk(await client.describe());
  const chunks = [{ chunk: [0, 0], state, ifVersion: 17n }, { chunk: [-1, 0], state, ifAbsent: true }, { chunk: [2, 0], state }] as const;
  assert.deepEqual((await client.setChunks(chunks, { tag: Buffer.from("x") })).versions?.map(({ cx, version }) => [cx, version]), [[-1n, 9n], [0n, 9n]]);
  const { frames } = server.requests.at(-1)!;
  assert.equal(frames.length, 4);
  await client.setChunks([{ chunk: [0, 0], form: frames[0]! }]);
  refuse = true;
  await assert.rejects(client.setChunks(chunks), (error: unknown) => error instanceof ChunkVersionMismatchError &&
    error.currentVersion === 43n && error.reason === "if_absent" && error.chunk?.join() === "-1,0");
  assert.deepEqual(lines().slice(0, 2), [
    "SET CHUNKS IN t (0 0 $1 IF VERSION 17), (-1 0 $2 IF ABSENT), (2 0 $3) TAG $4", "SET CHUNKS IN t (0 0 $1)"]);
  await assert.rejects(client.setChunks([]), ChunkProtocolError);
  await assert.rejects(client.setChunks([{ chunk: [0, 0, 0], state }]), /dimensionality/);
});

test("area writes inside a transaction have null versions and refuse guards", async (t) => {
  const staged = map({ chunks: integer(1), blocks: integer(1), versions: NULL });
  const { client, lines } = await served(t, ({ line }) => line === "BEGIN" || line === "ROLLBACK" ? "+OK\r\n" : line === "COMMIT" ? integer(5) : staged);
  const state = emptyChunk(await client.describe());
  assert.equal(await client.transaction(async (tx) => {
    assert.equal((await tx.setArea({ blocks: [[0, 0], [0, 0]] }, { h: 1 })).versions, null);
    assert.equal((await tx.deleteArea({ cx: 0, cy: 0, radius: 0 })).chunks, 1n);
    assert.equal((await tx.setChunks([{ chunk: [0, 0], state }])).versions, null);
    await assert.rejects(tx.setChunks([{ chunk: [0, 0], state, ifAbsent: true }]), /ifAbsent/);
  }), 5n);
  assert.equal(lines().length, 5);
});

test("area writes are refused before sending on an older server or with options they do not take", async (t) => {
  const older = await served(t, ({ line }) => { throw new Error(line); }, helloWith("returning"));
  const state = emptyChunk(await older.client.describe());
  await assert.rejects(older.client.setArea({ cx: 0, cy: 0, radius: 0 }, { h: 1 }), /does not support area_writes/);
  await assert.rejects(older.client.setChunks([{ chunk: [0, 0], state }]), /does not support area_writes/);
  const { client, lines } = await served(t, () => nothing);
  await assert.rejects(client.setArea({ cx: 0, cy: 0, radius: 0 }, { h: 1 }, { id: "a" } as object), /takes no id/);
  await assert.rejects(client.setArea({ chunk: [0, 0] } as never, { h: 1 }), /selects an area/);
  await assert.rejects(client.setArea({ cx: 0, cy: 0, radius: 0 }, {}), /at least one column/);
  await assert.rejects(client.deleteArea({ cx: 0, cy: 0, radius: 0 }, { returning: {} }), /returning\.old/);
  assert.deepEqual(lines(), []);
});

test("rows that cannot be decoded still report the committed version", async (t) => {
  const { client, lines } = await served(t, () => map({ chunks: integer(1), blocks: integer(1),
    versions: array(array(integer(0), integer(0), integer(8))), rows: array(array(integer(0), integer(0), bulk("x"))) }));
  await assert.rejects(client.setArea({ blocks: [[0, 0], [0, 0]] }, { h: 1 }, { returning: { columns: ["h"] } }),
    (error: unknown) => error instanceof ChunkReturningDecodeError && error.applied && error.version === 8n);
  assert.equal(lines().length, 1);
});
