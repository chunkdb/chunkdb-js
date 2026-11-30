import test from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkPool, ChunkProtocolError, ChunkSlotAckUnconfirmedError, ChunkSlotRebalancedError } from "../src/index";
import { describeReply, startFakeServer } from "./fake-server";
import { array, bulk, EPOCH, helloWith, integer, map, NULL, observeRequestSockets, push } from "./wire-fixtures";

const watchLine = "WATCH t SLOT 'workers' MEMBER 'a' ACK TIMEOUT 30000";
const generation = (writer: string) => writer.repeat(32) + "-1";
const start = (token: string, partitions: string) => map({
  epoch: bulk(EPOCH), revision: integer(10), generation: token, partitions, future: array(),
});
const position = (revision: bigint) => ({ epoch: EPOCH, revision });
const rebalance = push(bulk("rebalance"), bulk(EPOCH), integer(10));

const progress = (revision: number) => push(bulk("progress"), bulk(EPOCH), integer(revision));
const change = push(bulk("change"), bulk(EPOCH), integer(20), integer(1), NULL, integer(1),
  array(array(integer(0), integer(0), NULL, array(integer(1), integer(2)))), NULL, NULL, array());

test("a live member reports a decreasing ACK on its current generation and keeps watching", async () => {
  const token = generation("a");
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("slot_members", "future");
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === watchLine) return start(bulk(token), array(integer(0), integer(2))) + progress(11);
    if (line === `ACK 11 GENERATION '${token}'`) return null;
    if (line === `ACK 10 GENERATION '${token}'`) {
      return "-ERR INVALID_ARGUMENT reason=invalid_argument ACK decreases or exceeds the last revision sent\r\n" + progress(12);
    }
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    const watch = await pool.watchSlotMember("t", "workers", "a", { ackTimeoutMs: 30000 });
    assert.deepEqual(watch.assignment, { generation: token, partitions: [0, 2] });
    assert.deepEqual(watch.start, position(10n));
    await assert.rejects(watch.ack(11n), /exceeds the last returned/);
    assert.deepEqual(await watch.next(), { done: false, value: { kind: "progress", position: position(11n) } });
    await watch.ack(11n);
    await watch.ack(10n);
    await assert.rejects(watch.next(), { command: "ACK", reason: "invalid_argument", detail: "ACK decreases or exceeds the last revision sent" });
    assert.deepEqual(await watch.next(), { done: false, value: { kind: "progress", position: position(12n) } });
    await watch.close();
  } finally { await pool.close(); await server.close(); }
});

test("a buffered change followed by rebalance reports a fenced ACK and leaves the boundary readable", async (t) => {
  let joins = 0;
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("slot_members");
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === watchLine) {
      joins += 1;
      return joins === 1 ? start(bulk(generation("a")), array(integer(0), integer(2))) :
        start(bulk(generation("b")), array(integer(2)));
    }
    if (line === `ACK 10 GENERATION '${generation("b")}'`) return null;
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const socketFor = observeRequestSockets(t, server.port);
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    const options = { ackTimeoutMs: 30000 };
    const first = await pool.watchSlotMember("t", "workers", "a", options);
    socketFor(watchLine).emit("data", Buffer.from(change + rebalance));
    const item = await first.next();
    assert.equal(item.done, false);
    assert.equal(item.value.kind, "change");
    assert.deepEqual(item.value.position, position(20n));
    await assert.rejects(first.ack(20n), (error: unknown) =>
      error instanceof ChunkSlotRebalancedError && error.position.epoch === EPOCH && error.position.revision === 10n);
    assert.deepEqual(await first.next(), { done: false, value: { kind: "rebalance", position: position(10n) } });
    assert.deepEqual(await first.next(), { done: true, value: undefined });
    await first.close();
    assert.equal(server.requests.some(({ line }) => line.startsWith("ACK") || line === "UNWATCH"), false);

    const second = await pool.watchSlotMember("t", "workers", "a", options);
    assert.deepEqual(second.assignment, { generation: generation("b"), partitions: [2] });
    await second.ack(10n);
    await second.close();
    assert.deepEqual(server.requests.filter(({ line }) => line.startsWith("ACK")).map(({ line }) => line), [
      `ACK 10 GENERATION '${generation("b")}'`,
    ]);
  } finally { await pool.close(); await server.close(); }
});

for (const revision of [10n, 20n]) {
  test(`close racing rebalance at 10 reports the saved position for ACK ${revision}`, async () => {
    const server = await startFakeServer(({ line }) => {
      if (line === "HELLO 3") return helloWith("slot_members");
      if (line === "DESCRIBE t") return describeReply("u8");
      if (line === watchLine) return start(bulk(generation("a")), array(integer(0))) + change;
      if (line === `ACK ${revision} GENERATION '${generation("a")}'`) return null;
      if (line === "UNWATCH") return rebalance;
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port });
    try {
      const watch = await client.watchSlotMember("t", "workers", "a", { ackTimeoutMs: 30000 });
      const item = await watch.next();
      assert.deepEqual(item.value.position, position(20n));
      await watch.ack(revision);
      if (revision === 10n) await watch.close();
      else {
        await assert.rejects(watch.close(), (error: unknown) =>
          error instanceof ChunkSlotAckUnconfirmedError && error.requestedRevision === 20n &&
          error.position.epoch === EPOCH && error.position.revision === 10n);
      }
      assert.deepEqual(await watch.next(), { done: true, value: undefined });
    } finally { await client.close(); await server.close(); }
  });
}

test("reading rebalance still allows close to report an unconfirmed ACK", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("slot_members");
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === watchLine) return start(bulk(generation("a")), array(integer(0))) + change;
    if (line === `ACK 20 GENERATION '${generation("a")}'`) return rebalance;
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watchSlotMember("t", "workers", "a", { ackTimeoutMs: 30000 });
    assert.equal((await watch.next()).value.kind, "change");
    await watch.ack(20n);
    assert.deepEqual(await watch.next(), { done: false, value: { kind: "rebalance", position: position(10n) } });
    const closing = watch.close();
    await assert.rejects(closing, ChunkSlotAckUnconfirmedError);
    const repeated = watch.close();
    await assert.rejects(repeated, ChunkSlotAckUnconfirmedError);
    assert.equal(repeated, closing);
  } finally { await client.close(); await server.close(); }
});

test("member WATCH rejects invalid timeouts and malformed server assignments", async () => {
  const badStarts = [
    start(NULL, array(integer(0))),
    start(bulk(generation("a")), array()),
    start(bulk(generation("a")), array(integer(3), integer(1))),
    start(bulk(generation("a")), array(integer(0), integer(256))),
  ];
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("slot_members");
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === watchLine) return badStarts.shift()!;
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    for (const ackTimeoutMs of [0, 2147483648]) {
      await assert.rejects(client.watchSlotMember("t", "workers", "a", { ackTimeoutMs }), /ackTimeoutMs/);
    }
    assert.equal(server.requests.length, 0);
    for (let i = 0; i < 4; i += 1) {
      await assert.rejects(client.watchSlotMember("t", "workers", "a", { ackTimeoutMs: 30000 }), ChunkProtocolError);
    }
  } finally { await client.close(); await server.close(); }
});
