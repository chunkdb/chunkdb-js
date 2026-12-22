import type { Socket } from "node:net";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkConditionFailedError, ChunkConnectionError, ChunkInternalError, ChunkInvalidArgumentError, ChunkOutcomeUnknownError, ChunkPool, ChunkProtocolError, type ChunkClientOptions } from "../src/index";
import { describeReply, startFakeServer, type FakeRequest } from "./fake-server";
import { array, bulk, extendMap, helloWith, integer, map, NULL, unsignedFrame } from "./wire-fixtures";

const LOST = Symbol("lost");
type Answer = (request: FakeRequest, attempt: number) => string | typeof LOST;
const unknown = "-ERR OUTCOME_UNKNOWN stage=transaction_commit_sync reason=outcome_unknown restart the writer\r\n";

// `answer` gets every statement but the login and DESCRIBE, numbered from 1.
async function served(t: TestContext, answer: Answer, options: ChunkClientOptions = {}, limits: Record<string, string> = {}) {
  let attempt = 0;
  const server = await startFakeServer((request, socket: Socket) => {
    if (request.line === "HELLO 3") return extendMap(helloWith("request_ids", "returning"), { limits: map(limits) });
    if (request.line === "DESCRIBE t") return describeReply("u8");
    const reply = answer(request, ++attempt);
    if (reply !== LOST) return reply;
    socket.destroy();
    return null;
  });
  t.after(() => server.close());
  const client = new ChunkClient({ port: server.port, table: "t", ...options });
  t.after(() => client.close());
  const sent = () => server.requests.filter(({ line }) => !/^(HELLO|DESCRIBE)/.test(line));
  return { server, client, sent, lines: () => sent().map(({ line }) => line) };
}

test("ID is the final clause of each write and HELLO reports the ID limits", async (t) => {
  const { client, sent } = await served(t, () => integer(4), {}, { request_id_window_ms: integer(600000), request_id_max_bytes: integer((1n << 64n) - 1n) });
  assert.equal(await client.setBlock(0, 0, { h: 1 }, { tag: Buffer.from("t"), id: "one" }), 4n);
  assert.equal(await client.deleteBlock(0, 0, { id: Buffer.from([0, 255]) }), 4n);
  assert.equal(await client.setChunkBlocks([0, 0], [{ kind: "delete", point: [0, 0] }], { id: "three", ifAbsent: true }), 4n);
  assert.deepEqual(sent().map(({ line, frames }) => [line, frames.at(-1)]), [
    ["SET BLOCK 0 0 IN t h = $1 TAG $2 ID $3", Buffer.from("one")],
    ["DELETE BLOCK 0 0 FROM t ID $1", Buffer.from([0, 255])],
    ["SET CHUNK 0 0 IN t BLOCKS (DELETE 0 0) IF ABSENT ID $1", Buffer.from("three")],
  ]);
  assert.equal(client.serverInfo()?.limits?.request_id_window_ms, 600000);
  assert.equal(client.serverInfo()?.limits?.request_id_max_bytes, Number.MAX_SAFE_INTEGER);
});

test("a write with an ID is not repeated unless idRetries asks for it", async (t) => {
  const { client, lines } = await served(t, () => LOST);
  await assert.rejects(client.setBlock(0, 0, { h: 1 }, { id: "a" }), (error: unknown) => error instanceof ChunkConnectionError && error.retryClass === "unknown_outcome");
  assert.equal(lines().length, 1);
});

test("idRetries sends the same bytes again after a lost reply and after OUTCOME_UNKNOWN", async (t) => {
  const { server, client, sent } = await served(t, (_, attempt) => attempt === 1 ? LOST : attempt === 2 ? unknown : integer(6));
  assert.equal(await client.setBlock(0, 0, { h: 1 }, { id: "a", idRetries: 3 }), 6n);
  assert.equal(server.connections, 2);
  assert.equal(sent().length, 3);
  for (const request of sent()) assert.deepEqual(request, { line: "SET BLOCK 0 0 IN t h = $1 ID $2", frames: [unsignedFrame(1), Buffer.from("a")] });
});

test("a repeat with RETURNING has no rows and says so", async (t) => {
  const { client } = await served(t, (_, attempt) => attempt === 1 ? LOST : map({ applied: "#t\r\n", version: integer(6), rows: NULL }));
  assert.deepEqual(await client.setBlockReturning(0, 0, { h: 1 }, { id: "a", idRetries: 1 }), { applied: true, version: 6n, rows: [], repeated: true });
});

