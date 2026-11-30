import test from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkPool, ChunkProtocolError } from "../src/index";
import { describeReply, startFakeServer, watchPosition } from "./fake-server";
import { array, bulk, EPOCH, extendMap, helloWith, integer, map, NULL, push } from "./wire-fixtures";

const definition = { name: "by_h", column: "h", prefix: null, state: "ready" };
const indexes = array(map({ name: bulk("by_h"), column: bulk("h"), prefix: NULL, state: bulk("ready"), future: "#t\r\n" }));

test("CREATE INDEX and DROP INDEX invalidate typed and raw pooled schema caches", async () => {
  let indexed = false;
  let descriptions = 0;
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case "HELLO 3": return helloWith("secondary_indexes", "unknown_feature");
      case "CREATE INDEX IF NOT EXISTS by_h ON t (h)": indexed = true; return "+OK\r\n";
      case "DROP INDEX IF EXISTS by_h ON t": indexed = false; return "+OK\r\n";
      case "DESCRIBE t":
        descriptions += 1;
        return indexed ? extendMap(describeReply("u8"), { indexes, future: array() }) : describeReply("u8");
      case "GET BLOCK 0 0 FROM t COLUMNS id, h": return array(integer(3), integer(7));
      default: throw new Error(line);
    }
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  const pool = new ChunkPool({ port: server.port, table: "t", maxConnections: 1 });
  try {
    await client.createIndex("t", "by_h", "h", { ifNotExists: true });
    assert.deepEqual(client.serverInfo()?.features, ["secondary_indexes", "unknown_feature"]);
    assert.deepEqual((await client.describe()).indexes, [definition]);
    await client.dropIndex("t", "by_h", { ifExists: true });
    assert.equal((await client.describe()).indexes, undefined);

    assert.deepEqual(await pool.getBlock(0, 0), { id: 3, h: 7 });
    const before = descriptions;
    await pool.createIndex("t", "by_h", "h", { ifNotExists: true });
    await pool.getBlock(0, 0);
    assert.equal(descriptions, before + 1);
    const drop = "DROP INDEX IF EXISTS by_h ON t";
    await assert.rejects(pool.withClient((leased) => leased.execute(drop)), /schema changes require/);
    await pool.execute(drop);
    await pool.getBlock(0, 0);
    assert.equal(descriptions, before + 2);
    await assert.rejects(client.createIndex("t", "x".repeat(64), "h"), ChunkProtocolError);
  } finally { await client.close(); await pool.close(); await server.close(); }
});

test("catalog table alterations expose added and removed index definitions", async () => {
  const event = (revision: number, data: string) => push(bulk("catalog"), bulk(EPOCH), integer(revision), integer(0), NULL,
    array(map({ kind: bulk("table"), action: bulk("alter"), name: bulk("t"), table: NULL, data })),
    NULL, "#f\r\n");
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("secondary_indexes", "catalog_revision");
    if (line === "WATCH CATALOG") return watchPosition(EPOCH, 1) +
      event(2, extendMap(describeReply("u8"), { indexes })) + event(3, describeReply("u8"));
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watchCatalog();
    try {
      const added = (await watch.next()).value;
      assert.equal(added.kind, "catalog");
      assert.equal(added.events[0].action, "alter");
      assert.equal(added.events[0].data.type, "map");
      assert.deepEqual(added.events[0].indexes, [definition]);
      const dropped = (await watch.next()).value;
      assert.equal(dropped.kind, "catalog");
      assert.equal(dropped.events[0].indexes, undefined);
    } finally { await watch.close(); }
  } finally { await client.close(); await server.close(); }
});
