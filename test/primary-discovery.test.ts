import assert from "node:assert/strict";
import { once } from "node:events";
import type { Socket } from "node:net";
import test, { type TestContext } from "node:test";
import timers from "node:timers/promises";
import { ChunkClient, ChunkConnectionError, ChunkInvalidArgumentError, ChunkPool, ChunkRateLimitedError, connectUri } from "../src/index";
import { describeReply, FAKE_HELLO, scramResponder, startFakeServer, watchPosition, type FakeServer } from "./fake-server";

const parent = "a".repeat(32), successor = "b".repeat(32);
const bulk = (text: string) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`;
const fields = (entries: Record<string, string>) => Object.entries(entries).map(([key, value]) => bulk(key) + value).join("");
const map = (entries: Record<string, string>) => `%${Object.keys(entries).length}\r\n${fields(entries)}`;
const extendMap = (reply: string, entries: Record<string, string>) =>
  reply.replace(/^%(\d+)\r\n/, (_, size) => `%${Number(size) + Object.keys(entries).length}\r\n`) + fields(entries);
const hello = (role = "primary", readOnly = false, base = FAKE_HELLO) => extendMap(base, {
  features: "*3\r\n" + bulk("failover") + bulk("replication_watch") + bulk("watch_catalog"),
  replication: map({ role: bulk(role), read_only: readOnly ? "#t\r\n" : "#f\r\n" }),
});
const describe = (epoch = parent, type = "u8") => extendMap(describeReply(type), { epoch: bulk(epoch), revision: ":4\r\n" });
const featureFlags = { enabled: "*0\r\n", compat: ":0\r\n", ro_compat: ":0\r\n", incompat: ":0\r\n" };
const status = (epoch = parent, role = "primary", state = "ok") => map({
  read_only: "#f\r\n", directory: map(featureFlags), fenced: "*0\r\n", activation_pending: "#f\r\n",
  tables: role === "missing" ? "*0\r\n" : "*1\r\n" + map({
    name: bulk("t"), state: bulk(state), reason: state === "ok" ? "_\r\n" : bulk("store is fail-closed after a durability failure"),
    ...featureFlags, role: bulk(role), epoch: bulk(epoch),
  }),
});
const address = (server: FakeServer) => ({ host: "127.0.0.1", port: server.port });
const lines = (server: FakeServer) => server.requests.map(({ line }) => line);
const writes = (server: FakeServer) => server.requests.filter(({ line }) => line.startsWith("SET BLOCK"));
const progress = (epoch: string, revision: number) => `>3\r\n${bulk("progress")}${bulk(epoch)}:${revision}\r\n`;
const catalog = (epoch: string, revision: number) =>
  `>8\r\n${bulk("catalog")}${bulk(epoch)}:${revision}\r\n:1\r\n_\r\n*0\r\n_\r\n#t\r\n`;
const resumeFast = { initialReconnectDelayMs: 1, maxReconnectDelayMs: 2, maxReconnectAttempts: 2 };
const refused = "-ERR INVALID_ARGUMENT reason=follower table is a follower\r\n";
const monitorRequired = "-ERR PERMISSION_DENIED reason=permission_denied right=MONITOR%20or%20ADMIN table=* permission denied\r\n";

async function fake(t: TestContext, answer: Parameters<typeof startFakeServer>[0]) {
  const server = await startFakeServer(answer);
  t.after(() => server.close());
  return server;
}

