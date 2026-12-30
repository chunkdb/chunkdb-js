import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ChunkInvalidArgumentError, ChunkVersionMismatchError, connectUri, emptyChunk, expr, type ChunkChangeEvent, type ChunkWatch } from "../src/index";
import { startServer } from "./server-harness";

async function change(watch: ChunkWatch): Promise<ChunkChangeEvent> {
  while (true) {
    const { value } = await watch.next();
    if (value?.kind === "change") return value;
    assert.notEqual(value?.kind, "resync");
  }
}

test("area writes, request IDs and cross-table transactions against the server", { timeout: 30000 }, async (t) => {
  const server = await startServer();
  const client = await connectUri(`${server.uri}terrain`);
  try {
    const features = client.serverInfo()?.features ?? [];
    const missing = ["area_writes", "request_ids", "feed_transactions"].filter((name) => !features.includes(name));
    if (missing.length > 0) return t.skip(`the server does not advertise ${missing.join(", ")}`);
    const columns = [{ name: "h", type: "u16" }];
    await client.createTable("terrain", { columns, chunk: { width: 4, height: 4 } });
    await client.createTable("entities", { columns, chunk: { width: 4, height: 4 } });

    const filled = await client.setArea({ blocks: [[-1, 0], [1, 0]] }, { h: 10 }, { where: { text: "NOT EXISTS" } });
    assert.deepEqual([filled.chunks, filled.blocks, filled.versions?.map(({ cx, cy }) => [cx, cy])], [2n, 3n, [[-1n, 0n], [0n, 0n]]]);
    const raised = await client.setArea({ cx: 0, cy: 0, radius: 1 }, { h: expr("h + $2") }, {
      where: { text: "h = $1" }, args: [{ column: "h", value: 10 }, { column: "h", value: 2 }], returning: { columns: ["h"] } });
    assert.deepEqual(raised.rows, [-1n, 0n, 1n].map((x) => ({ x, y: 0n, values: { h: 12 } })));
    const deleted = await client.deleteArea({ blocks: [[0, 0], [1, 0]] }, { returning: { old: true } });
    assert.equal(deleted.rows?.length, 2);
    const state = emptyChunk(await client.describe());
    await assert.rejects(client.setChunks([{ chunk: [5, 5], state }, { chunk: [-1, 0], state, ifAbsent: true }]),
      (error: unknown) => error instanceof ChunkVersionMismatchError && error.chunk?.join() === "-1,0");

    if (features.includes("area_copy")) {
      await client.createTable("plans", { columns, chunk: { width: 2, height: 2 } });
      await client.createTable("built", { columns: [{ name: "owner", type: "u8", default: 3 }, ...columns], chunk: { width: 4, height: 4 } });
      await client.setBlock(0, 0, { h: 1 }, { table: "plans" });
      await client.setBlock(1, 0, { h: 500 }, { table: "plans" });
      const copied = await client.copyArea({ blocks: [[0, 0], [2, 0]] }, [-5, 6], { from: "plans", into: "built", clearAbsent: true,
        where: { text: "h > $1", args: [{ column: "h", value: 300 }] }, returning: {}, tag: Buffer.from("plan") });
      assert.deepEqual([copied.chunks, copied.blocks, copied.rows], [1n, 1n, [{ x: -4n, y: 6n, values: { owner: 3, h: 500 } }]]);
      await assert.rejects(client.copyArea({ cx: 0, cy: 0, radius: 0 }, [0, 0], { from: "built", into: "plans" }),
        (error: unknown) => error instanceof ChunkInvalidArgumentError && error.reason === "incompatible_columns");
      await client.transaction(async (tx) => {
        const moved = await tx.moveArea({ cx: 0, cy: 0, radius: 0 }, [1, 0], { table: "plans" });
        assert.deepEqual([moved.blocks, moved.versions], [3n, null]);
      });
      assert.deepEqual(await client.getBlock(2, 0, { table: "plans" }), { h: 500 });
    }

    const id = randomUUID();
    const version = await client.setBlock(9, 9, { h: 1 }, { id, idRetries: 2 });
    assert.equal(await client.setBlock(9, 9, { h: 1 }, { id }), version);
    assert.deepEqual((await client.showCommit(id))?.versions, { terrain: version });
    await assert.rejects(client.setBlock(9, 9, { h: 2 }, { id }), (error: unknown) => error instanceof ChunkInvalidArgumentError && error.reason === "id_reused");
    assert.deepEqual(await client.setBlockReturning(9, 9, { h: 3 }, { id: "rows" }).then(({ rows }) => rows), [{ x: 9n, y: 9n, values: { h: 3 } }]);
    assert.equal((await client.setBlockReturning(9, 9, { h: 3 }, { id: "rows" })).repeated, true);

    const watch = await client.watch("entities");
    try {
      const commit = await client.transactionWithResult(async (tx) => {
        await tx.setBlock(0, 0, { h: 1 });
        await tx.setArea({ blocks: [[0, 0], [1, 0]] }, { h: 2 }, { table: "entities", where: { text: "NOT EXISTS" } });
      }, { id: randomUUID(), tag: Buffer.from("both") });
      assert.deepEqual(Object.keys(commit?.versions ?? {}).sort(), ["entities", "terrain"]);
      const event = await change(watch);
      assert.equal(event.txn, commit?.txn);
      assert.deepEqual(event.txnTables?.map(({ table }) => table), ["entities", "terrain"]);
      assert.deepEqual(event.tag, Buffer.from("both"));
    } finally { await watch.close(); }
    const single = await client.transactionWithResult((tx) => tx.setBlock(1, 1, { h: 1 }));
    assert.equal(single?.txn, null);
    assert.equal(typeof single?.version, "bigint");
  } finally { await client.close(); await server.stop(); }
});
