import test from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkOutcomeUnknownError, ChunkPool, ChunkProtocolError } from "../src/index";
import { describeReply, startFakeServer } from "./fake-server";
import { array, bulk, EPOCH, extendMap, helloWith, integer, map } from "./wire-fixtures";

const successor = "11111111111111111111111111111111";
const fork = 18446744073709551615n;

test("PROMOTE TABLE returns the new lineage and invalidates the old cached schema", async () => {
  let epoch = EPOCH;
  let descriptions = 0;
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("failover", "table_lineage");
    if (line === "DESCRIBE t") {
      descriptions += 1;
      return extendMap(describeReply("u8"), { epoch: bulk(epoch) });
    }
    if (line === "GET BLOCK 0 0 FROM t COLUMNS id, h") return array(integer(1), integer(2));
    if (line === "PROMOTE TABLE t") {
      epoch = successor;
      return map({ table: bulk("t"), epoch: bulk(epoch), parent_epoch: bulk(EPOCH), fork_revision: integer(fork), future: array() });
    }
    throw new Error(line);
  });
  const pool = new ChunkPool({ port: server.port, table: "t", maxConnections: 1 });
  try {
    assert.equal((await pool.describe()).epoch, EPOCH);
    await pool.getBlock(0, 0);
    assert.equal(descriptions, 1);
    await assert.rejects(pool.withClient((client) => client.execute("PROMOTE TABLE t")), /schema changes require/);
    assert.deepEqual(await pool.promoteTable("t"), { table: "t", epoch: successor, parentEpoch: EPOCH, forkRevision: fork });
    await pool.getBlock(0, 0);
    assert.equal(descriptions, 2);
    assert.equal((await pool.describe()).epoch, successor);
  } finally { await pool.close(); await server.close(); }
});

test("uncertain promotion exposes the recovery stage to the caller", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("failover");
    if (line === "PROMOTE TABLE t") return "-ERR OUTCOME_UNKNOWN reason=outcome_unknown stage=table_promotion table=t publication uncertain\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    await assert.rejects(client.promoteTable("t"), (error: unknown) =>
      error instanceof ChunkOutcomeUnknownError && error.command === "PROMOTE TABLE" &&
      error.stage === "table_promotion" && error.table === "t");
  } finally { await client.close(); await server.close(); }
});

test("promotion on a discovery target fails before selecting a server", async () => {
  const client = new ChunkClient({ addresses: [{ host: "127.0.0.1", port: 1 }, { host: "127.0.0.1", port: 2 }], table: "t" });
  try {
    await assert.rejects(client.promoteTable("t"), ChunkProtocolError);
    await assert.rejects(client.execute("PROMOTE TABLE t"), /single-address/);
    assert.equal(client.serverInfo(), null);
  } finally { await client.close(); }
});
