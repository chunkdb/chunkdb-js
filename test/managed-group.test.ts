import assert from "node:assert/strict";
import type { Socket } from "node:net";
import test from "node:test";
import timers from "node:timers/promises";
import { inspect } from "node:util";

import {
  ChunkAuthError, ChunkClient, ChunkConnectionError, ChunkInvalidArgumentError, ChunkOutcomeUnknownError,
  ChunkPool, ChunkProtocolError, ChunkRateLimitedError, connect, connectPool, connectUri, type ChunkClientOptions,
} from "../src/index";
import { managedGroup } from "../src/managed-group";
import { FakeWorld, FEATURES } from "./area-fixture";
import { describeReply, startFakeServer, watchPosition, type FakeServer } from "./fake-server";
import { fast, flag, group, id, identity, index, nextTerm, refused, show, type Group, type Member } from "./group-fixture";
import { bulk, map } from "./wire-fixtures";

const epoch = "e".repeat(32);

test("one authenticated seed discovers the leader through the joint voter lists", async (t) => {
  const { state, options, servers, lines, list } = await group(t);
  state.modify = (member, hello, entries) => {
    if (member === "a") entries.leader_endpoint = bulk("chunks://untrusted.invalid:4242/");
    if (!hello) {
      entries.voters = list(["a"]);
      entries.incoming_voters = list(["a", "b"]);
    }
  };
  const client = await connectUri(`chunks://bot:secret@127.0.0.1:${servers.a.port}/`, {
    managedGroup: fast, ca: options.ca, channelBinding: "off",
  });
  t.after(() => client.close());
  const info = client.serverInfo()?.replication?.group;
  assert.equal(info?.state, "bootstrapped");
  assert.equal(info.memberId, "b");
  assert.equal(info.term, nextTerm);
  assert.equal(info.role, "leader");
  assert.equal(info.writesFenced, false);
  assert.equal(client.defaultTable(), "");
  assert.equal(client.uri().includes("secret"), false);
  const status = await client.showReplicationGroup();
  assert.equal(status.state, "bootstrapped");
  assert.equal(status.commitTerm, 3n);
  assert.equal(status.appliedIndex, 6n);
  assert.deepEqual(status.incomingVoters?.map((item) => item.memberId), ["a", "b"]);
  assert.equal(await client.setBlock(1, 0, { h: 256 }, { table: "t" }), 7n);
  assert.deepEqual(lines("a"), []);
  assert.deepEqual(lines("b"), ["DESCRIBE t", "SET BLOCK 1 0 IN t h = $1"]);
  assert.deepEqual(servers.a.requests.map(({ line }) => line), ["HELLO 3 USER bot $1", "AUTH $1", show]);
});

test("a mixed pipeline drains before changing roles and fetches schema on the destination", async (t) => {
  const { options, lines, address } = await group(t);
  const client = await connect({ ...options, addresses: [address("b"), address("a")],
    managedGroup: { ...fast, readPreference: "follower" } });
  t.after(() => client.close());
  const [row, version, pong] = await Promise.all([
    client.getBlock(1, 0), client.setBlock(1, 0, { h: 256 }), client.execute("  ping"),
  ]);
  assert.deepEqual(row, { id: 1, h: 2 });
  assert.equal(version, 7n);
  assert.deepEqual(pong, { type: "simple", value: "PONG" });
  assert.deepEqual(lines("a"), ["DESCRIBE t", "GET BLOCK 1 0 FROM t COLUMNS id, h", "  ping"]);
  assert.deepEqual(lines("b"), ["DESCRIBE t", "SET BLOCK 1 0 IN t h = $1"]);
});

test("a group without a leader can serve any reads, never leader statements", async (t) => {
  const { options, lines } = await group(t, "");
  const client = new ChunkClient({ ...options, managedGroup: { readPreference: "any", maxReconnectAttempts: 0 } });
  t.after(() => client.close());
  assert.equal(await client.ping(), "PONG");
  await assert.rejects(client.setBlock(1, 0, { h: 1 }), /no eligible replication group member for leader/);
  assert.deepEqual(lines("a"), ["PING"]);
  assert.deepEqual(lines("b"), []);
});

for (const waiting of ["waiting", "joining", "later_state"]) {
  test(`a seed in the state ${waiting} does not hide the group`, async (t) => {
    const { state, options, address, lines } = await group(t);
    state.modify = (member, _, entries) => {
      if (member !== "a") return;
      for (const name of Object.keys(entries)) if (!name.endsWith("_fenced")) delete entries[name];
      Object.assign(entries, { state: bulk(waiting), writes_fenced: flag(true), reason: bulk("no_leader") });
    };
    const client = await connect({ ...options, addresses: [address("a"), address("b")] });
    t.after(() => client.close());
    assert.equal(await client.ping(), "PONG");
    assert.deepEqual(lines("b"), ["PING"]);
    await assert.rejects(connect(options), (error: Error) =>
      error instanceof ChunkConnectionError && (error.cause as Error).message.includes(`state ${waiting}, reason no_leader`));
  });
}

const asked = (server: FakeServer) => server.requests.filter(({ line }) => line.startsWith("HELLO")).length;
const withoutUsers = "-ERR AUTH_FAILED reason=no_group_users this server has no users of the group yet; use another member\r\n";
const wrongPassword = (error: unknown) => error instanceof ChunkAuthError && error.serverCode === "AUTH_FAILED";

// The server ends the connection of the client while a statement waits.
async function lose(state: Group, client: ChunkClient): Promise<void> {
  const respond = state.respond;
  state.respond = (_, line, socket) => { if (line === "SHOW METRICS") socket.destroy(); return null; };
  await assert.rejects(client.execute("SHOW METRICS"), ChunkConnectionError);
  state.respond = respond;
}

// A member with an empty directory knows no users while it joins, and refuses
// the right password. The others are asked, and it is asked once.
for (const reason of [true, false]) for (const position of [0, 1, 2]) {
  test(`a joining member that knows no users yet${reason ? " and says so" : ""} does not hide the group at position ${position}`, async (t) => {
    const { state, options, servers, address, joining } = await group(t);
    const joiner = await joining(reason);
    const addresses = [address("a"), address("b")];
    addresses.splice(position, 0, { host: "127.0.0.1", port: joiner.port });
    const client = new ChunkClient({ ...options, addresses });
    t.after(() => client.close());
    for (let connection = 0; connection < 6; connection++) {
      assert.equal(await client.setBlock(1, 0, { h: 1 }), 7n);
      await lose(state, client);
    }
    // Its refusal is remembered for ten seconds, over all these connections.
    assert.ok(asked(joiner) >= 1 && asked(joiner) <= 2 && asked(servers.b) >= 6, String([joiner, servers.b].map(asked)));
  });
}

