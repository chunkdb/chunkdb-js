import assert from "node:assert/strict";
import type { Socket } from "node:net";
import test, { type TestContext } from "node:test";

import {
  ChunkClient, ChunkConnectionError, ChunkInvalidArgumentError, ChunkProtocolError, ChunkSlotBusyError, ChunkSlotRebalancedError, ChunkTimeoutError,
  type ChunkResumableWatch, type ChunkWatch, type ChunkWatchEvent,
} from "../src/index";
import { untilMoved } from "../src/resumable-watch";
import { describeReply, watchPosition } from "./fake-server";
import { group, refused, type Member } from "./group-fixture";
import { array, bulk, integer, map, NULL, push } from "./wire-fixtures";

const epoch = "e".repeat(32), otherEpoch = "f".repeat(32);
const moved = refused("not_leader leader_id=b leader_endpoint=chunks://b.example:4242/");
const fast = { initialReconnectDelayMs: 1, maxReconnectDelayMs: 4 };
const position = (revision: number) => ({ epoch, revision: BigInt(revision) });
const change = (revision: number) => push(bulk("change"), bulk(epoch), integer(revision), integer(1), NULL, integer(1),
  array(array(integer(0), integer(0), NULL, array(integer(1), integer(2)))), NULL, NULL, array());

type Reply = string | null | undefined;

/** A slot that both members hold. Only the leader delivers it, from the saved position on. */
async function slot(t: TestContext, options: {
  saved: number; latest: number;
  /** Can answer a WATCH instead of the leader. */
  open?: (member: Member, line: string, socket: Socket) => Reply;
  /** Runs for each ACK. Only true saves it for the next leader. */
  acked?: (member: Member, revision: number, socket: Socket) => boolean;
  greet?: (saved: number) => string;
  other?: (member: Member, line: string) => Reply;
}) {
  const setup = await group(t, "a");
  let stream: Socket | undefined;
  const slot = { saved: options.saved, latest: options.latest, watches: [] as string[], acks: [] as string[] };
  setup.state.respond = (member, line, socket) => {
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line.startsWith("WATCH")) {
      slot.watches.push(`${member}: ${line}`);
      stream = socket;
      const reply = options.open?.(member, line, socket);
      if (reply !== undefined) return reply;
      if (member !== setup.state.leader) return moved;
      let start = options.greet?.(slot.saved) ?? watchPosition(epoch, slot.saved);
      for (let revision = slot.saved + 1; revision <= slot.latest; revision++) start += change(revision);
      return start;
    }
    if (line.startsWith("ACK")) {
      slot.acks.push(`${member}: ${line}`);
      const revision = Number(line.split(" ")[1]);
      if (options.acked?.(member, revision, socket) ?? true) slot.saved = revision;
      return null;
    }
    return options.other?.(member, line);
  };
  const client = new ChunkClient(setup.options);
  t.after(() => client.close());
  const move = () => { setup.state.leader = "b"; setup.state.term++; };
  const drop = () => { stream!.destroy(); };
  const finish = (text: string) => { stream!.end(text); };
  setup.state.features = ["slot_members"];
  return { ...setup, slot, client, move, drop, finish };
}

async function next(watch: ChunkResumableWatch | ChunkWatch): Promise<ChunkWatchEvent> {
  const result = await watch.next();
  assert.equal(result.done, false);
  return result.value;
}

async function expectChange(watch: ChunkResumableWatch | ChunkWatch, revision: number): Promise<void> {
  const event = await next(watch);
  assert.deepEqual([event.kind, event.position.revision], ["change", BigInt(revision)]);
}