test("discovery checks endpoints in URI order and selects the target table on a mixed server", async (t) => {
  const order: string[] = [];
  const candidates = [
    { name: "legacy", hello: FAKE_HELLO },
    { name: "follower", hello: hello("follower") },
    { name: "read-only", hello: hello("primary", true) },
    { name: "missing", hello: hello(), status: status(parent, "missing") },
    { name: "mixed follower", hello: hello("mixed"), status: status(parent, "follower") },
    { name: "fenced", hello: hello(), status: status(parent, "primary", "frozen") },
    { name: "primary", hello: hello("mixed"), status: status(successor) },
  ];
  const servers = await Promise.all(candidates.map((candidate) => fake(t, ({ line }) => {
    order.push(`${candidate.name} ${line}`);
    if (line === "HELLO 3") return candidate.hello;
    // A DESCRIBE sampled just as the store is fenced can still look healthy.
    if (line === "DESCRIBE t" && candidate.name === "fenced") return describe();
    if (line === "SHOW STATUS") return candidate.status ?? "-ERR INTERNAL unexpected status probe\r\n";
    if (line === "PING") return "+PONG\r\n";
    return "-ERR INTERNAL unexpected statement\r\n";
  })));
  const uri = `chunk://${servers.map((server) => `127.0.0.1:${server.port}`).join(",")}/t`;
  const client = await connectUri(uri);
  try {
    assert.deepEqual(client.serverInfo()?.replication, { role: "mixed", readOnly: false });
    assert.equal(await client.ping(), "PONG");
    assert.deepEqual(order, ["legacy HELLO 3", "follower HELLO 3", "read-only HELLO 3",
      "missing HELLO 3", "missing SHOW STATUS", "mixed follower HELLO 3", "mixed follower SHOW STATUS",
      "fenced HELLO 3", "fenced SHOW STATUS", "primary HELLO 3", "primary SHOW STATUS",
      "primary HELLO 3", "primary SHOW STATUS", "primary PING"]);
  } finally { await client.close(); }
});

test("a monitoring login can discover a healthy table with SHOW STATUS after SCRAM", async (t) => {
  const server = async (primary: boolean) => {
    const respond = scramResponder("bot", "secret");
    return fake(t, (request) => {
      const auth = respond(request);
      if (auth !== null) return request.line === "AUTH $1" ? hello(primary ? "unknown" : "follower", false, auth) : auth;
      if (request.line === "DESCRIBE t") return "-ERR NO_TABLE reason=no_table t is hidden\r\n";
      if (request.line === "SHOW STATUS") return status();
      return "-ERR INTERNAL unexpected statement\r\n";
    });
  };
  const first = await server(true), second = await server(false);
  const pool = new ChunkPool({ user: "bot", password: "secret", table: "t", maxConnections: 1, addresses: [address(first), address(second)] });
  try {
    const table = (await pool.showStatus()).tables[0];
    assert.equal(table.epoch, parent);
    assert.equal(table.role, "primary");
    assert.deepEqual(lines(first), ["HELLO 3 USER bot $1", "AUTH $1", "SHOW STATUS",
      "HELLO 3 USER bot $1", "AUTH $1", "SHOW STATUS", "SHOW STATUS"]);
    assert.deepEqual(lines(second), ["HELLO 3 USER bot $1", "AUTH $1"]);
  } finally { await pool.close(); }
});

test("a healthy-looking DESCRIBE cannot qualify a durability-fenced primary", async (t) => {
  const endpoint = (epoch: string, state: "fenced" | "ok") => fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello();
    if (line === "DESCRIBE t") return describe(epoch);
    if (line === "SHOW STATUS") return status(epoch, "primary", state);
    return state === "ok" ? "+PONG\r\n" : "-ERR INTERNAL store is fail-closed\r\n";
  });
  const first = await endpoint(parent, "fenced"), second = await endpoint(successor, "ok");
  const client = new ChunkClient({ table: "t", addresses: [address(first), address(second)] });
  try {
    assert.equal(await client.ping(), "PONG");
    assert.deepEqual(lines(first), ["HELLO 3", "SHOW STATUS"]);
    assert.deepEqual(lines(second), ["HELLO 3", "SHOW STATUS", "HELLO 3", "SHOW STATUS", "PING"]);
  } finally { await client.close(); }
});

test("replication-only logins get an explicit discovery grant error for both watch methods", async (t) => {
  const respond = scramResponder("bot", "secret");
  const first = await fake(t, (request) => {
    const auth = respond(request);
    if (auth !== null) return request.line === "AUTH $1" ? hello("primary", false, auth) : auth;
    if (request.line === "DESCRIBE t") return "-ERR NO_TABLE reason=no_table t is hidden\r\n";
    if (request.line === "SHOW STATUS") return monitorRequired;
    if (request.line === "WATCH t REPLICATION") return watchPosition(parent, 4);
    if (request.line === "UNWATCH") return "+OK\r\n";
    return "-ERR INTERNAL unexpected statement\r\n";
  });
  const second = await fake(t, () => hello("follower"));
  const login = { user: "bot", password: "secret", table: "t" };
  const single = new ChunkClient({ ...login, ...address(first) });
  const multi = new ChunkClient({ ...login, addresses: [address(first), address(second)] });
  try {
    const watch = await single.watchReplication("t");
    await watch.close();
    for (const open of [() => multi.watchReplication("t"), () => multi.watchReplicationResumable("t")]) {
      await assert.rejects(open(), /multi-address discovery for table t requires MONITOR or ADMIN on \* for SHOW STATUS/);
    }
    assert.deepEqual(lines(first).filter((line) => line.startsWith("WATCH")), ["WATCH t REPLICATION"]);
  } finally { await single.close(); await multi.close(); }
});

