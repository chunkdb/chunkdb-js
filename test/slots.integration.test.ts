import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { ChunkProtocolError, ChunkServerError, ChunkSlotLostError, connect, connectPool, connectUri, type ChunkChangeEvent, type ChunkWatch } from "../src/index";
import { startServer } from "./server-harness";

async function changed(watch: ChunkWatch): Promise<ChunkChangeEvent> {
  while (true) {
    const event = await watch.next();
    assert.equal(event.done, false);
    if (event.value.kind === "resync") throw new Error("slot needs state rebuild");
    if (event.value.kind === "change") return event.value;
  }
}

for (const tls of [false, true]) {
  test(`slots: ${tls ? "TLS pool" : "plain client"} archive replay, ACK, reconnect and resume`, { timeout: 15000 }, async () => {
    const server = await startServer({ tls });
    const api = tls ? await connectPool({ uri: server.uri, tlsInsecure: true, maxConnections: 1 }) : await connectUri(server.uri);
    let watch: ChunkWatch | undefined;
    try {
      await api.createTable("world", { columns: [{ name: "n", type: "u16", required: true }], chunk: { width: 4, height: 4 }, options: { checkpointUpdates: 1 } });
      await api.createSlot("world", "consumer");
      const [slot] = await api.listSlots("world");
      assert.equal(slot.table, "world"); assert.equal(slot.name, "consumer"); assert.equal(slot.lost, false);
      assert.equal(typeof slot.acked, "bigint"); assert.equal(typeof slot.retainedBytes, "bigint");
      const first = await api.setBlock(0, 0, { n: 1 }, { table: "world" });
      watch = await api.watch("world", { slot: "consumer" });
      assert.deepEqual(watch.start, { epoch: slot.epoch, revision: slot.acked });
      await assert.rejects(api.watch("world", { slot: "consumer" }), (error: unknown) => error instanceof ChunkServerError && error.serverCode === "SLOT_BUSY");
      const one = await changed(watch);
      assert.equal(one.position.revision, first); assert.equal(one.user, server.user);
      assert.deepEqual(one.blocks[0].before, null); assert.deepEqual(one.blocks[0].after, { n: 1 });
      await watch.ack(first); await watch.close();
      assert.equal((await api.listSlots("world"))[0].acked, first); // UNWATCH waits for metadata persistence.
      const second = await api.setBlock(0, 0, { n: 2 }, { table: "world" });
      watch = await api.watch("world", { slot: "consumer" });
      assert.deepEqual(watch.start, one.position);
      const two = await changed(watch);
      assert.equal(two.position.revision, second); assert.deepEqual(two.blocks[0].before, { n: 1 }); assert.deepEqual(two.blocks[0].after, { n: 2 });
      await watch.close(); // Leave this change unacknowledged: it must be replayable.
      watch = await api.watch("world", { slot: "consumer", after: two.position });
      assert.deepEqual(watch.start, two.position);
      assert.equal((await api.listSlots("world"))[0].acked, first); // AFTER does not acknowledge.
      const third = await api.setBlock(0, 0, { n: 3 }, { table: "world" });
      const three = await changed(watch);
      assert.equal(three.position.revision, third); assert.deepEqual(three.blocks[0].before, { n: 2 }); assert.deepEqual(three.blocks[0].after, { n: 3 });
      await watch.ack(third); await watch.close();
      assert.equal((await api.listSlots())[0].acked, third);
      await api.dropSlot("world", "consumer"); assert.deepEqual(await api.listSlots("world"), []);
      assert.equal(await api.ping(), "PONG");
    } finally { await watch?.close(); await api.close(); await server.stop(); }
  });

  test(`slots: ${tls ? "TLS" : "plain"} lost slots retain their typed error and require recreation`, { timeout: 15000 }, async () => {
    const server = await startServer({ tls, slotMaxBytes: 1 });
    const client = await connectUri(server.uri, { tlsInsecure: tls });
    try {
      await client.createTable("world", { columns: [{ name: "n", type: "u16", required: true }], chunk: { width: 4, height: 4 }, options: { checkpointUpdates: 1 } });
      await client.createSlot("world", "consumer");
      await client.setBlock(0, 0, { n: 7 }, { table: "world" });
      const deadline = Date.now() + 5000;
      while (!(await client.listSlots("world"))[0].lost) {
        assert.ok(Date.now() < deadline, "slot did not become lost after exceeding its retention limit");
        await wait(50);
      }
      await assert.rejects(client.watch("world", { slot: "consumer" }),
        (error: unknown) => error instanceof ChunkSlotLostError && error.slotReason === "retention_limit");
      await client.dropSlot("world", "consumer"); await client.createSlot("world", "consumer");
      assert.equal((await client.listSlots("world"))[0].lost, false);
      const watch = await client.watch("world", { slot: "consumer" }); await watch.close();
      assert.equal(await client.ping(), "PONG");
    } finally { await client.close(); await server.stop(); }
  });
}