// The old leader hands over with not_leader, or dies. The ACK of 12 is lost on
// its way in both cases.
for (const how of ["handover", "failover"]) {
  test(`a slot goes on at the next leader after a ${how}`, { timeout: 10_000 }, async (t) => {
    let ended!: () => void;
    const lost = new Promise<void>((resolve) => { ended = resolve; });
    const { slot: state, client, move } = await slot(t, {
      saved: 10, latest: 13,
      acked: (member, revision, socket) => {
        if (member !== "a" || revision !== 12) return true;
        state.latest = 14;
        move();
        socket.once("close", ended);
        socket.end(how === "handover" ? moved : "");
        return false;
      },
    });
    const watch = await client.watchResumable("t", { ...fast, slot: "consumer", takeover: true, ackTimeoutMs: 1000 });
    t.after(() => watch.close().catch(() => {}));
    for (const revision of [11, 12]) {
      await expectChange(watch, revision);
      await watch.ack(position(revision));
    }
    await lost;
    // An application can acknowledge while the leader is gone.
    await watch.ack(position(12));
    let event = await next(watch);
    if (event.kind === "change" && event.position.revision === 13n) event = await next(watch); // Still queued from the old leader.
    assert.deepEqual(event, { kind: "resumed", position: position(11), memberId: "b" });
    await assert.rejects(watch.ack(position(14)), /returned position/);
    // 12 was acknowledged, so it does not come again. 13 was not.
    await expectChange(watch, 13);
    await expectChange(watch, 14);
    await watch.ack(position(14));
    await watch.close();
    assert.deepEqual(state.watches, ["a: WATCH t SLOT 'consumer' TAKEOVER ACK TIMEOUT 1000", "b: WATCH t SLOT 'consumer' ACK TIMEOUT 1000"]);
    assert.ok(state.acks.includes("b: ACK 12"));
    assert.equal(state.acks.at(-1), "b: ACK 14");
    assert.equal(state.saved, 14);
  });
}

test("a slot waits for a leader that serves it", { timeout: 10_000 }, async (t) => {
  const refusals = [
    refused("no_quorum"), refused("stale_term"),
    "-ERR SLOT_BUSY reason=slot_attached another connection holds the slot\r\n",
    "-ERR OUTCOME_UNKNOWN stage=replication_quorum reason=quorum_timeout not confirmed\r\n",
    "-ERR RATE_LIMITED reason=statements_per_sec retry_after_ms=1 later\r\n",
  ];
  const { slot: state, client, move } = await slot(t, {
    saved: 0, latest: 1,
    open: (member, _, socket) => {
      if (member === "b") return refusals.shift();
      move();
      socket.end(watchPosition(epoch, 0));
      return null;
    },
  });
  const watch = await client.watchResumable("t", { ...fast, slot: "consumer" });
  t.after(() => watch.close().catch(() => {}));
  assert.equal((await next(watch)).kind, "resumed");
  await expectChange(watch, 1);
  assert.equal(state.watches.length, 7);
});

test("every slot watch opens on the leader after one refusal", async (t) => {
  for (const how of ["watch", "watchResumable", "watchSlotMember"] as const) {
    const { slot: state, client, move } = await slot(t, {
      saved: 0, latest: 1,
      open: (member) => { if (member === "a") move(); return undefined; },
      greet: () => map({ epoch: bulk(epoch), revision: integer(0), generation: bulk("token"), partitions: array(integer(0)) }),
    });
    const watch = how === "watchSlotMember" ? await openMember(client) : await client[how]("t", { slot: "consumer" });
    await expectChange(watch, 1);
    await watch.close();
    assert.deepEqual(state.watches.map((line) => line[0]), ["a", "b"]);
  }
});

test("a plain slot watch reports the end of its leader and not a refused ACK", { timeout: 10_000 }, async (t) => {
  const { client } = await slot(t, {
    saved: 10, latest: 11,
    acked: (_, __, socket) => { socket.end(moved); return false; },
  });
  const watch = await client.watch("t", { slot: "consumer" });
  await expectChange(watch, 11);
  await watch.ack(11n);
  await assert.rejects(watch.next(), (error) =>
    error instanceof ChunkInvalidArgumentError && error.command === "WATCH" && error.reason === "not_leader" && error.keys.leader_id === "b");
  await assert.rejects(watch.close(), /could not confirm/);
});

