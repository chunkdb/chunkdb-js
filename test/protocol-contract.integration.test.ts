import test from "node:test";
import assert from "node:assert/strict";
import { ChunkConnectionError, ChunkKilledError, ChunkProtocolError, ChunkSlotBusyError, connectUri, type ChunkClient, type ChunkWatch, type ChunkWatchEvent } from "../src/index";
import { mapOf } from "../src/schema";
import { startServer } from "./server-harness";

async function eventOf(watch: ChunkWatch, kind: ChunkWatchEvent["kind"]): Promise<ChunkWatchEvent> {
  while (true) {
    const next = await watch.next();
    if (next.done) throw new Error(`watch ended before ${kind}`);
    if (next.value.kind === "resync") throw new Error("foundation stream unexpectedly requires a state rebuild");
    if (next.value.kind === kind) return next.value;
  }
}

test("APPLY CATALOG seeds a version-two follower from the primary's schema history", { timeout: 25000 }, async () => {
  const sourceServer = await startServer();
  let receiverServer: Awaited<ReturnType<typeof startServer>> | undefined;
  let source: ChunkClient | undefined, receiver: ChunkClient | undefined, watch: ChunkWatch | undefined;
  try {
    receiverServer = await startServer();
    source = await connectUri(sourceServer.uri, { table: "catalog_seed" });
    receiver = await connectUri(receiverServer.uri, { table: "catalog_seed" });
    await source.createTable("catalog_seed", {
      columns: [{ name: "n", type: "u8" }],
      chunkColumns: [{ name: "zone", type: "u8", default: 7 }],
      chunk: { width: 2, height: 2 },
    });
    await source.alterTable("catalog_seed", { kind: "addColumn", column: { name: "label", type: "text(8)", nullable: true } });
    for (const feature of ["catalog_revision", "catalog_apply", "feed_slots"]) await receiver.enableFeature(feature);
    await receiver.grant("REPLICATION", "*", receiverServer.user);
    assert.equal(await receiver.showAppliedCatalog(), null);

    watch = await source.watchCatalog();
    const event = await eventOf(watch, "catalog");
    assert.equal(event.kind, "catalog");
    assert.equal(event.marker, "snapshot");
    assert.equal(event.whole, true);
    const record = event.events.find(({ kind, name, table }) => kind === "table" && (name === "catalog_seed" || table === "catalog_seed"));
    assert.ok(record?.tableSchema);
    assert.equal(record.tableSchema.version, 2);
    assert.ok(record.blockSchema?.length);
    assert.ok(record.chunkSchema?.length);
    assert.ok(event.wire);
    assert.deepEqual(await receiver.applyCatalog(event.wire), event.position);
    assert.deepEqual(await receiver.showAppliedCatalog(), event.position);
    const follower = await receiver.describe();
    assert.equal(follower.options.follower, true);
    assert.equal(follower.epoch, record.tableSchema.epoch);
    assert.equal(follower.version, 2);
    assert.deepEqual(follower.columns.map(({ name }) => name), ["n", "label"]);
    assert.deepEqual(follower.chunkColumns?.map(({ name }) => name), ["zone"]);
  } finally {
    await watch?.close();
    await source?.close();
    await receiver?.close();
    await receiverServer?.stop();
    await sourceServer.stop();
  }
});