test("discovery rejects two writable candidates without sending user statements", async (t) => {
  const answer = ({ line }: { line: string }) => line === "HELLO 3" ? hello() : status();
  const first = await fake(t, answer), second = await fake(t, answer);
  const client = new ChunkClient({ addresses: [address(first), address(second)], table: "t" });
  try {
    await assert.rejects(client.ping(), /multiple endpoints report a writable primary for table t/);
    assert.deepEqual(lines(first), ["HELLO 3", "SHOW STATUS"]);
    assert.deepEqual(lines(second), ["HELLO 3", "SHOW STATUS"]);
  } finally { await client.close(); }
});

test("discovery reopens the primary after its probe closes while a later probe is pending", { timeout: 5000 }, async (t) => {
  let sample!: Socket, sampleClosed!: Promise<unknown>;
  const first = await fake(t, ({ line }, socket) => {
    if (line === "HELLO 3") return hello();
    if (line === "SHOW STATUS" || line === "DESCRIBE t") {
      sample = socket;
      sampleClosed = once(socket, "close");
      return line === "SHOW STATUS" ? status() : describe();
    }
    return "+PONG\r\n";
  });
  const second = await fake(t, async () => {
    if (!sample.destroyed) sample.end();
    await sampleClosed;
    return hello("follower");
  });
  const client = new ChunkClient({ addresses: [address(first), address(second)], table: "t" });
  try {
    assert.equal(await client.ping(), "PONG");
    assert.deepEqual(lines(first), ["HELLO 3", "SHOW STATUS", "HELLO 3", "SHOW STATUS", "PING"]);
    assert.deepEqual(lines(second), ["HELLO 3"]);
  } finally { await client.close(); }
});

test("discovery rejects a winner that becomes a follower before revalidation", async (t) => {
  let probes = 0;
  const first = await fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello("mixed");
    if (line === "SHOW STATUS") return status(parent, ++probes === 1 ? "primary" : "follower");
    return "-ERR INTERNAL unexpected statement\r\n";
  });
  const second = await fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello(probes < 2 ? "follower" : "primary");
    if (line === "SHOW STATUS") return status(successor);
    return "+PONG\r\n";
  });
  const client = new ChunkClient({ addresses: [address(first), address(second)], table: "t" });
  try {
    assert.equal(await client.ping(), "PONG");
    assert.equal(probes, 3);
    assert.equal(lines(first).includes("PING"), false);
    assert.deepEqual(lines(second), ["HELLO 3", "HELLO 3", "SHOW STATUS", "HELLO 3", "SHOW STATUS", "PING"]);
  } finally { await client.close(); }
});

for (const retryAfterMs of [125, 2500]) test(`discovery finishes scanning before handling a ${retryAfterMs} ms rate-limit hint`,
  { timeout: 5000 }, async (t) => {
  const order: string[] = [];
  let probes = 0;
  const first = await fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello("mixed");
    order.push("first");
    if (++probes === 1) return `-ERR RATE_LIMITED reason=statements_per_sec retry_after_ms=${retryAfterMs} rate limited\r\n`;
    return status(parent, "follower");
  });
  const second = await fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello();
    if (line === "SHOW STATUS") { order.push("second"); return status(successor); }
    order.push("PING");
    return "+PONG\r\n";
  });
  const client = new ChunkClient({ addresses: [address(first), address(second)], table: "t" });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const schedule = timers.setTimeout;
  let registered!: () => void;
  const waiting = new Promise<void>((resolve) => { registered = resolve; });
  const timer = t.mock.method(timers, "setTimeout", (...args: Parameters<typeof schedule>) => {
    const wait = schedule(...args);
    registered();
    return wait;
  });
  try {
    const ping = client.ping();
    if (retryAfterMs > 2000) {
      await assert.rejects(ping, (error) => error instanceof ChunkRateLimitedError && error.retryAfterMs === BigInt(retryAfterMs));
      assert.deepEqual(order, ["first", "second"]);
      assert.equal(timer.mock.callCount(), 0);
    } else {
      const result = await Promise.race([waiting.then(() => "waiting"), ping]);
      assert.equal(result, "waiting");
      assert.deepEqual(order, ["first", "second"]);
      assert.equal(timer.mock.calls[0].arguments[0], retryAfterMs);
      t.mock.timers.tick(retryAfterMs);
      assert.equal(await ping, "PONG");
      assert.deepEqual(order, ["first", "second", "first", "second", "second", "PING"]);
    }
  } finally {
    t.mock.reset();
    t.mock.timers.reset();
    await client.close();
  }
});