test("repeats keep the outcome unknown until the server settles it", async (t) => {
  await t.test("retries run out", async (t) => {
    const { client, lines } = await served(t, () => unknown);
    await assert.rejects(client.deleteBlock(0, 0, { id: "a", idRetries: 1 }), ChunkOutcomeUnknownError);
    assert.equal(lines().length, 2);
  });
  await t.test("another refusal does not hide the first attempt", async (t) => {
    const { client, lines } = await served(t, (_, attempt) => attempt === 1 ? LOST : "-ERR PERMISSION_DENIED right=WRITE table=t no\r\n");
    await assert.rejects(client.deleteBlock(0, 0, { id: "a", idRetries: 5 }), (error: unknown) =>
      error instanceof ChunkConnectionError && error.retryClass === "unknown_outcome" && error.code === "PERMISSION_DENIED");
    assert.equal(lines().length, 2);
  });
  await t.test("a refused condition shows that the first attempt did not apply", async (t) => {
    const { client } = await served(t, (_, attempt) => attempt === 1 ? LOST : "-ERR CONDITION_FAILED current=3 no\r\n");
    await assert.rejects(client.deleteBlock(0, 0, { condition: "h = 1", id: "a", idRetries: 5 }), ChunkConditionFailedError);
  });
  await t.test("the ID window bounds the repeats", async (t) => {
    const { client, lines } = await served(t, () => LOST, {}, { request_id_window_ms: integer(40) });
    await assert.rejects(client.deleteBlock(0, 0, { id: "a", idRetries: 5 }), (error: unknown) => error instanceof ChunkConnectionError && error.retryClass === "unknown_outcome");
    assert.equal(lines().length, 1);
  });
});

test("a first refusal is never repeated and keeps its reason", async (t) => {
  for (const [reply, type, reason] of [
    ["-ERR INVALID_ARGUMENT reason=id_reused another request\r\n", ChunkInvalidArgumentError, "id_reused"],
    ["-ERR INTERNAL reason=transaction_recovery restart\r\n", ChunkInternalError, "transaction_recovery"],
  ] as const) {
    const { client, lines } = await served(t, () => reply);
    await assert.rejects(client.deleteBlock(0, 0, { id: "a", idRetries: 5 }), (error: unknown) => error instanceof type && error.reason === reason);
    assert.equal(lines().length, 1);
  }
});

test("ID options are checked before anything is sent", async (t) => {
  const { client, server } = await served(t, () => integer(1));
  for (const options of [{ id: "" }, { id: "x".repeat(65) }, { id: 5 as never }, { idRetries: 1 }, { id: "a", idRetries: -1 }, { id: "a", idRetries: 0.5 }]) {
    await assert.rejects(client.deleteBlock(0, 0, options), ChunkProtocolError);
    await assert.rejects(client.transaction(() => {}, options), ChunkProtocolError);
  }
  await assert.rejects(client.transaction(() => {}, { id: "a", readOnly: true }), /READ ONLY/);
  await assert.rejects(client.showCommit(""), ChunkProtocolError);
  const several = new ChunkClient({ addresses: [{ host: "127.0.0.1", port: 1 }, { host: "127.0.0.1", port: 2 }], table: "t" });
  t.after(() => several.close());
  await assert.rejects(several.deleteBlock(0, 0, { id: "a", idRetries: 1 }), /single address or a managed group/);
  assert.equal(server.requests.length, 0);
  const older = await startFakeServer(({ line }) => { if (line === "HELLO 3") return helloWith("returning"); throw new Error(line); });
  t.after(() => older.close());
  const old = new ChunkClient({ port: older.port, table: "t" });
  t.after(() => old.close());
  await assert.rejects(old.deleteBlock(0, 0, { id: "a" }), /does not support request_ids/);
  await assert.rejects(old.showCommit("a"), /does not support request_ids/);
  await assert.rejects(old.transaction(() => {}, { id: "a" }), /does not support request_ids/);
});

const committed = (versions: Record<string, string>) => map({ txn: integer(7), versions: map(versions) });

test("COMMIT resolves the map of several tables, one revision and null", async (t) => {
  let commit = "";
  const { client, server } = await served(t, ({ line }) => line === "COMMIT" ? commit : line === "BEGIN" ? "+OK\r\n" : NULL);
  const write = (c: ChunkClient | ChunkPool) => c.transactionWithResult((tx) => tx.deleteBlock(0, 0));
  commit = committed({ terrain: integer(42), entities: integer(15), signs: NULL });
  assert.deepEqual(await write(client), { version: null, txn: 7n, versions: { terrain: 42n, entities: 15n, signs: null } });
  assert.equal(await client.transaction((tx) => tx.deleteBlock(0, 0)), 42n);
  const pool = new ChunkPool({ port: server.port, table: "t", maxConnections: 1 });
  t.after(() => pool.close());
  assert.equal((await write(pool))?.txn, 7n);
  commit = committed({ t: integer(3) });
  assert.deepEqual(await write(client), { version: 3n, txn: 7n, versions: { t: 3n } });
  commit = integer(9);
  assert.deepEqual(await write(client), { version: 9n, txn: null, versions: null });
  commit = NULL;
  assert.equal(await write(client), null);
  assert.equal(await client.transaction(() => {}), null);
});