for (const tls of [false, true]) {
  test(`foundation: ${tls ? "TLS" : "plain"} HELLO, structured errors, read metadata and explicit features`, { timeout: 20000 }, async () => {
    const server = await startServer({ tls });
    const defaultTag = Buffer.from([0, 13, 10, 255]);
    const client = await connectUri(server.uri, { tlsInsecure: tls, table: "foundation",
      helloOptions: { client_name: "foundation-client", statement_timeout_ms: 500, default_tag: defaultTag, future_option: true } });
    try {
      const info = client.serverInfo()!;
      assert.ok(info.connectionId! > 0n);
      for (const feature of ["read_metadata", "statement_timeout", "write_tags", "secondary_indexes", "watch_channel",
        "replication_watch", "slot_members", "slot_partitions", "messages", "failover"]) {
        assert.ok(info.features?.includes(feature), `HELLO is missing ${feature}`);
      }
      assert.equal(info.options!.client_name, "foundation-client");
      assert.equal(info.options!.statement_timeout_ms, 500);
      assert.deepEqual(info.options!.default_tag, defaultTag);
      assert.equal(info.notApplied?.default_tag, undefined);
      assert.deepEqual(info.notApplied?.future_option, { reason: "unknown_option" });
      assert.equal(info.limits!.txn_max_written_chunks, 1024);
      assert.equal(info.limits!.txn_max_read_chunks, 8192);
      await assert.rejects(client.execute("HELLO 3"), { serverCode: "PROTOCOL", reason: "protocol" });
      assert.equal(await client.ping(), "PONG");
      assert.equal(client.serverInfo()?.connectionId, info.connectionId);
      await client.createTable("foundation", { columns: [{ name: "n", type: "u64" }], chunk: { width: 4, height: 4 } });
      const schema = await client.describe();
      assert.match(schema.epoch!, /^[0-9a-f]{32}$/); assert.equal(schema.dims, 2); assert.deepEqual(schema.chunkColumns, []);
      assert.deepEqual(await client.getBlockWithMetadata(0, 0), { version: null, schemaVersion: BigInt(schema.version), row: null });
      const committed = await client.setBlock(0, 0, { n: (1n << 64n) - 1n });
      assert.deepEqual(await client.getBlockWithMetadata(0, 0), { version: committed, schemaVersion: BigInt(schema.version), row: { n: (1n << 64n) - 1n } });
      const current = await client.describe(); assert.ok(current.revision! >= committed);
      for (const suffix of ["WITH VERSION", "WITH SCHEMA", "WITH SCHEMA WITH VERSION"]) {
        const reply = await client.execute(`GET BLOCK 0 0 FROM foundation ${suffix}`);
        assert.equal(reply.type, "array"); assert.equal(reply.items.length, suffix.includes("WITH SCHEMA WITH VERSION") ? 3 : 2);
      }
      await client.transaction(async (tx) => {
        assert.equal((await tx.getBlockWithMetadata(0, 0)).version, committed);
        await tx.setBlock(0, 0, { n: 7n });
        assert.deepEqual(await tx.getBlockWithMetadata(0, 0), { version: null, schemaVersion: BigInt(schema.version), row: { n: 7n } });
      });
      assert.equal((await client.getAreaWithSchema({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 })).entries.length, 1);
      assert.equal((await client.getAreaRawWithSchema({ cx0: 1, cy0: 1, cx1: 1, cy1: 1 })).entries.length, 0);
      const [first, failed, last] = await Promise.allSettled([client.ping(), client.execute("UNKNOWN FOUNDATION $1", [Buffer.from("discard")]), client.ping()]);
      assert.equal(first.status, "fulfilled"); assert.equal(last.status, "fulfilled");
      assert.equal(failed.status, "rejected"); assert.equal(failed.reason.serverCode, "UNKNOWN_COMMAND");
      assert.equal(failed.reason.reason, "unknown_command"); assert.equal(failed.reason.retryClass, "fatal");
      await client.enableFeature("feed_slots");
      const status = await client.showStatus();
      assert.ok(status.directory.enabled.includes("feed_slots")); assert.equal(typeof status.directory.incompat, "bigint");
      assert.equal(status.activationPending, false); assert.ok(status.tables.some(({ name }) => name === "foundation"));
    } finally { await client.close(); await server.stop(); }
  });

  test(`foundation: ${tls ? "TLS" : "plain"} persisted filters, quiet progress, CHUNKS ACK and takeover`, { timeout: 25000 }, async () => {
    const server = await startServer({ tls });
    const client = await connectUri(server.uri, { tlsInsecure: tls, table: "foundation" });
    let watch: ChunkWatch | undefined, old: ChunkWatch | undefined;
    try {
      await client.createTable("foundation", { columns: [{ name: "n", type: "u16" }, { name: "other", type: "u8" }], chunk: { width: 4, height: 4 } });
      await client.createSlot("foundation", "filtered", { columns: ["n"], noBefore: true, area: { cx0: 0, cy0: 0, cx1: 1, cy1: 1 } });
      const [slot] = await client.listSlots("foundation");
      assert.deepEqual(slot.filters!.columns, ["n"]); assert.equal(slot.filters!.columnIds!.length, 1);
      assert.deepEqual(slot.filters!.area, [0n, 0n, 1n, 1n]); assert.equal(slot.filters!.noBefore, true); assert.equal(slot.lostReason, null);
      watch = await client.watch("foundation", { slot: "filtered", ackTimeoutMs: 10000 });
      const revision = await client.setBlock(0, 0, { n: 7, other: 8 });
      const change = await eventOf(watch, "change"); assert.equal(change.kind, "change");
      assert.deepEqual(change.blocks[0].after, { n: 7 }); assert.equal(change.blocks[0].before, null); assert.equal(change.tag, null); assert.equal(change.txn, null); assert.deepEqual(change.chunkChanges, []);
      await watch.ack(revision); await watch.close(); watch = undefined;
      assert.equal((await client.listSlots("foundation"))[0].acked, revision);
      await client.createSlot("foundation", "raw", { chunks: true });
      watch = await client.watch("foundation", { slot: "raw" });
      const tag = Buffer.from([0, 255]), payload = Buffer.from([10, 0]);
      const write = await client.execute("SET BLOCK 0 0 IN foundation n = 9 PUBLISH 'jobs.ready' $1 TAG $2", [payload, tag]);
      assert.equal(write.type, "integer");
      const written = write.value;
      await assert.rejects(watch.ack(written), ChunkProtocolError);
      const chunks = await eventOf(watch, "chunks"); assert.equal(chunks.kind, "chunks");
      assert.equal(chunks.chunks[0].version, written); assert.ok(chunks.chunks[0].form instanceof Buffer);
      assert.deepEqual(chunks.tag, tag);
      assert.deepEqual(chunks.messages, [{ channel: "jobs.ready", payload }]);
      await watch.ack(chunks.position.revision); await watch.close(); watch = undefined;
      assert.equal((await client.listSlots("foundation")).find(({ name }) => name === "raw")!.acked, written);
      await client.createSlot("foundation", "quiet");
      old = await client.watch("foundation", { slot: "quiet" });
      const progress = await eventOf(old, "progress"); await old.ack(progress.position.revision);
      await assert.rejects(client.watch("foundation", { slot: "quiet" }), ChunkSlotBusyError);
      watch = await client.watch("foundation", { slot: "quiet", takeover: true });
      await assert.rejects(async () => { for await (const _event of old!) { /* Drain queued events; takeover must eventually fail this owner. */ } }, (error: unknown) => error instanceof ChunkKilledError || error instanceof ChunkConnectionError);
      await assert.rejects(old.close(), { command: "UNWATCH" });
      old = undefined;
      await watch.close(); watch = undefined;

      await client.execute("CREATE SLOT 'workers' ON foundation PARTITIONS 2 CHANNEL 'jobs.ready'");
      const workers = (await client.listSlots("foundation", "workers"))[0];
      assert.deepEqual(workers.filters?.channels, ["jobs.ready"]);
      assert.deepEqual(workers.partitions?.map(({ partition }) => partition), [0, 1]);
      const start = mapOf(await client.execute("WATCH foundation SLOT 'workers' MEMBER 'worker_a' ACK TIMEOUT 10000"), "WATCH");
      assert.deepEqual(start.get("epoch"), { type: "bulk", value: Buffer.from(workers.epoch) });
      assert.deepEqual(start.get("revision"), { type: "integer", value: workers.acked });
      const generation = start.get("generation");
      assert.ok(generation?.type === "bulk" && generation.value.length > 0);
      assert.deepEqual(start.get("partitions"), { type: "array", items: [{ type: "integer", value: 0n }, { type: "integer", value: 1n }] });
      assert.deepEqual(await client.execute("UNWATCH"), { type: "simple", value: "OK" });
    } finally { await watch?.close(); await old?.close(); await client.close(); await server.stop(); }
  });
}
