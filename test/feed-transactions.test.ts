import test from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkProtocolError, ChunkSlotLostError, type ChunkWatch } from "../src/index";
import { describeReply, startFakeServer, watchPosition } from "./fake-server";
import { array, bulk, EPOCH, helloWith, integer, map, NULL, push } from "./wire-fixtures";

const OTHER = "f".repeat(32);
const tables = array(array(bulk("entities"), bulk(OTHER)), array(bulk("t"), bulk(EPOCH)));
const txnTables = [{ table: "entities", epoch: OTHER }, { table: "t", epoch: EPOCH }];
const commit = (kind: string, revision: number, ...rest: string[]) =>
  push(bulk(kind), bulk(EPOCH), integer(revision), integer(1), NULL, integer(1), ...rest);

async function events(kind: "watch" | "watchReplication", pushes: string[], features: string[] = ["messages", "replication_watch"]): Promise<unknown[]> {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith(...features);
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line.startsWith("WATCH")) return watchPosition(EPOCH, 0) + pushes.join("");
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  let watch: ChunkWatch | undefined;
  try {
    watch = await client[kind]("t");
    const seen: unknown[] = [];
    for (let i = 0; i < pushes.length; i++) seen.push((await watch.next()).value);
    return seen;
  } finally { await watch?.close(); await client.close(); await server.close(); }
}

test("change and chunks events carry the tables of a cross-table transaction, with and without messages", async () => {
  for (const features of [["messages"], []]) {
    const [change, chunks, plain] = await events("watch", [
      commit("change", 1, array(), NULL, integer(7), array(), array(), tables),
      commit("chunks", 2, array(array(integer(0), integer(0), integer(2), NULL)), bulk("tag"), integer(8), array(), tables),
      commit("change", 3, array(), NULL, NULL, array()),
    ], features) as Array<Record<string, unknown>>;
    assert.deepEqual([change.txn, change.txnTables], [7n, txnTables]);
    assert.deepEqual([chunks.txn, chunks.txnTables, chunks.tag], [8n, txnTables, Buffer.from("tag")]);
    assert.deepEqual([plain.txn, "txnTables" in plain], [null, false]);
  }
});

test("replication events keep the tag and transaction, and every push APPLY takes keeps its frame", async () => {
  const column = map({ id: integer(1), name: bulk("id"), type: bulk("u10"), null: "#f\r\n", required: "#t\r\n", default: NULL });
  const pushes = [
    push(bulk("schema"), map({ epoch: bulk(EPOCH), revision: integer(1), schema_version: integer(1), dims: integer(2), columns: array(column),
      chunk_columns: array(), checks: array(), step: array(), block_schema: bulk("b"), chunk_schema: bulk("c") })),
    commit("replication", 2, array(array(integer(0), integer(0), integer(2), bulk("form"), NULL)), bulk("tag"), integer(7), tables),
    commit("replication", 3, array(array(integer(0), integer(0), integer(3), bulk("form"), NULL)), bulk(""), NULL, NULL),
    push(bulk("collect"), bulk(EPOCH), integer(4), array(array(integer(0), integer(0), integer(3), integer(1)))),
    push(bulk("compact"), bulk(EPOCH), integer(5), integer(4)),
  ];
  const seen = await events("watchReplication", pushes) as Array<{ wire?: Buffer; tag?: Buffer; txn?: bigint; txnTables?: unknown }>;
  assert.deepEqual(seen.map(({ wire }) => wire?.toString()), pushes);
  assert.deepEqual([seen[1].tag, seen[1].txn, seen[1].txnTables], [Buffer.from("tag"), 7n, txnTables]);
  assert.deepEqual([seen[2].tag, seen[2].txn, "txnTables" in seen[2]], [Buffer.alloc(0), null, false]);
  await assert.rejects(events("watchReplication", [commit("replication", 2, array(), NULL, integer(7), NULL)]), ChunkProtocolError);
  await assert.rejects(events("watchReplication", [commit("replication", 2, array(), NULL, integer(7), array(array(bulk("x"), bulk(OTHER))))]), /does not list the watched table/);
});