for (const promote of [false, true]) test(`discovery makes two ordered passes ${promote ? "and finds a promotion" : "then stops"}`, async (t) => {
  const order: string[] = [];
  const first = await fake(t, ({ line }, socket) => {
    if (line === "HELLO 3") order.push("first");
    socket.destroy();
    return null;
  });
  let logins = 0;
  const second = await fake(t, ({ line }) => {
    if (line === "HELLO 3") { order.push("second"); return hello(++logins >= 2 && promote ? "primary" : "follower"); }
    return line === "SHOW STATUS" ? status(successor) : "+PONG\r\n";
  });
  const client = new ChunkClient({ addresses: [address(first), address(second)], table: "t" });
  try {
    if (promote) assert.equal(await client.ping(), "PONG");
    else await assert.rejects(client.ping(), /no writable primary found for table t/);
    assert.deepEqual(order, ["first", "second", "first", "second", ...(promote ? ["second"] : [])]);
  } finally { await client.close(); }
});

test("close aborts discovery while another address is being probed", { timeout: 5000 }, async (t) => {
  const first = await fake(t, ({ line }) => line === "HELLO 3" ? hello() : status());
  let received!: () => void;
  const probing = new Promise<void>((resolve) => { received = resolve; });
  const second = await fake(t, () => { received(); return null; });
  const client = new ChunkClient({ addresses: [address(first), address(second)], table: "t" });
  const failed = assert.rejects(client.connect(), /closed while connecting/);
  await probing;
  await client.close();
  await failed;
  assert.deepEqual(lines(first), ["HELLO 3", "SHOW STATUS"]);
  assert.deepEqual(lines(second), ["HELLO 3"]);
});

test("the endpoint timeout includes a stalled table probe", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let received!: () => void;
  const probing = new Promise<void>((resolve) => { received = resolve; });
  const first = await fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello();
    received();
    return null;
  });
  const second = await fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello();
    if (line === "SHOW STATUS") return status();
    return "+PONG\r\n";
  });
  const client = new ChunkClient({ addresses: [address(first), address(second)], table: "t", connectTimeoutMs: 1000 });
  try {
    const ping = client.ping();
    await probing;
    t.mock.timers.tick(1000);
    assert.equal(await ping, "PONG");
    assert.deepEqual(lines(first), ["HELLO 3", "SHOW STATUS"]);
    assert.deepEqual(lines(second), ["HELLO 3", "SHOW STATUS", "HELLO 3", "SHOW STATUS", "PING"]);
  } finally { await client.close(); }
});

test("a follower refusal retires a pipeline and the next write uses the new epoch and schema", async (t) => {
  let promoted = false;
  const old = await fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello(promoted ? "follower" : "primary");
    if (line === "SHOW STATUS") return status();
    if (line === "DESCRIBE t") return describe();
    if (line.startsWith("SET BLOCK 1 ")) return null;
    // Both writes are on the wire. This is the first one's reply.
    promoted = true;
    return refused;
  });
  const next = await fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello(promoted ? "primary" : "follower");
    if (line === "SHOW STATUS") return status(successor);
    if (line === "DESCRIBE t") return describe(successor, "u16");
    return ":12\r\n";
  });
  const client = new ChunkClient({ table: "t", addresses: [address(old), address(next)] });
  try {
    await Promise.all([
      assert.rejects(client.setBlock(1, 0, { h: 7 }), (error) =>
        error instanceof ChunkInvalidArgumentError && error.reason === "follower"),
      assert.rejects(client.setBlock(2, 0, { h: 7 }), (error) =>
        error instanceof ChunkConnectionError && error.retryClass === "unknown_outcome" &&
        error.cause instanceof ChunkConnectionError && /retired after a follower refusal/.test(error.cause.message)),
    ]);
    assert.equal(writes(next).length, 0);
    // Both integer types use eight-byte parameter frames. Only the new u16
    // column accepts 256, so the third write also checks the schema refresh.
    assert.equal(await client.setBlock(3, 0, { h: 256 }), 12n);
    const originalFrame = Buffer.from("0700000000000000", "hex");
    assert.deepEqual(writes(old), [
      { line: "SET BLOCK 1 0 IN t h = $1", frames: [originalFrame] },
      { line: "SET BLOCK 2 0 IN t h = $1", frames: [originalFrame] },
    ]);
    assert.deepEqual(writes(next), [
      { line: "SET BLOCK 3 0 IN t h = $1", frames: [Buffer.from("0001000000000000", "hex")] },
    ]);
    assert.equal(lines(next).at(-2), "DESCRIBE t");
  } finally { await client.close(); }
});