test("slots: verify an inherited projection and reject a recreated slot past the saved position", { timeout: 15000 }, async () => {
  const server = await startServer();
  const client = await connectUri(server.uri + "world");
  try {
    await client.createTable("world", { columns: [{ name: "a", type: "u8" }, { name: "b", type: "u8" }], chunk: { width: 4, height: 4 } });
    const filters = { columns: ["b"], partitions: 2 };
    await client.createSlot("world", "worker", filters);
    const watch = await client.watch("world", { slot: "worker" });
    try {
      await client.setBlock(0, 0, { a: 9, b: 7 });
      assert.deepEqual((await changed(watch)).blocks[0].after, { b: 7 });
    } finally { await watch.close(); }
    await client.dropSlot("world", "worker");
    await client.createSlot("world", "worker", filters);
    const [replacement] = await client.listSlots("world");
    assert.equal(replacement.epoch, watch.start.epoch);
    assert.ok(replacement.acked > watch.start.revision);
    await assert.rejects(client.watchResumable("world", { slot: "worker", after: watch.start }), ChunkProtocolError);
  } finally { await client.close(); await server.stop(); }
});

test("slots: inherited channels deliver a message-only commit and a replaced table refuses the old epoch", { timeout: 15000 }, async () => {
  const server = await startServer();
  const client = await connectUri(server.uri + "world");
  const definition = { columns: [{ name: "n", type: "u8" }], chunk: { width: 4, height: 4 } } as const;
  const invalid = (error: unknown) => error instanceof ChunkServerError && error.serverCode === "INVALID_ARGUMENT";
  try {
    await client.createTable("world", definition);
    await client.setBlock(0, 0, { n: 7 });
    const { epoch } = await client.describe();
    assert.ok(epoch);
    await client.createSlot("world", "jobs", { channels: ["jobs.ready"], ifEpoch: epoch });
    const watch = await client.watch("world", { slot: "jobs" });
    try {
      // The value does not change, so the commit carries only its message.
      const revision = await client.setBlock(0, 0, { n: 7 }, { publish: { channel: "jobs.ready", payload: "go" } });
      const event = await changed(watch);
      assert.equal(event.position.revision, revision);
      assert.deepEqual(event.blocks, []);
      assert.deepEqual(event.messages, [{ channel: "jobs.ready", payload: Buffer.from("go") }]);
      await watch.ack(revision);
    } finally { await watch.close(); }
    await client.dropTable("world");
    await client.createTable("world", definition);
    await assert.rejects(client.createSlot("world", "jobs", { channels: ["jobs.ready"], ifEpoch: epoch }), invalid);
    await client.createSlot("world", "jobs", { channels: ["jobs.ready"] });
    await assert.rejects(client.dropSlot("world", "jobs", { ifEpoch: epoch }), invalid);
    const [slot] = await client.listSlots("world");
    assert.equal(slot.name, "jobs");
    assert.notEqual(slot.epoch, epoch);
  } finally { await client.close(); await server.stop(); }
});

test("slots: OWNER is recorded, shown to its owner and MANAGES USERS, and checked by IF NOT EXISTS", { timeout: 15000 }, async () => {
  const server = await startServer();
  const admin = await connectUri(server.uri);
  let reader: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    await admin.createTable("world", { columns: [{ name: "n", type: "u16", required: true }], chunk: { width: 4, height: 4 } });
    await admin.createSlot("world", "mine", { owner: "reader" });
    await admin.createSlot("world", "theirs");
    await admin.createUser("reader", "reader pass");
    await admin.grant("READ", "world", "reader");
    const owners = async (api: { listSlots(table?: string): Promise<Array<{ name: string; owner?: string | null }>> }) =>
      Object.fromEntries((await api.listSlots("world")).map((slot) => [slot.name, slot.owner]));
    assert.deepEqual(await owners(admin), { mine: "reader", theirs: server.user });
    reader = await connect({ host: server.host, port: server.port, user: "reader", password: "reader pass" });
    assert.deepEqual(await owners(reader), { mine: "reader", theirs: null });
    await assert.rejects(admin.createSlot("world", "mine", { ifNotExists: true, owner: server.user }),
      (error: unknown) => error instanceof ChunkServerError && error.serverCode === "INVALID_ARGUMENT" && error.reason === "slot_filters");
    await admin.createSlot("world", "mine", { ifNotExists: true, owner: "reader" });
    await admin.createSlot("world", "mine", { ifNotExists: true });
    assert.deepEqual(await owners(admin), { mine: "reader", theirs: server.user });
  } finally { await reader?.close(); await admin.close(); await server.stop(); }
});