test("a slot stops moving when no connection delivers anything new", { timeout: 10_000 }, async (t) => {
  const { slot: state, client } = await slot(t, {
    saved: 5, latest: 5,
    open: (_, __, socket) => { socket.end(watchPosition(epoch, 5)); return null; },
  });
  const watch = await client.watchResumable("t", { ...fast, slot: "consumer", maxReconnectAttempts: 3 });
  t.after(() => watch.close().catch(() => {}));
  for (let moves = 0; moves < 3; moves++) assert.equal((await next(watch)).kind, "resumed");
  for (let call = 0; call < 2; call++) await assert.rejects(watch.next(), ChunkConnectionError);
  assert.equal(state.watches.length, 4);
});

for (const { name, stream, reply, check } of [
  { name: "a takeover", stream: "-ERR KILLED reason=slot_takeover another connection took over the slot\r\n", check: { reason: "slot_takeover" } },
  { name: "a dropped slot", stream: "-ERR SLOT_LOST reason=slot_watch_failed slot_reason=slot_dropped the slot was dropped\r\n", check: { slotReason: "slot_dropped" } },
  { name: "a consumer that is too slow", stream: "-ERR TIMEOUT reason=ack_timeout oldest mutation was not acknowledged\r\n", check: { reason: "ack_timeout" } },
  { name: "a slot of another table", reply: watchPosition(otherEpoch, 0), check: /Rebuild state/ },
  { name: "a slot that another consumer moved", reply: watchPosition(epoch, 9), check: /advanced beyond/ },
]) {
  test(`${name} ends the watch instead of moving it`, { timeout: 10_000 }, async (t) => {
    const { client, move, finish } = await slot(t, { saved: 0, latest: 1, open: (member) => member === "b" ? reply : undefined });
    const watch = await client.watchResumable("t", { ...fast, slot: "consumer" });
    t.after(() => watch.close().catch(() => {}));
    await expectChange(watch, 1);
    if (reply !== undefined) move();
    finish(stream ?? "");
    for (let call = 0; call < 2; call++) await assert.rejects(watch.next(), check);
  });
}

for (const ahead of [false, true]) {
  test(`the partitions are checked at the next leader${ahead ? ", where one is ahead" : ""}`, { timeout: 10_000 }, async (t) => {
    const { slot: state, client, move, drop, state: members } = await slot(t, {
      saved: 10, latest: 12,
      other: (member, line) => {
        if (!line.startsWith("SHOW SLOTS")) return undefined;
        const parts = [10, ahead && member === "b" ? 13 : 10].map((acked, partition) =>
          map({ partition: integer(partition), acked: integer(acked), attached: "#t\r\n", peer: NULL, last_ack_ms: NULL }));
        return array(map({ table: bulk("t"), name: bulk("consumer"), epoch: bulk(epoch), acked: integer(10), retained_bytes: integer(0),
          lost: "#f\r\n", partitions: array(...parts) }));
      },
    });
    members.features!.push("slot_partitions");
    const watch = await client.watchResumable("t", { ...fast, slot: "consumer", partitions: [0, 1] });
    t.after(() => watch.close().catch(() => {}));
    await expectChange(watch, 11);
    move();
    drop();
    let result = watch.next();
    // 12 can have arrived before the connection was lost.
    result = result.then((item) => !item.done && item.value.kind === "change" && item.value.position.revision === 12n ? watch.next() : item);
    if (ahead) return assert.rejects(result, (error) => error instanceof ChunkProtocolError && /advanced beyond/.test(error.message));
    assert.equal((await result).value.kind, "resumed");
    await expectChange(watch, 11);
    assert.equal(state.watches[1], "b: WATCH t SLOT 'consumer' PARTITION 0, 1");
  });
}

function openMember(client: ChunkClient): Promise<ChunkWatch> {
  return client.watchSlotMember("t", "consumer", "alpha", { ackTimeoutMs: 1000 });
}