// It has not checked the password, so alone it says nothing about it.
for (const change of [{ drop: ["a", "b"] }, { refuse: ["a", "b"] }] as const) {
  test(`a server without users of the group ${"drop" in change ? "is quoted if the others are away" : "leaves the verdict to the others"}`, async (t) => {
    const { state, options, servers, address, joining } = await group(t);
    const joiner = await joining();
    Object.assign(state, change);
    const client = new ChunkClient({ ...options, addresses: [{ host: "127.0.0.1", port: joiner.port }, address("a"), address("b")] });
    t.after(() => client.close());
    if ("drop" in change) {
      await assert.rejects(client.ping(), (error) => error instanceof ChunkConnectionError && /this server has no users of the group yet/.test(error.message) &&
        error.cause instanceof ChunkAuthError && error.cause.loginReason === "no_group_users");
      assert.equal(asked(joiner), 1);
    } else {
      await assert.rejects(client.ping(), (error) => wrongPassword(error) && (error as ChunkAuthError).reason !== "no_group_users");
      assert.deepEqual([joiner, servers.a, servers.b].map(asked), [1, 1, 1]);
    }
  });
}

for (const [name, change] of [["all three servers", { refuse: ["a", "b"] }], ["the only server that answers", { drop: ["a", "b"] }]] as const) {
  test(`a login refused by ${name} fails at once and reaches each server once`, async (t) => {
    const { state, options, servers, address, joining } = await group(t);
    const joiner = await joining(false);
    Object.assign(state, change);
    const client = new ChunkClient({ ...options, addresses: [address("a"), { host: "127.0.0.1", port: joiner.port }, address("b")] });
    t.after(() => client.close());
    await assert.rejects(client.ping(), wrongPassword);
    assert.deepEqual([servers.a, joiner, servers.b].map(asked), [1, 1, 1]);
  });
}

test("a client that has worked with a group goes on when members refuse its login", async (t) => {
  const { state, options, servers, address, joining } = await group(t);
  const joiner = await joining();
  const client = new ChunkClient({ ...options, addresses: [address("a"), address("b"), { host: "127.0.0.1", port: joiner.port }] });
  t.after(() => client.close());
  assert.equal(await client.ping(), "PONG");
  assert.equal(asked(joiner), 1);
  const forget = () => { for (const server of [servers.a, servers.b, joiner]) server.requests.length = 0; };

  // The old leader comes back with an empty directory.
  await lose(state, client);
  forget();
  Object.assign(state, { leader: "a", term: state.term + 1n, refuse: ["b"], refusal: withoutUsers });
  assert.equal(await client.ping(), "PONG");
  assert.deepEqual([servers.b, joiner].map(asked), [1, 0]);

  // The members that took this login are away, which says nothing about the password.
  await lose(state, client);
  forget();
  Object.assign(state, { refuse: [], drop: ["a", "b"] });
  await assert.rejects(client.ping(), (error) => error instanceof ChunkConnectionError && error.message.includes(`127.0.0.1:${joiner.port}: `) &&
    error.message.includes("this server has no users of the group yet"));
  assert.ok(asked(servers.a) > 1 && asked(joiner) <= 1, String([servers.a, joiner].map(asked)));
});

// A member that took the login refuses it now. That is told at once, also while
// another member is down, and no server gets the login again and again.
test("a changed password is told while a member is down", { timeout: 20_000 }, async (t) => {
  const { state, options, servers, address } = await group(t, "a");
  const slot = "e".repeat(32);
  let stream: Socket | undefined;
  state.respond = (_, line, socket) => {
    if (!line.startsWith("WATCH")) return undefined;
    stream = socket;
    return watchPosition(slot, 0);
  };
  const client = new ChunkClient({ ...options, addresses: [address("a"), address("b")] });
  t.after(() => client.close());
  const watch = await client.watchResumable("t", { slot: "consumer", initialReconnectDelayMs: 1, maxReconnectDelayMs: 4 });
  t.after(() => watch.close().catch(() => {}));
  assert.equal(await client.ping(), "PONG");
  await lose(state, client);
  for (const server of [servers.a, servers.b]) server.requests.length = 0;
  Object.assign(state, { refuse: ["a"], drop: ["b"] });
  stream!.destroy();
  await assert.rejects(watch.next(), wrongPassword);
  for (let call = 0; call < 20; call++) await assert.rejects(client.ping(), wrongPassword);
  assert.ok(asked(servers.a) >= 1 && asked(servers.a) <= 2, String(asked(servers.a)));
});