test("APPLY takes maintenance pushes and APPLY GROUP several tables only where HELLO says so", async () => {
  const frame = (epoch: string) => Buffer.from(push(bulk("replication"), bulk(epoch), integer(2)));
  const compact = Buffer.from(push(bulk("compact"), bulk(EPOCH), integer(5), integer(4)));
  const run = async (features: string[], use: (client: ChunkClient) => Promise<void>) => {
    const server = await startFakeServer(({ line }) => line === "HELLO 3" ? helloWith(...features) : line.startsWith("APPLY") ? "+applied\r\n" : "+OK\r\n");
    const client = new ChunkClient({ port: server.port });
    try { await use(client); return server.requests.map(({ line }) => line).slice(1); }
    finally { await client.close(); await server.close(); }
  };
  assert.deepEqual(await run(["replication_apply_group"], async (client) => {
    assert.equal(await client.applyReplicationGroup([frame(EPOCH), frame(EPOCH)]), "applied");
    assert.equal(await client.applyReplication(frame(EPOCH)), "applied");
    await assert.rejects(client.applyReplicationGroup([frame(EPOCH), frame(OTHER)]), /replication_apply_tables/);
    await assert.rejects(client.applyReplication(compact), /replication_apply_maintenance/);
    await assert.rejects(client.applyReplicationGroup([]), ChunkProtocolError);
    await assert.rejects(client.addReplicationMember("d"), /quorum_failover/);
  }), ["APPLY GROUP $1 $2", "APPLY $1"]);
  assert.deepEqual(await run(["replication_apply_group", "replication_apply_tables", "replication_apply_maintenance", "quorum_failover"], async (client) => {
    assert.equal(await client.applyReplicationGroup([frame(EPOCH), frame(OTHER)]), "applied");
    assert.equal(await client.applyReplication(compact), "applied");
    await client.addReplicationMember("d");
    await client.removeReplicationMember("member-c");
    await assert.rejects(client.addReplicationMember("d' OR"), ChunkProtocolError);
  }), ["APPLY GROUP $1 $2", "APPLY $1", "ALTER REPLICATION GROUP ADD MEMBER 'd'", "ALTER REPLICATION GROUP REMOVE MEMBER 'member-c'"]);
});

test("RESTORE TABLE sends ALLOW SPLIT and returns the split transactions", async () => {
  const restored = { table: bulk("t"), epoch: bulk(EPOCH), parent_epoch: bulk(OTHER), fork_revision: integer(1), files: integer(1), bytes: integer(1) };
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? helloWith() :
    map(line.endsWith("ALLOW SPLIT") ? { ...restored, split_transactions: array(integer(7), integer(9)) } : restored));
  const client = new ChunkClient({ port: server.port });
  try {
    assert.deepEqual((await client.restoreTable("t", "daily", { as: "copy", allowSplit: true })).splitTransactions, [7n, 9n]);
    assert.equal("splitTransactions" in await client.restoreTable("t", "daily"), false);
    assert.deepEqual(server.requests.slice(1).map(({ line }) => line), ["RESTORE TABLE t FROM 'daily' AS copy ALLOW SPLIT", "RESTORE TABLE t FROM 'daily'"]);
  } finally { await client.close(); await server.close(); }
});

test("a dropped slot is reported when a watch opens and when it ends", () => {
  for (const message of ["reason=slot_dropped the slot was dropped", "reason=slot_watch_failed slot_reason=slot_dropped the slot was dropped"]) {
    assert.equal(new ChunkSlotLostError("SLOT_LOST", message, { phase: "response" }).slotReason, "slot_dropped");
  }
});

test("a group with synchronous writes reports its mode, durable positions and member progress", async () => {
  const own = "1".repeat(32), other = "2".repeat(32), fresh = "3".repeat(32);
  const show = map({ state: bulk("bootstrapped"), group_id: bulk(EPOCH), member_id: bulk("a"), identity: bulk(own), genesis: bulk("b".repeat(64)), configuration_index: integer(6),
    writes_fenced: "#f\r\n", elections_fenced: "#f\r\n", term: integer(2), role: bulk("leader"), leader_id: bulk("a"), leader_endpoint: bulk("chunks://a.example:4242/"),
    mode: bulk("synchronous"), durable_index: integer(9), applied_durable_index: integer(8),
    progress: array(map({ member_id: bulk("b"), identity: bulk(other), connected: "#f\r\n", matched_index: integer(7), applied_index: integer(5), needs_snapshot: "#t\r\n" }),
      map({ member_id: bulk("b"), identity: bulk(fresh), connected: "#t\r\n", matched_index: integer(9), applied_index: integer(8), needs_snapshot: "#f\r\n" })),
    failures_tolerated: integer(0), voted_for: bulk(other),
    voters: array(map({ member_id: bulk("a"), identity: bulk(own), endpoint: bulk("chunks://a.example:4242/") })) });
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? helloWith("quorum_failover") : show);
  const client = new ChunkClient({ port: server.port });
  try {
    const group = await client.showReplicationGroup();
    assert.ok(group.state === "bootstrapped");
    assert.deepEqual([group.mode, group.durableIndex, group.appliedDurableIndex, group.failuresTolerated, group.votedFor], ["synchronous", 9n, 8n, 0, other]);
    assert.deepEqual(group.progress, [
      { memberId: "b", identity: other, connected: false, matchedIndex: 7n, appliedIndex: 5n, needsSnapshot: true },
      { memberId: "b", identity: fresh, connected: true, matchedIndex: 9n, appliedIndex: 8n, needsSnapshot: false },
    ]);
  } finally { await client.close(); await server.close(); }
});