for (const sameLeader of [false, true]) {
  test(`a slot member rejoins ${sameLeader ? "the same leader when its place is free" : "at the next leader"}`, { timeout: 10_000 }, async (t) => {
    let joins = 0, busy = 0;
    const { slot: state, client, move, drop } = await slot(t, {
      saved: 10, latest: 11,
      open: () => joins === 1 && ++busy <= 2 ? "-ERR SLOT_BUSY reason=member_busy the place of this member is reserved\r\n" : undefined,
      greet: (saved) => map({ epoch: bulk(epoch), revision: integer(saved), generation: bulk(`token-${joins}`), partitions: array(integer(joins++)) }),
    });
    const watch = await openMember(client);
    await assert.rejects(watch.rejoin(), /rebalance event/);
    await expectChange(watch, 11);
    if (!sameLeader) move();
    drop();
    assert.deepEqual(await next(watch), { kind: "rebalance", position: watch.start });
    // The partitions can go to another worker now, so an ACK is never held.
    await assert.rejects(watch.ack(11n), ChunkSlotRebalancedError);
    const joined = await watch.rejoin();
    assert.deepEqual(joined.assignment, { generation: "token-1", partitions: [1] });
    await expectChange(joined, 11);
    await joined.ack(11n);
    await joined.close();
    assert.equal(state.watches.length, 4);
    assert.deepEqual(state.acks, [`${sameLeader ? "a" : "b"}: ACK 11 GENERATION 'token-1'`]);
    assert.equal(state.saved, 11);
  });
}

test("a slot member that is too slow gets the error and no rebalance", { timeout: 10_000 }, async (t) => {
  const { client, finish } = await slot(t, {
    saved: 0, latest: 1,
    greet: () => map({ epoch: bulk(epoch), revision: integer(0), generation: bulk("token"), partitions: array(integer(0)) }),
  });
  const watch = await openMember(client);
  t.after(() => watch.close().catch(() => {}));
  await expectChange(watch, 1);
  finish("-ERR TIMEOUT reason=ack_timeout oldest mutation was not acknowledged\r\n");
  for (let call = 0; call < 2; call++) await assert.rejects(watch.next(), { reason: "ack_timeout" });
});

// Each connection works for more than a minute, so the losses are no series of failures.
test("a quiet slot member rejoins as often as its leader changes", { timeout: 10_000 }, async (t) => {
  let joins = 0, ahead = 0;
  const now = performance.now.bind(performance);
  t.mock.method(performance, "now", () => now() + ahead);
  const { client, drop } = await slot(t, {
    saved: 0, latest: 0,
    greet: () => map({ epoch: bulk(epoch), revision: integer(0), generation: bulk(`token-${joins++}`), partitions: array(integer(0)) }),
  });
  let watch = await openMember(client);
  for (let loss = 1; loss <= 12; loss++) {
    ahead += 61_000;
    drop();
    assert.equal((await next(watch)).kind, "rebalance");
    watch = await watch.rejoin();
    assert.equal(joins, loss + 1);
  }
  await watch.close();
});

for (const refusals of [0, 1]) test(`the search of a slot member ends an attempt that hangs${refusals ? " with the refusal before it" : ""}`, { timeout: 10_000 }, async () => {
  const busy = new ChunkSlotBusyError("SLOT_BUSY", "reason=member_busy the place is reserved", { phase: "response" });
  let attempts = 0;
  const search = untilMoved((signal) => new Promise((_, reject) => {
    if (attempts++ < refusals) reject(busy);
    else signal.addEventListener("abort", () => { reject(new ChunkConnectionError("client is closed", { phase: "connect" })); });
  }), 0, 400);
  await assert.rejects(search, refusals ? busy : ChunkTimeoutError);
});

test("an abort ends the search of a slot member", { timeout: 10_000 }, async (t) => {
  const stop = new AbortController();
  let joins = 0;
  const { client, move, drop } = await slot(t, {
    saved: 0, latest: 0,
    open: () => {
      if (joins === 0) return undefined;
      stop.abort();
      return refused("no_quorum");
    },
    greet: () => map({ epoch: bulk(epoch), revision: integer(0), generation: bulk("token"), partitions: array(integer(joins++)) }),
  });
  const watch = await openMember(client);
  move();
  drop();
  assert.equal((await next(watch)).kind, "rebalance");
  await assert.rejects(watch.rejoin({ signal: stop.signal }), { name: "AbortError" });
});