test("a lost pipeline preserves each sent mutation's unknown outcome and sends only a fresh write after reconnect", async (t) => {
  let promoted = false;
  const old = await fake(t, ({ line }, socket) => {
    if (line === "HELLO 3") return hello(promoted ? "follower" : "primary");
    if (line === "SHOW STATUS") return status();
    if (line === "DESCRIBE t") return describe();
    if (line.startsWith("SET BLOCK 2 ")) { promoted = true; socket.destroy(); }
    return null;
  });
  const next = await fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello(promoted ? "primary" : "follower");
    if (line === "SHOW STATUS") return status(successor);
    if (line === "DESCRIBE t") return describe(successor);
    return ":12\r\n";
  });
  const client = new ChunkClient({ table: "t", addresses: [address(old), address(next)] });
  try {
    await client.connect();
    const results = await Promise.allSettled([client.execute("SET BLOCK 1 0 IN t h = 1"), client.execute("SET BLOCK 2 0 IN t h = 2")]);
    for (const result of results) {
      assert.equal(result.status, "rejected");
      if (result.status === "rejected") {
        assert.ok(result.reason instanceof ChunkConnectionError);
        assert.equal(result.reason.retryClass, "unknown_outcome");
      }
    }
    assert.equal(writes(next).length, 0);
    assert.deepEqual(await client.execute("SET BLOCK 3 0 IN t h = 3"), { type: "integer", value: 12n });
    assert.deepEqual(writes(old).map(({ line }) => line), ["SET BLOCK 1 0 IN t h = 1", "SET BLOCK 2 0 IN t h = 2"]);
    assert.deepEqual(writes(next).map(({ line }) => line), ["SET BLOCK 3 0 IN t h = 3"]);
  } finally { await client.close(); }
});

test("a lost COMMIT keeps its unknown outcome and does not rerun the transaction callback", async (t) => {
  let promoted = false, attempts = 0;
  const old = await fake(t, ({ line }, socket) => {
    if (line === "HELLO 3") return hello(promoted ? "follower" : "primary");
    if (line === "SHOW STATUS") return status();
    if (line === "DESCRIBE t") return describe();
    if (line === "BEGIN") return "+OK\r\n";
    if (line === "COMMIT") { promoted = true; socket.destroy(); return null; }
    return "_\r\n";
  });
  const next = await fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello(promoted ? "primary" : "follower");
    if (line === "SHOW STATUS") return status(successor);
    if (line === "DESCRIBE t") return describe(successor);
    return "+PONG\r\n";
  });
  const client = new ChunkClient({ table: "t", addresses: [address(old), address(next)] });
  try {
    await assert.rejects(client.transaction(async (tx) => {
      attempts += 1;
      await tx.setBlock(0, 0, { h: 7 });
    }), (error) => error instanceof ChunkConnectionError && error.command === "COMMIT" && error.retryClass === "unknown_outcome");
    assert.equal(attempts, 1);
    assert.equal(await client.ping(), "PONG");
    assert.deepEqual(lines(next), ["HELLO 3", "HELLO 3", "SHOW STATUS", "HELLO 3", "SHOW STATUS", "PING"]);
  } finally { await client.close(); }
});