// The clients of a pool share the group, and one of them changes the password.
// The refusals of the old password say nothing about the new one.
test("refusals of an old password do not lock out the new one", { timeout: 20_000 }, async (t) => {
  const { state, options, servers, address, lines } = await group(t, "a");
  state.respond = (_, line) => line.startsWith("ALTER USER") ? "+OK\r\n" : undefined;
  const managed = managedGroup(options.managedGroup);
  const [client, other] = [1, 2].map(() => new ChunkClient({ ...options, managedGroup: managed, addresses: [address("a"), address("b")] }));
  t.after(() => Promise.all([client.close(), other.close()]));
  assert.equal(await other.ping(), "PONG");
  await client.rotatePassword("new-password");
  state.password = "new-password"; // The old one is dropped.
  await lose(state, client);
  await lose(state, other);
  for (const server of [servers.a, servers.b]) server.requests.length = 0;
  for (let call = 0; call < 5; call++) await assert.rejects(other.ping(), wrongPassword);
  assert.deepEqual([servers.a, servers.b].map(asked), [1, 1]);
  assert.equal(await client.setBlock(1, 0, { h: 1 }), 7n);
  assert.equal(lines("a").at(-1), "SET BLOCK 1 0 IN t h = $1");
  assert.doesNotMatch(inspect(managed, { depth: 6, showHidden: true }), /new-password|secret"|'secret'/);
});

for (const works of [true, false]) {
  test(`every connection of a pool uses the answer of ${works ? "a joining member" : "a wrong password"} that one of them has got`, { timeout: 20_000 }, async (t) => {
    const { state, options, servers, address, joining } = await group(t);
    const joiner = await joining(false);
    if (!works) state.refuse = ["a", "b"];
    const pool = new ChunkPool({ ...options, addresses: [{ host: "127.0.0.1", port: joiner.port }, address("a"), address("b")], maxConnections: 50 });
    t.after(() => pool.close());
    let held = 0, release!: () => void;
    const all = new Promise<void>((resolve) => { release = resolve; });
    const results = await Promise.allSettled(Array.from({ length: 50 }, () => pool.withClient(async (client) => {
      try {
        await client.ping();
      } finally {
        if (++held === 50) release();
      }
      await all; // Each of them holds a connection of its own.
    })));
    assert.ok(results.every((result) => works ? result.status === "fulfilled" : result.status === "rejected" && wrongPassword(result.reason)));
    assert.deepEqual([joiner, ...works ? [] : [servers.a, servers.b]].map(asked), works ? [1] : [1, 1, 1]);
  });
}

// It can take a user of its own, for example the first administrator.
for (const kind of ["waiting", "joining"]) {
  test(`the login at a ${kind} server says nothing about the members`, async (t) => {
    const { state, options, servers, address } = await group(t);
    // Here b waits or joins, and a is the member.
    state.refuse = ["a"];
    state.modify = (member, _, entries) => {
      if (member === "b") Object.assign(entries, kind === "waiting" ? { state: bulk(kind) } : { role: bulk(kind), writes_fenced: flag(true), leader_id: bulk("a") });
    };
    const client = new ChunkClient({ ...options, addresses: [address("b"), address("a")] });
    t.after(() => client.close());
    await assert.rejects(client.ping(), wrongPassword);
    assert.equal(asked(servers.a), 1);
  });
}

test("a member that has joined and leads meanwhile is asked again at once", async (t) => {
  const { state, options, servers, address } = await group(t, "a");
  Object.assign(state, { refuse: ["b"], refusal: withoutUsers });
  const client = new ChunkClient({ ...options, addresses: [address("b"), address("a")] });
  t.after(() => client.close());
  assert.equal(await client.ping(), "PONG");
  assert.equal(asked(servers.b), 1);
  await lose(state, client);
  Object.assign(state, { leader: "b", term: state.term + 1n, refuse: [] });
  assert.equal(await client.setBlock(1, 0, { h: 1 }), 7n);
  assert.ok(asked(servers.b) > 1);
});

test("a login that every server bans is told as a ban", async (t) => {
  const { state, options, address } = await group(t);
  Object.assign(state, { refuse: ["a", "b"], refusal: "-ERR RATE_LIMITED reason=auth_ban retry_after_ms=1 the address is banned\r\n" });
  const client = new ChunkClient({ ...options, addresses: [address("a"), address("b")] });
  t.after(() => client.close());
  await assert.rejects(client.ping(), (error) => error instanceof ChunkRateLimitedError && error.reason === "auth_ban");
});

test("the fields that earlier servers sent change nothing", async (t) => {
  const { state, options, lines } = await group(t);
  state.modify = (_, __, entries) => {
    Object.assign(entries, { elections_fenced: flag(false), mode: bulk("synchronous"), sync_writes: flag(true) });
  };
  const client = await connect({ ...options, managedGroup: { ...fast, readPreference: "follower" } });
  t.after(() => client.close());
  assert.equal(await client.ping(), "PONG");
  assert.equal(await client.setBlock(1, 0, { h: 1 }), 7n);
  assert.deepEqual([lines("a").at(-1), lines("b").at(-1)], ["PING", "SET BLOCK 1 0 IN t h = $1"]);
  const shown = await client.showReplicationGroup();
  assert.deepEqual(Object.keys(shown).filter((name) => /elections|mode|sync/i.test(name)), []);
});

test("a member with an unknown role or without its first copy serves nothing", async (t) => {
  const { state, options, address } = await group(t);
  for (const role of ["joining", "later_role"]) {
    state.modify = (member, _, entries) => {
      entries.later_field = "*0\r\n";
      if (member !== "a") return;
      entries.role = bulk(role);
      // Its lists are not the ones of the group yet.
      if (role === "joining" && "voters" in entries) Object.assign(entries, { voters: "*0\r\n", configuration_index: index(99) });
    };
    const client = new ChunkClient({ ...options, addresses: [address("a"), address("b")], managedGroup: { ...fast, readPreference: "prefer_follower" } });
    t.after(() => client.close());
    assert.equal(await client.ping(), "PONG");
    const info = client.serverInfo()?.replication?.group;
    assert.equal(info?.state === "bootstrapped" && info.memberId, "b");
  }
});

for (const reason of ["stale_term", "no_quorum", "not_leader", "not_leader leader_id= leader_endpoint=",
  "not_leader leader_id=b leader_endpoint=chunks://untrusted.invalid:4242/"]) {
  test(`a confirmed ${reason} refusal gets a fresh leader session and one new write`, async (t) => {
    const { state, options, lines } = await group(t, "a");
    state.respond = (member, line) => {
      if (member === "a" && line.startsWith("SET BLOCK")) {
        state.leader = "b";
        state.term++;
        return refused(reason);
      }
    };
    const client = new ChunkClient(options);
    t.after(() => client.close());
    assert.equal(await client.setBlock(3, 4, { h: 5 }), 7n);
    assert.deepEqual(lines("a"), ["DESCRIBE t", "SET BLOCK 3 4 IN t h = $1"]);
    assert.deepEqual(lines("b"), lines("a"));
    assert.equal(await client.setBlock(1, 0, { h: 256 }), 7n);
  });
}

test("a refused area copy goes to the new leader once", async (t) => {
  const { state, options, lines } = await group(t, "a");
  state.features = ["area_copy"];
  state.respond = (member, line) => {
    if (!line.startsWith("MOVE")) return undefined;
    if (member === "b") return map({ chunks: ":0\r\n", blocks: ":0\r\n", versions: "*0\r\n" });
    state.leader = "b";
    state.term++;
    return refused("not_leader");
  };
  const client = new ChunkClient({ ...options, managedGroup: { ...fast, readPreference: "follower" } });
  t.after(() => client.close());
  assert.equal((await client.moveArea({ cx: 0, cy: 0, radius: 0 }, [4, 0])).chunks, 0n);
  assert.deepEqual(lines("a"), ["DESCRIBE t", "MOVE AREA AROUND 0 0 RADIUS 0 IN t AT 4 0"]);
  assert.deepEqual(lines("b"), lines("a"));
});

test("a term change during login needs a new HELLO, with bounded exponential backoff", async (t) => {
  const { state, options, lines } = await group(t, "a");
  let probes = 0;
  state.respond = (member, line) => {
    if (member === "a" && line === show && probes++ < 2) state.term++;
    return undefined;
  };
  const timer = t.mock.method(timers, "setTimeout");
  const client = new ChunkClient(options);
  t.after(() => client.close());
  assert.equal(await client.ping(), "PONG");
  assert.equal(probes, 4); // Three passes and the final leader login.
  assert.deepEqual(timer.mock.calls.map(({ arguments: args }) => args[0]), [1, 2]);
  assert.deepEqual(lines("a"), ["PING"]);
  assert.deepEqual(lines("b"), []);
});

test("a new term observed by SHOW invalidates the current login before the next write", async (t) => {
  const { state, options, lines } = await group(t, "a");
  const client = await connect(options);
  t.after(() => client.close());
  state.term++;
  state.leader = "b";
  const status = await client.showReplicationGroup();
  assert.equal(status.state, "bootstrapped");
  assert.equal(status.leaderId, "b");
  await client.execute("SET BLOCK 0 0 IN t h = 1");
  assert.deepEqual(lines("a"), []);
  assert.deepEqual(lines("b"), ["SET BLOCK 0 0 IN t h = 1"]);
});

test("a different identity on an established session closes it without forgetting the original group", async (t) => {
  const { state, options, lines } = await group(t);
  const client = await connect({ ...options, managedGroup: fast });
  t.after(() => client.close());
  state.modify = (_, __, entries) => { entries.group_id = bulk("d".repeat(32)); };
  await assert.rejects(client.showReplicationGroup(), /identity mismatch/);
  assert.equal(client.serverInfo(), null);
  await assert.rejects(client.execute("SET BLOCK 1 0 IN t h = 1"), /identity mismatch/);
  assert.deepEqual(lines("a").concat(lines("b")), []);
});

test("a seed lost after authenticated HELLO still pins the identity for remaining seeds", async (t) => {
  const { state, options, lines, address } = await group(t);
  state.modify = (member, _, entries) => { if (member === "b") entries.group_id = bulk("d".repeat(32)); };
  state.respond = (member, line, socket) => {
    if (member === "a" && line === show) {
      socket.destroy();
      return null;
    }
  };
  const client = new ChunkClient({ ...options, managedGroup: fast, addresses: [address("a"), address("b")] });
  t.after(() => client.close());
  await assert.rejects(client.ping(), /identity mismatch/);
  assert.deepEqual(lines("a").concat(lines("b")), []);
});

test("rate-limit hints set a lower bound on backoff and cannot exceed the configured ceiling", async (t) => {
  const { state, options, lines } = await group(t);
  const timer = t.mock.method(timers, "setTimeout");
  let hint = 5;
  state.respond = (member, line) => {
    if (member === "a" && line === show && hint > 0) {
      const delay = hint;
      hint = 0;
      return `-ERR RATE_LIMITED reason=statements_per_sec retry_after_ms=${delay} slow down\r\n`;
    }
  };
  const client = new ChunkClient(options);
  t.after(() => client.close());
  await assert.rejects(client.ping(), { serverCode: "RATE_LIMITED", retryAfterMs: 5n });
  assert.equal(timer.mock.callCount(), 0);
  hint = 3;
  assert.equal(await client.ping(), "PONG");
  assert.deepEqual(timer.mock.calls.map(({ arguments: args }) => args[0]), [3]);
  assert.deepEqual(lines("b"), ["PING"]);
});

test("fenced leader and a higher observed term both prevent writes", async (t) => {
  const { state, options, lines } = await group(t);
  const client = new ChunkClient({ ...options, managedGroup: { maxReconnectAttempts: 0 } });
  t.after(() => client.close());
  state.fenced = true;
  await assert.rejects(client.ping(), /no eligible/);
  state.fenced = false;
  state.modify = (member, _, entries) => { if (member === "b") entries.term = ":1\r\n"; };
  await assert.rejects(client.ping(), /no eligible/);
  assert.deepEqual(lines("a").concat(lines("b")), []);
});

test("a second leader in the same term stops discovery before the first can serve a write", async (t) => {
  const { state, options, lines } = await group(t, "a");
  state.modify = (member, _, entries) => {
    if (member === "b") {
      entries.role = bulk("leader");
      entries.leader_id = bulk("b");
      entries.writes_fenced = flag(false);
    }
  };
  const client = new ChunkClient(options);
  t.after(() => client.close());
  await assert.rejects(client.execute("ALTER REPLICATION GROUP REMOVE MEMBER 'b'"), /conflicting leaders/);
  assert.deepEqual(lines("a").concat(lines("b")), []);
});

test("prefer_follower selects a learner for read-only transactions and falls back to the leader", async (t) => {
  const { state, options, lines, servers, list } = await group(t, "a");
  state.modify = (member, hello, entries) => {
    if (member === "b") entries.role = bulk("learner");
    if (!hello) {
      entries.voters = list(["a"]);
      entries.learners = list(["b"]);
    }
  };
  state.respond = (_, line) => line === "BEGIN READ ONLY" ? "+OK\r\n" : line === "COMMIT" ? "_\r\n" : undefined;
  const client = new ChunkClient({ ...options, managedGroup: { ...fast, readPreference: "prefer_follower" } });
  t.after(() => client.close());
  await client.transaction(async (tx) => {
    assert.deepEqual(await tx.getBlock(1, 0), { id: 1, h: 3 });
  }, { readOnly: true });
  assert.deepEqual(lines("b"), ["BEGIN READ ONLY", "DESCRIBE t", "GET BLOCK 1 0 FROM t COLUMNS id, h", "COMMIT"]);
  await servers.b.close();
  await client.setBlock(1, 0, { h: 6 });
  assert.equal(await client.ping(), "PONG");
  assert.deepEqual(lines("a"), ["DESCRIBE t", "SET BLOCK 1 0 IN t h = $1", "PING"]);
});

test("an explained read goes to the member that would serve the read", async (t) => {
  const { state, options, lines } = await group(t, "a");
  state.features = ["explain"];
  state.respond = (_, line) => line === "COMMIT" ? "_\r\n" : !line.startsWith("EXPLAIN ") ? undefined : map({
    statement: bulk("AGGREGATE"), table: bulk("t"), access: bulk("scan"), index: "_\r\n", residual: "_\r\n",
    reason: bulk("statement_scans"), detail: "_\r\n", allow_scan: bulk("not_needed"), refused: flag(false),
  });
  const client = new ChunkClient({ ...options, managedGroup: { ...fast, readPreference: "follower" } });
  t.after(() => client.close());
  const statement = "EXPLAIN AGGREGATE CHUNK 0 0 FROM t COUNT(*)";
  const plan = await client.explain.aggregate({ chunk: [0, 0] }, [{ fn: "count" }]);
  assert.equal(plan.reason, "statement_scans");
  await client.execute(statement);
  assert.deepEqual([lines("a"), lines("b")], [[], [statement, statement]]);
  await client.transaction((tx) => tx.explain.aggregate({ chunk: [0, 0] }, [{ fn: "count" }]));
  assert.deepEqual(lines("a"), ["BEGIN", statement, "COMMIT"]);
});

test("closing a client interrupts discovery backoff", { timeout: 5000 }, async (t) => {
  const { options, lines } = await group(t, "");
  const client = new ChunkClient({ ...options, managedGroup: { initialReconnectDelayMs: 10000, maxReconnectDelayMs: 10000 } });
  const schedule = timers.setTimeout;
  let waiting!: () => void;
  const started = new Promise<void>((resolve) => { waiting = resolve; });
  t.mock.method(timers, "setTimeout", (...args: Parameters<typeof schedule>) => {
    const wait = schedule(...args);
    waiting();
    return wait;
  });
  const result = assert.rejects(client.ping(), /closed while connecting/);
  await started;
  await client.close();
  await result;
  assert.deepEqual(lines("a").concat(lines("b")), []);
});

test("only pre-admission refusals can repeat and a second refusal is returned", async (t) => {
  const { state, options, lines } = await group(t, "a");
  const client = new ChunkClient(options);
  t.after(() => client.close());
  let reason = "replication_fenced";
  state.respond = (_, line) => line.startsWith("SET BLOCK") ? refused(reason) : undefined;
  const write = "SET BLOCK 3 0 IN t h = 1";
  await assert.rejects(client.execute(write), { reason: "replication_fenced" });
  assert.deepEqual(lines("a"), [write]);
  reason = "not_leader applied=true";
  await assert.rejects(client.execute(write), { reason: "not_leader" });
  assert.equal(lines("a").length, 2);
  reason = "no_quorum applied=false";
  await assert.rejects(client.execute(write), { reason: "no_quorum" });
  assert.equal(lines("a").length, 4);
});

test("group options reject a transport downgrade and invalid preferences and delays", () => {
  const options = { managedGroup: {}, user: "bot", password: "secret" };
  assert.throws(() => new ChunkClient({ ...options, tls: false }), /verified TLS/);
  assert.throws(() => new ChunkClient({ ...options, tlsInsecure: true }), /verified TLS/);
  assert.throws(() => new ChunkClient({ ...options, managedGroup: { groupId: "bad" } }), /groupId/);
  assert.throws(() => new ChunkClient({ ...options, managedGroup: { readPreference: "all" as "any" } }), /readPreference/);
  assert.throws(() => new ChunkClient({ ...options, managedGroup: { maxReconnectDelayMs: 0 } }), /ordered delays/);
});

test("identity, endpoint and permission failures stop discovery before any application request", async (t) => {
  const { state, options, lines, servers } = await group(t);
  const client = new ChunkClient(options);
  t.after(() => client.close());
  for (const [name, value] of [["group_id", "d".repeat(32)], ["genesis", "e".repeat(64)]]) {
    state.modify = (member, _, entries) => { if (member === "b") entries[name] = bulk(value); };
    await assert.rejects(client.ping(), /identity mismatch/);
  }
  state.modify = (member, hello, entries) => {
    if (member === "b" && !hello) entries.identity = bulk(identity("b", 2));
  };
  await assert.rejects(client.ping(), /identity mismatch between HELLO and SHOW/);
  state.modify = (_, hello, entries) => {
    if (!hello) entries.voters = "*1\r\n" + map({ member_id: bulk("a"), identity: bulk(identity("a")),
      endpoint: bulk(`chunk://127.0.0.1:${servers.a.port}/`) });
  };
  await assert.rejects(client.ping(), /invalid group endpoint/);
  state.modify = undefined;
  state.respond = (_, line) => line === show ? "-ERR PERMISSION_DENIED reason=permission_denied denied\r\n" : undefined;
  await assert.rejects(client.ping(), /MONITOR or ADMIN/);
  assert.deepEqual(lines("a").concat(lines("b")), []);
});

test("transport loss and OUTCOME_UNKNOWN never replay a write, and learned members survive a seed outage", async (t) => {
  const { state, options, servers, lines } = await group(t, "a");
  state.respond = (member, line, socket) => {
    if (!line.startsWith("SET BLOCK")) return;
    if (member === "a") {
      state.leader = "b";
      state.term++;
      socket.destroy();
      return null;
    }
    return "-ERR OUTCOME_UNKNOWN stage=replication_membership unresolved write\r\n";
  };
  const client = new ChunkClient(options);
  t.after(() => client.close());
  await assert.rejects(client.execute("SET BLOCK 0 0 IN t h = 1"), (error) =>
    error instanceof ChunkConnectionError && error.retryClass === "unknown_outcome");
  assert.deepEqual(lines("b"), []);
  await servers.a.close();
  await assert.rejects(client.execute("SET BLOCK 1 0 IN t h = 2"), ChunkOutcomeUnknownError);
  assert.deepEqual(lines("b"), ["SET BLOCK 1 0 IN t h = 2"]);
});

test("a refused pipeline drains with a definite reply for each request before the next leader gets work", { timeout: 5000 }, async (t) => {
  const { state, options, lines } = await group(t, "a");
  state.respond = (member, line) => {
    if (member !== "a" || !line.startsWith("SET BLOCK")) return;
    if (state.leader === "a") {
      state.leader = "b";
      state.term++;
    }
    return refused("stale_term");
  };
  const client = new ChunkClient({ ...options, pipelineDepth: 2 });
  t.after(() => client.close());
  const write = (x: number) => client.execute(`SET BLOCK ${x} 0 IN t h = 1`);
  const [first, second, third] = await Promise.allSettled([write(1), write(2), write(3)]);
  for (const result of [first, second]) {
    assert.ok(result.status === "rejected" && result.reason instanceof ChunkInvalidArgumentError);
    assert.equal(result.reason.reason, "stale_term");
  }
  assert.equal(third.status, "fulfilled");
  assert.deepEqual(lines("a"), ["SET BLOCK 1 0 IN t h = 1", "SET BLOCK 2 0 IN t h = 1"]);
  assert.deepEqual(lines("b"), ["SET BLOCK 3 0 IN t h = 1"]);
});

test("calls waiting behind a retried write run after it on the new leader", { timeout: 5000 }, async (t) => {
  const { state, options, lines } = await group(t, "a");
  state.respond = (member, line) => {
    if (member !== "a" || !line.startsWith("SET BLOCK")) return;
    state.leader = "b";
    state.term++;
    return refused("not_leader");
  };
  const client = new ChunkClient({ ...options, pipelineDepth: 1 });
  t.after(() => client.close());
  await Promise.all([1, 2, 3].map((x) => client.execute(`SET BLOCK ${x} 0 IN t h = 1`)));
  assert.deepEqual(lines("a"), ["SET BLOCK 1 0 IN t h = 1"]);
  assert.deepEqual(lines("b"), [1, 2, 3].map((x) => `SET BLOCK ${x} 0 IN t h = 1`));
});

test("a connection lost behind a refusal leaves later writes unknown and never replays them", { timeout: 5000 }, async (t) => {
  const { state, options, lines } = await group(t, "a");
  state.respond = (member, line, socket) => {
    if (member === "a" && line.startsWith("SET BLOCK 1")) return null;
    if (member === "a" && line.startsWith("SET BLOCK 2")) {
      state.leader = "b";
      state.term++;
      socket.end(refused("not_leader"));
      return null;
    }
  };
  const client = new ChunkClient(options);
  t.after(() => client.close());
  await Promise.all([
    assert.rejects(client.execute("SET BLOCK 1 0 IN t h = 1"), ChunkInvalidArgumentError),
    assert.rejects(client.execute("SET BLOCK 2 0 IN t h = 2"), (error) =>
      error instanceof ChunkConnectionError && error.retryClass === "unknown_outcome"),
  ]);
  assert.deepEqual(lines("b"), []);
  assert.equal(await client.ping(), "PONG");
  assert.deepEqual(lines("b"), ["PING"]);
});

for (const reason of ["quorum_timeout", "leader_changed", "storage", "not_leader"]) {
  test(`an unknown quorum outcome with reason ${reason} is sent once by clients, pools and transactions`, async (t) => {
    const { state, options, lines } = await group(t, "a");
    const unknown = `-ERR OUTCOME_UNKNOWN stage=replication_quorum reason=${reason} the write may still commit\r\n`;
    state.respond = (_, line) => {
      if (line.startsWith("SET BLOCK 9")) return "_\r\n";
      if (!line.startsWith("SET BLOCK") && line !== "COMMIT") return;
      state.leader = state.leader === "a" ? "b" : "a";
      state.term++;
      return unknown;
    };
    const expected = (error: unknown) => error instanceof ChunkOutcomeUnknownError &&
      error.stage === "replication_quorum" && error.reason === reason;
    const client = new ChunkClient(options), pool = new ChunkPool({ ...options, maxConnections: 1 });
    t.after(() => client.close());
    t.after(() => pool.close());
    const writes = () => lines("a").concat(lines("b")).filter((line) => /^SET BLOCK [12]|^COMMIT/.test(line));
    await assert.rejects(client.setBlock(1, 0, { h: 1 }), expected);
    assert.equal(writes().length, 1);
    await assert.rejects(pool.setBlock(2, 0, { h: 1 }), expected);
    assert.equal(writes().length, 2);
    let attempts = 0;
    await assert.rejects(client.transaction(async (tx) => {
      attempts++;
      await tx.setBlock(9, 0, { h: 1 });
    }), expected);
    assert.equal(attempts, 1);
    assert.equal(writes().length, 3);
    assert.equal(await client.ping(), "PONG");
    assert.equal(lines(state.leader as Member).at(-1), "PING");
  });
}

test("a follower that refuses a statement for its leader sends it there once unless reads must stay on followers", async (t) => {
  const { state, options, lines } = await group(t);
  state.respond = (member, line) => {
    if (line === "SHOW SLOTS") return member === "a" ? refused("not_leader leader_id=b") : "*0\r\n";
    if (line.startsWith("SHOW COMMIT")) return "_\r\n";
    return undefined;
  };
  const strict = new ChunkClient({ ...options, managedGroup: { ...fast, readPreference: "follower" } });
  t.after(() => strict.close());
  await assert.rejects(strict.execute("SHOW SLOTS"), (error) =>
    error instanceof ChunkInvalidArgumentError && error.keys.leader_id === "b");
  assert.deepEqual([lines("a"), lines("b")], [["SHOW SLOTS"], []]);
  // A lagging member may not know a recent commit.
  await strict.execute("SHOW COMMIT $1", [Buffer.alloc(16)]);
  assert.deepEqual([lines("a"), lines("b")], [["SHOW SLOTS"], ["SHOW COMMIT $1"]]);
  const flexible = new ChunkClient({ ...options, managedGroup: { ...fast, readPreference: "prefer_follower" } });
  t.after(() => flexible.close());
  assert.deepEqual(await flexible.execute("SHOW SLOTS"), { type: "array", items: [] });
  assert.equal(await flexible.ping(), "PONG");
  assert.deepEqual([lines("a"), lines("b")], [["SHOW SLOTS", "SHOW SLOTS", "PING"], ["SHOW COMMIT $1", "SHOW SLOTS"]]);
});

for (const refusal of ["INVALID_ARGUMENT reason=replication_fenced restart required", "BUSY reason=handshake_limit too many handshakes",
  "INTERNAL reason=internal damaged log"]) {
  test(`a member that answers HELLO with ${refusal.split(" ")[0]} does not hide the leader`, async (t) => {
    const { state, options, lines, address } = await group(t);
    state.greet = (member) => member === "a" ? `-ERR ${refusal}\r\n` : undefined;
    const client = new ChunkClient({ ...options, addresses: [address("a"), address("b")] });
    t.after(() => client.close());
    assert.equal(await client.setBlock(1, 0, { h: 1 }), 7n);
    assert.deepEqual([lines("a"), lines("b")], [[], ["DESCRIBE t", "SET BLOCK 1 0 IN t h = $1"]]);
  });
}

test("a fenced former voter outside the member list does not hide the leader", async (t) => {
  const { state, options, lines, list } = await group(t);
  state.modify = (member, hello, entries) => {
    if (member === "a") Object.assign(entries, { role: bulk("fenced") });
    if (!hello && member === "a") Object.assign(entries, { voters: list(["b"]) });
  };
  const client = new ChunkClient(options);
  t.after(() => client.close());
  assert.equal(await client.ping(), "PONG");
  assert.deepEqual([lines("a"), lines("b")], [[], ["PING"]]);
});

test("a statement fenced on a serving leader is not retried and keeps the leased session", async (t) => {
  const { state, options, lines, servers } = await group(t);
  state.respond = (_, line) => line.startsWith("CREATE USER") ? refused("replication_fenced") : undefined;
  const pool = new ChunkPool({ ...options, maxConnections: 1 });
  t.after(() => pool.close());
  await pool.withClient(async (client) => {
    const opened = servers.b.connections;
    await assert.rejects(client.execute("CREATE USER x VERIFIER 'v'"), { reason: "replication_fenced" });
    assert.equal(await client.ping(), "PONG");
    assert.equal(servers.b.connections, opened);
  });
  assert.deepEqual(lines("b"), ["CREATE USER x VERIFIER 'v'", "PING"]);
});

test("a group routes every table and its versions, but no statement bound to one server", async (t) => {
  const { state, options, lines } = await group(t);
  state.respond = (_, line) => line === "DESCRIBE u" ? describeReply("u16") : undefined;
  const client = new ChunkClient(options);
  t.after(() => client.close());
  assert.equal(await client.setBlock(1, 0, { h: 1 }, { table: "u", ifVersion: 6n }), 7n);
  assert.deepEqual(lines("b"), ["DESCRIBE u", "SET BLOCK 1 0 IN u h = $1 IF VERSION 6"]);
  await assert.rejects(client.cancel(1n), /direct, single-address/);
  await assert.rejects(client.killConnection(1n), /direct, single-address/);
  assert.equal(lines("b").length, 2);
});

test("watch setup verifies its projection on the member that serves the stream", { timeout: 5000 }, async (t) => {
  const { state, options, lines } = await group(t);
  const described = describeReply("u16").replace(/^%6/, "%7") + bulk("epoch") + bulk(epoch);
  state.respond = (_, line) => {
    if (line.startsWith("WATCH")) {
      state.leader = "a"; // A new discovery would now verify against another member.
      state.term++;
      return watchPosition(epoch, 4);
    }
    return line === "DESCRIBE t" ? described : undefined;
  };
  const client = new ChunkClient(options);
  t.after(() => client.close());
  const watch = await client.watch("t", { columns: ["h"] });
  await watch.close();
  assert.deepEqual(lines("a"), []);
  assert.deepEqual(lines("b").filter((line) => line !== "UNWATCH"), ["DESCRIBE t", "WATCH t COLUMNS h", "DESCRIBE t"]);
});

test("contradictory election fields are malformed", async (t) => {
  const { state, options } = await group(t);
  const client = new ChunkClient({ ...options, managedGroup: { maxReconnectAttempts: 0 } });
  t.after(() => client.close());
  for (const [name, value, message] of [
    ["role", bulk("follower"), /write fence/], ["leader_id", bulk("a"), /election fields/], ["term", ":0\r\n", /election fields/],
    ["role", bulk("fenced"), /write fence/], ["last_term", undefined, /last_term/], ["learners", bulk("a"), /learners/],
    ["applied_index", bulk("6"), /applied_index/], ["identity", bulk("0".repeat(32)), /identity/], ["configuration_index", index(0), /configuration_index/],
  ] as const) {
    state.modify = (member, _, entries) => {
      if (member !== "b") return;
      if (value === undefined) delete entries[name];
      else if (name in entries) entries[name] = value;
    };
    await assert.rejects(client.ping(), (error) => error instanceof ChunkProtocolError && message.test(error.message), name);
  }
});

test("a pool refreshes idle sessions while an explicit lease never follows a redirect", async (t) => {
  const { state, options, lines } = await group(t, "a");
  const pool = await connectPool({ ...options, minConnections: 2, maxConnections: 2 });
  t.after(() => pool.close());
  state.respond = (member, line) => {
    if (member === "a" && line.startsWith("SET BLOCK")) {
      state.term++;
      state.leader = "b";
      return refused("not_leader");
    }
  };
  await pool.withClient(async (client) => {
    await assert.rejects(client.setBlock(0, 0, { h: 7 }), ChunkInvalidArgumentError);
    await assert.rejects(client.ping(), /lease lost its connection/);
    assert.deepEqual(lines("b"), []);
  });
  assert.equal(await pool.setBlock(1, 0, { h: 256 }), 7n);
  assert.deepEqual(lines("b"), ["DESCRIBE t", "SET BLOCK 1 0 IN t h = $1"]);
});

test("a pool discards an unfinished raw transaction at the end of a managed lease", async (t) => {
  const { options, lines, servers } = await group(t);
  const pool = new ChunkPool({ ...options, maxConnections: 1 });
  t.after(() => pool.close());
  await pool.withClient((client) => client.execute("BEGIN"));
  const opened = servers.b.connections;
  assert.equal(await pool.ping(), "PONG");
  assert.ok(servers.b.connections > opened);
  assert.deepEqual(lines("b"), ["BEGIN", "PING"]);
});

test("managed transactions stay on the leader and never repeat the callback on term loss", async (t) => {
  const { state, options, lines } = await group(t);
  const pool = new ChunkPool({ ...options, maxConnections: 1, managedGroup: { ...fast, readPreference: "follower" } });
  t.after(() => pool.close());
  state.respond = (_, line) => {
    if (line === "COMMIT") {
      state.term++;
      state.leader = "a";
      return refused("stale_term");
    }
  };
  let attempts = 0;
  assert.deepEqual(await pool.getBlock(1, 0), { id: 1, h: 2 });
  await assert.rejects(pool.transaction(async (tx) => {
    attempts++;
    assert.deepEqual(await tx.getBlock(1, 0), { id: 1, h: 3 });
  }), ChunkInvalidArgumentError);
  assert.equal(attempts, 1);
  assert.deepEqual(lines("b"), ["BEGIN", "DESCRIBE t", "GET BLOCK 1 0 FROM t COLUMNS id, h", "COMMIT"]);
  assert.equal(await pool.setBlock(1, 0, { h: 4 }), 7n);
});

test("a resumable watch can resume on its member but cannot transfer its position to another", { timeout: 5000 }, async (t) => {
  const { state, options, lines } = await group(t);
  let stream!: Socket;
  state.respond = (_, line, socket) => {
    if (line.startsWith("WATCH")) {
      stream = socket;
      const revision = line === "WATCH t" ? 4 : 5;
      return watchPosition(epoch, revision) + `>3\r\n${bulk("progress")}${bulk(epoch)}:${revision + 1}\r\n`;
    }
  };
  const pool = new ChunkPool({ ...options, maxConnections: 1, managedGroup: { ...fast, readPreference: "follower" } });
  t.after(() => pool.close());
  const watch = await pool.watchResumable("t", fast);
  t.after(() => watch.close());
  assert.equal((await watch.next()).value.position.revision, 5n);
  stream.end();
  assert.equal((await watch.next()).value.position.revision, 6n);
  state.leader = "a";
  state.term++;
  stream.end();
  await assert.rejects(watch.next(), (error) => error instanceof ChunkProtocolError && /WATCH member changed/.test(error.message));
  assert.deepEqual(lines("a"), []);
  assert.deepEqual(lines("b"), ["DESCRIBE t", "WATCH t", "DESCRIBE t", `WATCH t AFTER ${epoch} 5`]);
});

test("a higher configuration index replaces the members, and a member that has left gets no more requests", async (t) => {
  const { state, options, servers, lines, list } = await group(t);
  // Member a does not know yet that the group removed it.
  let left = false;
  state.modify = (member, hello, entries) => {
    if (!left || member === "a") return;
    entries.configuration_index = index(9);
    if (!hello) entries.voters = list(["b"]);
  };
  const pool = await connectPool({ ...options, minConnections: 2, maxConnections: 2,
    managedGroup: { ...fast, readPreference: "prefer_follower" } });
  t.after(() => pool.close());
  await Promise.all([pool.ping(), pool.ping()]);
  assert.deepEqual([lines("a"), lines("b")], [["PING", "PING"], []]);
  left = true;
  // The write shows the new list to one session. The other one leaves member a too.
  await pool.setBlock(1, 0, { h: 1 });
  await Promise.all([pool.ping(), pool.ping()]);
  assert.deepEqual([lines("a"), lines("b")], [["PING", "PING"], ["DESCRIBE t", "SET BLOCK 1 0 IN t h = $1", "PING", "PING"]]);
  // The seed stays, but a list with a lower index changes nothing.
  const probes = servers.a.requests.length;
  state.term++;
  await pool.showReplicationGroup();
  assert.equal(await pool.ping(), "PONG");
  assert.ok(servers.a.requests.length > probes);
  assert.deepEqual(lines("a"), ["PING", "PING"]);
});

test("a session on a member that has left moves once the group reports the new list", async (t) => {
  const { state, options, lines, list } = await group(t);
  const client = await connect({ ...options, managedGroup: { ...fast, readPreference: "follower" } });
  t.after(() => client.close());
  assert.equal(await client.ping(), "PONG");
  state.modify = (member, hello, entries) => {
    entries.configuration_index = index(9);
    if (member === "a") entries.role = bulk("removed");
    if (!hello) entries.voters = list(["b"]);
  };
  await client.showReplicationGroup();
  await assert.rejects(client.ping(), /no eligible replication group member for follower/);
  assert.deepEqual(lines("a"), ["PING"]);
});

test("a member with a new disk returns under its old ID and address with a new identity", async (t) => {
  const { state, options, lines, list, uri } = await group(t);
  const pool = new ChunkPool({ ...options, maxConnections: 1, managedGroup: { ...fast, readPreference: "follower" } });
  t.after(() => pool.close());
  assert.equal(await pool.ping(), "PONG");
  const entry = (disk: number, extra = {}) => map({ member_id: bulk("a"), identity: bulk(identity("a", disk)), endpoint: bulk(uri("a")), ...extra });
  const replaces = { replaces: bulk(identity("a")) };
  // First a learner next to the voter that it replaces, then a voter in its place.
  let settled = false;
  state.modify = (member, hello, entries) => {
    if (member === "a") Object.assign(entries, { identity: bulk(identity("a", 2)), role: bulk(settled ? "follower" : "learner") });
    entries.configuration_index = index(settled ? 12 : 9);
    if (hello) return;
    entries.voters = settled ? "*2\r\n" + entry(2) + list(["b"]).slice(4) : list(["a", "b"]);
    if (!settled) entries.learners = "*1\r\n" + entry(2, replaces);
  };
  state.term++;
  const client = new ChunkClient({ ...options, managedGroup: { ...fast, readPreference: "follower" } });
  t.after(() => client.close());
  const shown = await client.showReplicationGroup();
  assert.ok(shown.state === "bootstrapped");
  assert.equal(shown.configurationIndex, 9n);
  assert.deepEqual(shown.voters.map((member) => [member.memberId, member.identity]), [["a", identity("a")], ["b", identity("b")]]);
  assert.deepEqual(shown.learners, [{ memberId: "a", identity: identity("a", 2), endpoint: uri("a"), replaces: identity("a") }]);
  settled = true;
  // The pool still knows the first list with the old identity.
  await pool.setBlock(1, 0, { h: 1 });
  assert.equal(await pool.ping(), "PONG");
  assert.deepEqual([lines("a"), lines("b")], [["PING", "PING"], ["DESCRIBE t", "SET BLOCK 1 0 IN t h = $1"]]);
});

test("a write with an ID and idRetries is repeated on the next leader after an unknown outcome", { timeout: 5000 }, async (t) => {
  const { state, options, lines } = await group(t);
  const write = "SET BLOCK 1 2 IN t h = $1 ID $2";
  let first = true;
  state.respond = (member, line) => {
    if (line !== write) return undefined;
    if (member === state.leader) {
      if (!first) return ":9\r\n";
      first = false;
      state.leader = "a";
      state.term += 1n;
      return "-ERR OUTCOME_UNKNOWN stage=replication_quorum reason=leader_changed the next leader decides\r\n";
    }
    return refused("not_leader");
  };
  const client = new ChunkClient(options);
  t.after(() => client.close());
  await assert.rejects(client.setBlock(1, 2, { h: 1 }, { id: "x" }), /request_ids/);
  state.features = ["request_ids"];
  await client.close();
  const next = new ChunkClient(options);
  t.after(() => next.close());
  assert.equal(await next.setBlock(1, 2, { h: 1 }, { id: "x", idRetries: 4 }), 9n);
  assert.deepEqual(lines("b").filter((line) => line === write), [write, write]);
  assert.deepEqual(lines("a").filter((line) => line === write), [write]);
});

test("an area subscription reads its pages from the member of its watch", { timeout: 10_000 }, async (t) => {
  const { state, options, servers, address } = await group(t);
  const worlds = { a: new FakeWorld(), b: new FakeWorld() };
  worlds.b.commit([0, 0, 1], [1, 0, 2]);
  // The next leader is ahead. A position of the old one says nothing about it.
  worlds.a.commit([0, 0, 1], [1, 0, 2]);
  worlds.a.commit([1, 0, null], [2, 0, 3]);
  state.features = FEATURES;
  state.respond = (member, line, socket) => {
    if (!/^(DESCRIBE|WATCH|SCAN|UNWATCH)/.test(line)) return undefined;
    const reply = worlds[member].reply(line, socket);
    for (const watcher of worlds[member].watchers) watcher.early = undefined;
    return reply;
  };
  const client = await connect({ ...options, addresses: [address("a"), address("b")] });
  t.after(() => client.close());
  const ids = () => [...subscription.chunks()].map(({ cx, version }) => [cx, version]).sort();
  const subscription = await client.subscribeArea("t", { area: { cx0: 0, cy0: 0, cx1: 3, cy1: 0 }, ...fast, maxReconnectAttempts: 5 });
  t.after(() => subscription.close());
  assert.deepEqual(ids(), [[0n, 11n], [1n, 11n]]);
  assert.equal(servers.a.requests.some(({ line }) => line.startsWith("SCAN") || line.startsWith("WATCH")), false);
  worlds.b.commit([0, 0, 5]);
  const change = await subscription.next();
  assert.equal(change.value?.kind, "change");

  // The reconnect applies the move and loads again from the other member.
  // The caller hears of both: first the move, then the reset.
  subscription.move({ area: { cx0: 1, cy0: 0, cx1: 3, cy1: 0 } });
  state.leader = "a";
  state.term += 1n;
  worlds.b.disconnect();
  const move = await subscription.next();
  assert.equal(move.value?.kind, "move");
  assert.deepEqual(move.value.released, [{ cx: 0n, cy: 0n }]);
  assert.deepEqual(ids(), [[1n, 11n]]);
  assert.equal(subscription.position.revision, 12n);
  const reset = await subscription.next();
  assert.deepEqual(reset.value, { kind: "reset", reason: "server", position: { epoch: worlds.a.epoch, revision: 12n } });
  const load = await subscription.next();
  assert.equal(load.value?.kind, "load");
  assert.deepEqual(ids(), [[2n, 12n]]);
  assert.equal(servers.a.requests.filter(({ line }) => line.startsWith("SCAN")).length, 2);

  // The address of the watch answers as another member when the pages are
  // about to be read. They are read from the member of the next watch.
  const before = servers.a.requests.length;
  let replaced = false, watches = 0;
  const respond = state.respond;
  state.respond = (member, line, socket) => {
    if (line.startsWith("WATCH")) { watches += 1; replaced = watches === 1; }
    return respond(member, line, socket);
  };
  state.modify = (_, hello, entries) => {
    if (!hello || !replaced) return;
    replaced = false;
    entries.identity = bulk(identity("a", 3));
  };
  const second = await client.subscribeArea("t", { area: { cx0: 0, cy0: 0, cx1: 3, cy1: 0 }, ...fast, maxReconnectAttempts: 5 });
  t.after(() => second.close());
  assert.equal(second.size, 2);
  assert.equal(watches, 2);
  // The page of the other member was read once and not used.
  assert.equal(servers.a.requests.slice(before).filter(({ line }) => line.startsWith("SCAN")).length, 3);
});