test("SHOW COMMIT decodes a known commit and null", async (t) => {
  const { client, sent } = await served(t, (_, attempt) => attempt === 1 ? map({ txn: integer(7), versions: map({ t: NULL }), durability: bulk("synced") }) : NULL);
  assert.deepEqual(await client.showCommit("a"), { txn: 7n, versions: { t: null }, durability: "synced" });
  assert.equal(await client.showCommit("b"), null);
  assert.deepEqual(sent()[0], { line: "SHOW COMMIT $1", frames: [Buffer.from("a")] });
});

test("a transaction with an ID looks its result up after a lost COMMIT", async (t) => {
  let runs = 0;
  const { client, lines } = await served(t, ({ line }, attempt) => line.startsWith("BEGIN") ? "+OK\r\n" : line === "COMMIT" ? LOST :
    line.startsWith("SHOW COMMIT") ? attempt === 4 ? unknown : map({ txn: integer(7), versions: map({ t: integer(5) }), durability: bulk("synced") }) : NULL);
  assert.deepEqual(await client.transactionWithResult(async (tx) => { runs++; await tx.deleteBlock(0, 0); }, { tag: Buffer.from("x"), id: "a", idRetries: 3 }),
    { version: 5n, txn: 7n, versions: { t: 5n } });
  assert.equal(runs, 1);
  assert.deepEqual(lines(), ["BEGIN TAG $1 ID $2", "DELETE BLOCK 0 0 FROM t", "COMMIT", "SHOW COMMIT $1", "SHOW COMMIT $1"]);
});

test("a transaction whose ID has no commit runs again on fresh reads", async (t) => {
  let commits = 0, reads = 0;
  const { client, sent } = await served(t, ({ line }) => line.startsWith("BEGIN") ? "+OK\r\n" : line === "COMMIT" ? ++commits === 1 ? LOST : committed({ t: integer(5) }) :
    line.startsWith("SHOW COMMIT") ? NULL : line.startsWith("GET BLOCK") ? array(integer(1), integer(++reads * 10)) : NULL);
  assert.equal(await client.transaction(async (tx) => {
    const row = await tx.getBlock(0, 0);
    await tx.setBlock(0, 0, { h: Number(row?.h) + 1 });
  }, { id: "a", idRetries: 1 }), 5n);
  assert.deepEqual(sent().filter(({ line }) => line.startsWith("SET")).map(({ frames }) => frames[0]), [unsignedFrame(11), unsignedFrame(21)]);
});

test("a transaction finds the earlier COMMIT that arrived after its lookup", async (t) => {
  let commits = 0, lookups = 0;
  const { client } = await served(t, ({ line }) => line.startsWith("BEGIN") || line === "ROLLBACK" ? "+OK\r\n" :
    line === "COMMIT" ? ++commits === 1 ? LOST : "-ERR INVALID_ARGUMENT reason=id_reused other\r\n" :
    line.startsWith("SHOW COMMIT") ? ++lookups === 1 ? NULL : map({ txn: integer(7), versions: map({ t: integer(5) }), durability: bulk("synced") }) : NULL);
  assert.equal(await client.transaction((tx) => tx.deleteBlock(0, 0), { id: "a", idRetries: 3 }), 5n);
  assert.equal(commits, 2);
});

test("a transaction does not look anything up without idRetries or for an error of its callback", async (t) => {
  const { client, lines } = await served(t, ({ line }) => line.startsWith("BEGIN") || line === "ROLLBACK" ? "+OK\r\n" : line === "COMMIT" ? unknown : NULL);
  await assert.rejects(client.transaction((tx) => tx.deleteBlock(0, 0), { id: "a" }), ChunkOutcomeUnknownError);
  const foreign = new ChunkConnectionError("another client", { phase: "response", retryClass: "unknown_outcome" });
  await assert.rejects(client.transaction(() => { throw foreign; }, { id: "a", idRetries: 3 }), (error: unknown) => error === foreign);
  await assert.rejects(client.transaction((tx) => tx.setBlock(0, 0, { h: 1 }, { id: "b" } as object), { id: "a" }), /inside a transaction/);
  assert.ok(!lines().some((line) => line.startsWith("SHOW COMMIT")));
});