for (const gap of [false, true]) test(`a watch resumes on the promoted table and ${gap ? "surfaces a server gap" : "follows a translated fork"}`,
  { timeout: 5000 }, async (t) => {
  let promoted = false, oldStream!: Socket;
  const old = await fake(t, ({ line }, socket) => {
    if (line === "HELLO 3") return hello(promoted ? "follower" : "primary");
    if (line === "SHOW STATUS") return status();
    if (line === "DESCRIBE t") return describe();
    oldStream = socket;
    return watchPosition(parent, 4) + progress(parent, 5);
  });
  const next = await fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello(promoted ? "primary" : "follower");
    if (line === "SHOW STATUS") return status(successor);
    if (line === "DESCRIBE t") return describe(successor);
    if (line === "UNWATCH") return "+OK\r\n";
    if (line === `WATCH t AFTER ${parent} 5`) {
      return gap
        ? watchPosition(parent, 5) + `>5\r\n${bulk("resync")}${bulk(successor)}:9\r\n${bulk(parent)}:4\r\n` + progress(successor, 10)
        : watchPosition(successor, 5) + progress(successor, 6);
    }
    return "-ERR INTERNAL unexpected WATCH\r\n";
  });
  const client = new ChunkClient({ table: "other", addresses: [address(old), address(next)] });
  try {
    const watch = await client.watchResumable("t", resumeFast);
    try {
      assert.deepEqual((await watch.next()).value, { kind: "progress", position: { epoch: parent, revision: 5n } });
      promoted = true;
      if (gap) oldStream.write("-ERR INTERNAL reason=watch_feed_failed table left service\r\n");
      else oldStream.end();
      assert.deepEqual((await watch.next()).value, gap
        ? { kind: "resync", position: { epoch: successor, revision: 9n }, parentEpoch: parent, forkRevision: 4n }
        : { kind: "progress", position: { epoch: successor, revision: 6n } });
      if (gap) assert.deepEqual((await watch.next()).value, { kind: "progress", position: { epoch: successor, revision: 10n } });
      assert.deepEqual(lines(next).filter((line) => line.startsWith("WATCH")), [`WATCH t AFTER ${parent} 5`]);
    } finally { await watch.close(); }
  } finally { await client.close(); }
});

test("a slot watch surfaces a missing slot on the replacement primary", { timeout: 5000 }, async (t) => {
  let promoted = false, oldStream!: Socket;
  const old = await fake(t, ({ line }, socket) => {
    if (line === "HELLO 3") return hello(promoted ? "follower" : "primary");
    if (line === "SHOW STATUS") return status();
    if (line === "DESCRIBE t") return describe();
    oldStream = socket;
    return watchPosition(parent, 4) + progress(parent, 5);
  });
  const next = await fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello(promoted ? "primary" : "follower");
    if (line === "SHOW STATUS") return status(successor);
    if (line === "DESCRIBE t") return describe(successor);
    return "-ERR INVALID_ARGUMENT reason=invalid_argument unknown feed slot: consumer\r\n";
  });
  const client = new ChunkClient({ table: "t", addresses: [address(old), address(next)] });
  try {
    const watch = await client.watchResumable("t", { slot: "consumer", ...resumeFast });
    try {
      assert.equal((await watch.next()).value?.kind, "progress");
      promoted = true;
      oldStream.end();
      await assert.rejects(watch.next(), (error) => error instanceof ChunkInvalidArgumentError && error.detail === "unknown feed slot: consumer");
      assert.deepEqual(lines(next).filter((line) => line.startsWith("WATCH")), ["WATCH t SLOT 'consumer'"]);
    } finally { await watch.close(); }
  } finally { await client.close(); }
});

test("a resumable replication watch carries the delivered replication position to the promoted source", { timeout: 5000 }, async (t) => {
  const compact = `>4\r\n${bulk("compact")}${bulk(parent)}:5\r\n:2\r\n`;
  let promoted = false, oldStream!: Socket;
  const old = await fake(t, ({ line }, socket) => {
    if (line === "HELLO 3") return hello(promoted ? "follower" : "primary");
    if (line === "SHOW STATUS") return status();
    if (line === "DESCRIBE t") return describe();
    oldStream = socket;
    return watchPosition(parent, 4) + compact;
  });
  const next = await fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello(promoted ? "primary" : "follower");
    if (line === "SHOW STATUS") return status(successor);
    if (line === "DESCRIBE t") return describe(successor);
    if (line === "UNWATCH") return "+OK\r\n";
    if (line === `WATCH t REPLICATION AFTER ${parent} 5`) return watchPosition(successor, 5) + progress(successor, 6);
    return "-ERR INTERNAL unexpected WATCH\r\n";
  });
  const pool = new ChunkPool({ maxConnections: 1, table: "t", addresses: [address(old), address(next)] });
  try {
    const watch = await pool.watchReplicationResumable("t", resumeFast);
    try {
      assert.deepEqual((await watch.next()).value, { kind: "compact", position: { epoch: parent, revision: 5n }, before: 2n, wire: Buffer.from(compact) });
      promoted = true;
      oldStream.end();
      assert.equal((await watch.next()).value?.position.epoch, successor);
      assert.deepEqual(lines(next).filter((line) => line.startsWith("WATCH")), [`WATCH t REPLICATION AFTER ${parent} 5`]);
    } finally { await watch.close(); }
  } finally { await pool.close(); }
});

test("a catalog watch starts a fresh view on the replacement directory", { timeout: 5000 }, async (t) => {
  const oldCatalog = "c".repeat(32), newCatalog = "d".repeat(32);
  let promoted = false, oldStream!: Socket;
  const old = await fake(t, ({ line }, socket) => {
    if (line === "HELLO 3") return hello(promoted ? "follower" : "primary");
    if (line === "SHOW STATUS") return status();
    if (line === "DESCRIBE t") return describe();
    oldStream = socket;
    return watchPosition(oldCatalog, 4) + catalog(oldCatalog, 4);
  });
  const next = await fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello(promoted ? "primary" : "follower");
    if (line === "SHOW STATUS") return status(successor);
    if (line === "DESCRIBE t") return describe(successor);
    if (line === "WATCH CATALOG") return watchPosition(newCatalog, 1) + catalog(newCatalog, 1);
    if (line === "UNWATCH") return "+OK\r\n";
    return "-ERR INTERNAL unexpected WATCH\r\n";
  });
  const client = new ChunkClient({ table: "t", addresses: [address(old), address(next)] });
  try {
    const watch = await client.watchCatalogResumable(resumeFast);
    try {
      assert.equal((await watch.next()).value?.position.epoch, oldCatalog);
      promoted = true;
      oldStream.end();
      assert.deepEqual((await watch.next()).value, { kind: "resync", position: { epoch: newCatalog, revision: 1n },
        parentEpoch: null, forkRevision: null });
      assert.equal((await watch.next()).value?.kind, "catalog");
      assert.deepEqual(lines(next).filter((line) => line.startsWith("WATCH")), ["WATCH CATALOG"]);
    } finally { await watch.close(); }
  } finally { await client.close(); }
});

test("matching numeric tokens on another primary cannot authorize routed writes or connection controls", async (t) => {
  let promoted = false;
  const endpoint = (second: boolean) => fake(t, ({ line }) => {
    if (line === "HELLO 3") return extendMap(hello(promoted === second ? "primary" : "follower"), { connection_id: ":42\r\n" });
    if (line === "SHOW STATUS") return status(second ? successor : parent);
    if (line === "DESCRIBE t") return describe(second ? successor : parent);
    if (line.startsWith("GET BLOCK")) return "*3\r\n:7\r\n:1\r\n*2\r\n:3\r\n:4\r\n";
    if (line === "PING") return "+PONG\r\n";
    if (line === "SET BLOCK 0 0 IN t h = 1") { promoted = true; return refused; }
    return ":8\r\n";
  });
  const first = await endpoint(false), second = await endpoint(true);
  const options = { addresses: [address(first), address(second)], table: "t" };
  const client = new ChunkClient(options), pool = new ChunkPool({ ...options, maxConnections: 1 });
  try {
    const version = (await client.getBlockWithMetadata(0, 0)).version!;
    const id = client.serverInfo()!.connectionId!;
    await assert.rejects(client.execute("SET BLOCK 0 0 IN t h = 1"), { reason: "follower" });
    assert.equal(await client.ping(), "PONG");
    assert.equal(client.serverInfo()?.connectionId, id);
    assert.equal((await client.getBlockWithMetadata(0, 0)).version, version);
    for (const api of [client, pool]) {
      await assert.rejects(api.setBlock(0, 0, { h: 1 }, { ifVersion: version }), /single-address/);
      await assert.rejects(api.deleteBlock(0, 0, { ifVersionParameter: version }), /single-address/);
      await assert.rejects(api.setChunkMetadata(0, 0, { h: 1 }, { ifVersion: version }), /single-address/);
      await assert.rejects(api.cancel(id), /single-address/);
      await assert.rejects(api.killConnection(id), /single-address/);
      for (const raw of ["SET BLOCK 0 0 IN t h=1 IF VERSION 7", "DELETE BLOCK 0 0 FROM t if\tVeRsIoN$1",
        "SET CHUNK 0 0 IN t $1 IF VERSION 7", ...["1e2", "1.1e2", "1E+2", "-1e-2", "1.", "1.5"].flatMap((value) =>
          ["7", "$1"].map((version) => "SET BLOCK 0 0 IN t h=" + value + "IF VERSION " + version)), " cancel 42", "KILL\tCONNECTION 42"]) {
        await assert.rejects(api.execute(raw, raw.includes("$1") ? [Buffer.alloc(8)] : []), /single-address/);
      }
    }
    await assert.rejects(client.execute("REPLICATION FETCH SNAPSHOT 1 6"), /single-address/);
    assert.equal(lines(second).some((line) => /^(?:SET|DELETE|CANCEL|KILL|REPLICATION)/i.test(line.trim())), false);
    await client.execute("SET BLOCK 0 0 IN t h = 'it''s IF VERSION 7' IF version = 7");
    await client.execute("SET BLOCK 0 0 IN t h = 1 IF version - 1 = 7");
    await client.execute("SET BLOCK 0 0 IN t h = 1e2IF version - 1 = 7");
    assert.equal(writes(second).length, 3);
  } finally { await client.close(); await pool.close(); }
});

test("mixed primary roles cannot route another table's reads, writes or raw data statements", async (t) => {
  const endpoint = (other: boolean) => fake(t, ({ line }) => {
    if (line === "HELLO 3") return hello("mixed");
    if (line === "SHOW STATUS") return map({
      read_only: "#f\r\n", directory: map(featureFlags), fenced: "*0\r\n", activation_pending: "#f\r\n",
      tables: "*2\r\n" + ["t", "tasks"].map((name) => map({
        name: bulk(name), state: bulk("ok"), reason: "_\r\n", ...featureFlags,
        role: bulk((name === "tasks") === other ? "primary" : "follower"), epoch: bulk(parent),
      })).join(""),
    });
    if (line.startsWith("DESCRIBE")) return describe().replace(bulk("t"), bulk(line.slice(9)));
    if (line === "BEGIN" || line === "ROLLBACK") return "+OK\r\n";
    if (line.startsWith("GET BLOCK")) return other ? "*2\r\n:9\r\n:0\r\n" : "*2\r\n:1\r\n:0\r\n";
    throw new Error(line);
  });
  const first = await endpoint(false), second = await endpoint(true);
  const addresses = [address(first), address(second)];
  const client = new ChunkClient({ addresses, table: "t" }), tasks = new ChunkClient({ addresses, table: "tasks" });
  const pool = new ChunkPool({ addresses, table: "t", maxConnections: 1 });
  try {
    assert.equal((await tasks.getBlock(0, 0))?.id, 9);
    for (const api of [client, pool]) {
      assert.equal((await api.getBlock(0, 0, { table: "t" }))?.id, 1);
      await assert.rejects(api.getBlock(0, 0, { table: "tasks" }), /configured table/);
      await assert.rejects(api.setBlock(0, 0, { id: 2 }, { table: "tasks" }), /configured table/);
      await assert.rejects(api.transaction((tx) => tx.getBlock(0, 0, { table: "tasks" })), /configured table/);
      for (const raw of ["GET BLOCKS(0 0)FROM tasks", "AGGREGATE AREA 0 0 TO 1 1 FROM tasks COUNT(*)",
        "SCAN CHUNKS FROM tasks", "GET AREA 0 0 TO 1 1 FROM tasks", "SET BLOCK 0 0 IN tasks id = 2", "DESCRIBE tasks",
        "COPY AREA 0 0 TO 1 1 FROM tasks INTO t AT 0 0", "COPY BLOCKS 0 0 TO 1 1 FROM t INTO tasks AT 0 0", "MOVE AREA 0 0 TO 1 1 IN tasks AT 0 0"]) {
        await assert.rejects(api.execute(raw), /configured table/);
      }
      await assert.rejects(api.execute("COPY AREA 0 0 TO 1 1 FROM t"), /cannot verify the table/);
      await assert.rejects(api.copyArea({ cx: 0, cy: 0, radius: 0 }, [0, 0], { from: "tasks" }), /configured table/);
    }
    assert.ok(lines(first).every((line) => !line.includes("tasks")));
  } finally { await client.close(); await pool.close(); await tasks.close(); }
});
