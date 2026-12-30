import test from "node:test";
import assert from "node:assert/strict";
import net, { type Socket } from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";

import {
  ChunkClient,
  ChunkConnectionError,
  ChunkProtocolError,
  ChunkTimeoutError,
  ChunkPool,
  connectPool,
} from "../src/index";
import { describeReply, FAKE_HELLO, startFakeServer, watchPosition } from "./fake-server";
import { bulk, EPOCH, integer, push } from "./wire-fixtures";

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface PingServer {
  readonly host: string;
  readonly port: number;
  readonly totalConnections: number;
  readonly peakConnections: number;
  readonly requestCount: number;
  waitForConnections(count: number): Promise<void>;
  waitForRequests(count: number): Promise<void>;
  respondNext(payload?: string): void;
  close(): Promise<void>;
}

async function startPingServer(options: { autoRespond?: boolean } = {}): Promise<PingServer> {
  const host = "127.0.0.1";
  let totalConnections = 0;
  let openConnections = 0;
  let peakConnections = 0;
  let requestCount = 0;
  const pendingResponses: Array<() => void> = [];
  const sockets = new Set<Socket>();
  const connectionWaiters: Array<{ count: number; resolve: () => void }> = [];
  const requestWaiters: Array<{ count: number; resolve: () => void }> = [];

  const flushWaiters = () => {
    for (let i = connectionWaiters.length - 1; i >= 0; i -= 1) {
      if (totalConnections >= connectionWaiters[i].count) {
        const waiter = connectionWaiters.splice(i, 1)[0];
        waiter.resolve();
      }
    }
    for (let i = requestWaiters.length - 1; i >= 0; i -= 1) {
      if (requestCount >= requestWaiters[i].count) {
        const waiter = requestWaiters.splice(i, 1)[0];
        waiter.resolve();
      }
    }
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    totalConnections += 1;
    openConnections += 1;
    peakConnections = Math.max(peakConnections, openConnections);
    flushWaiters();

    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        const lineEnd = buffer.indexOf("\n");
        if (lineEnd === -1) {
          break;
        }
        const line = buffer.slice(0, lineEnd).replace(/\r$/, "");
        buffer = buffer.slice(lineEnd + 1);
        if (line === "") {
          continue;
        }
        if (line === "PING") {
          requestCount += 1;
          const respond = () => {
            socket.write("+PONG\r\n");
          };
          pendingResponses.push(respond);
          flushWaiters();
          if (options.autoRespond === true) {
            pendingResponses.shift()?.();
          }
          continue;
        }
        if (line.startsWith("HELLO 3")) {
          socket.write(FAKE_HELLO);
          continue;
        }
        socket.write("-ERR UNKNOWN_COMMAND unsupported\r\n");
      }
    });

    socket.on("close", () => {
      sockets.delete(socket);
      openConnections -= 1;
    });

    socket.on("error", () => {});
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("failed to determine test server address");
  }

  return {
    host,
    port: address.port,
    get totalConnections() {
      return totalConnections;
    },
    get peakConnections() {
      return peakConnections;
    },
    get requestCount() {
      return requestCount;
    },
    async waitForConnections(count: number) {
      if (totalConnections >= count) {
        return;
      }
      await new Promise<void>((resolve) => {
        connectionWaiters.push({ count, resolve });
      });
    },
    async waitForRequests(count: number) {
      if (requestCount >= count) {
        return;
      }
      await new Promise<void>((resolve) => {
        requestWaiters.push({ count, resolve });
      });
    },
    respondNext(payload = "+PONG\r\n") {
      const respond = pendingResponses.shift();
      assert.ok(respond, "expected pending response");
      if (payload === "+PONG\r\n") {
        respond();
        return;
      }
      const socket = Array.from(sockets)[0];
      assert.ok(socket, "expected active socket");
      socket.write(payload);
    },
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    },
  };
}

test("connectPool warms minConnections", async () => {
  const server = await startPingServer();
  try {
    const pool = await connectPool({
      host: server.host,
      port: server.port,
      maxConnections: 3,
      minConnections: 2,
    });
    await server.waitForConnections(2);
    assert.equal(server.totalConnections, 2);
    await pool.close();
  } finally {
    await server.close();
  }
});

test("ChunkPool reuses one socket for sequential work", async () => {
  const server = await startPingServer({ autoRespond: true });
  try {
    const pool = new ChunkPool({
      host: server.host,
      port: server.port,
      maxConnections: 1,
    });

    assert.equal(await pool.ping(), "PONG");
    assert.equal(await pool.ping(), "PONG");
    assert.equal(server.totalConnections, 1);

    await pool.close();
  } finally {
    await server.close();
  }
});

test("pool.execute rejects session and streaming statements before acquiring a connection", async () => {
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : "+PONG\r\n");
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    for (const statement of ["BEGIN", " \tbegin read only", "COMMIT", "ROLLBACK", "WATCH t",
      "WATCH CATALOG", "UNWATCH", "ACK 1", "HELLO 3", "AUTH $1", " replication\tHello 'g' 'm' 'a' $1", "REPLICATION FETCH SNAPSHOT 1 6"]) {
      await assert.rejects(pool.execute(statement), (error: unknown) => error instanceof ChunkProtocolError &&
        error.phase === "request");
    }
    assert.equal(server.connections, 0);
    assert.deepEqual(await pool.execute("PING"), { type: "simple", value: "PONG" });
    assert.deepEqual(server.requests.map(({ line }) => line), ["HELLO 3", "PING"]);
  } finally { await pool.close(); await server.close(); }
});

test("a lease cannot reserve a peer connection, even with schema privileges", async () => {
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : "+PONG\r\n");
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    for (const schemaChanges of [false, true]) {
      await pool.withClient(async (client) => {
        await assert.rejects(client.execute("REPLICATION HELLO 'g' 'm' 'a' $1", [Buffer.alloc(1)]), /dedicated client/);
        await assert.rejects(client.execute("replication\tfetch snapshot 1 6 OFFSET 3"), /dedicated client/);
      }, { schemaChanges });
      assert.equal(await pool.ping(), "PONG");
    }
    assert.deepEqual(server.requests.map(({ line }) => line), ["HELLO 3", "PING", "PING"]);
  } finally { await pool.close(); await server.close(); }
});

for (const fail of [false, true]) test("pool retires a raw BEGIN on callback " + (fail ? "failure" : "return"), async () => {
  const open = new WeakSet<Socket>();
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "BEGIN") { open.add(socket); return "+OK\r\n"; }
    return open.has(socket) ? "_\r\n" : ":7\r\n";
  });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    const leased = pool.withClient(async (client) => {
      await client.execute("BEGIN");
      if (fail) throw new Error("abort");
    });
    if (fail) await assert.rejects(leased, /abort/);
    else await leased;
    assert.deepEqual(await pool.execute("SET BLOCK 0 0 IN t id = 1"), { type: "integer", value: 7n });
    assert.equal(server.connections, 2);
  } finally { await pool.close(); await server.close(); }
});

test("pool retires a pending BEGIN before the next borrower runs", { timeout: 5000 }, async () => {
  const entered = gate();
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "BEGIN") { entered.open(); return null; }
    return "+PONG\r\n";
  });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    let pending!: Promise<void>;
    await pool.withClient(async (client) => {
      pending = assert.rejects(client.execute("BEGIN"), ChunkConnectionError);
      await entered.wait;
    });
    await pending;
    assert.equal(await pool.ping(), "PONG");
    assert.equal(server.connections, 2);
  } finally { await pool.close(); await server.close(); }
});

for (const immediate of [false, true]) test("a raw WATCH lease is retired " + (immediate ? "with" : "without") + " an early push", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "WATCH t") return watchPosition(EPOCH, 1) + (immediate ? push(bulk("progress"), bulk(EPOCH), integer(2)) : "");
    if (line === "UNWATCH") return "+OK\r\n";
    return "+PONG\r\n";
  });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    await pool.withClient((client) => client.execute("WATCH t"));
    assert.equal(await pool.ping(), "PONG");
    await pool.withClient(async (client) => {
      await client.execute("WATCH t");
      await client.execute("UNWATCH");
    });
    assert.equal(await pool.ping(), "PONG");
    assert.equal(server.connections, 2);
  } finally { await pool.close(); await server.close(); }
});

test("BACKUP STREAM directs pool and client callers to server-side backup before sending", async () => {
  const server = await startFakeServer(() => { throw new Error("unexpected connection"); });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  const client = new ChunkClient({ port: server.port });
  try {
    for (const api of [pool, client]) {
      await assert.rejects(api.execute(" \tBaCkUp\tStReAm"), (error: unknown) =>
        error instanceof ChunkProtocolError && error.phase === "request" && error.command === "BACKUP STREAM" &&
        error.message.includes("backup(destination)"));
    }
    assert.equal(server.connections, 0);
  } finally { await pool.close(); await client.close(); await server.close(); }
});

const restoreAs = "RESTORE TABLE source FROM 'backup AS literal' AS t";
const restored = "%6\r\n$5\r\ntable\r\n$1\r\nt\r\n" +
  `$5\r\nepoch\r\n$32\r\n${"a".repeat(32)}\r\n$12\r\nparent_epoch\r\n$32\r\n${"b".repeat(32)}\r\n` +
  "$13\r\nfork_revision\r\n:1\r\n$5\r\nfiles\r\n:2\r\n$5\r\nbytes\r\n:1024\r\n";

for (const [statement, tables, changes, reply] of [
  ["ALTER TABLE t RENAME TO other", ["t", "other"], ["t", "other"], "+OK\r\n"],
  ["SWAP TABLES t, other", ["t", "other"], ["t", "other"], "+OK\r\n"],
  [restoreAs, ["t"], ["t"], restored],
  ["RECOVER TABLE t", ["t", "other"], ["t"], "+OK\r\n"],
  ["APPLY CATALOG $1", ["t", "other"], ["t", "other"], "-ERR OUTCOME_UNKNOWN reason=outcome_unknown stage=directory_sync\r\n"],
  ["MIGRATE 'both' ALTER TABLE t ADD COLUMN v u8; ALTER TABLE other ADD COLUMN v u8",
    ["t", "other"], ["t", "other"], "+applied\r\n"],
  ["RESTORE TABLE t FROM 'backup'", ["t"], ["t"], "-ERR OUTCOME_UNKNOWN reason=outcome_unknown stage=directory_sync\r\n"],
] as const) {
  test(`pool.execute invalidates cached schemas on every lease after ${statement}`, async () => {
    const descriptions = new Map<string, number>();
    const isRestore = statement.startsWith("RESTORE TABLE ");
    let destinationExists = true;
    const server = await startFakeServer(({ line }) => {
      if (line === "HELLO 3") return FAKE_HELLO;
      if (line.startsWith("DESCRIBE ")) {
        const table = line.slice("DESCRIBE ".length);
        if (table === "t" && !destinationExists) return "-ERR NO_TABLE reason=no_table missing table\r\n";
        descriptions.set(table, (descriptions.get(table) ?? 0) + 1);
        return describeReply("u8").replace("$1\r\nt\r\n", `$${table.length}\r\n${table}\r\n`);
      }
      if (line.startsWith("GET BLOCK ")) return "_\r\n";
      if (line === statement) {
        if (isRestore) {
          assert.equal(destinationExists, false);
          destinationExists = true;
        }
        return reply;
      }
      throw new Error(line);
    });
    const pool = new ChunkPool({ port: server.port, maxConnections: 2 });
    const readBoth = () => pool.withClient((first) => pool.withClient(async (second) => {
      for (const table of tables) {
        assert.deepEqual(await Promise.all([first.getBlock(0, 0, { table }), second.getBlock(0, 0, { table })]), [null, null]);
      }
    }));
    try {
      await readBoth();
      for (const table of tables) assert.equal(descriptions.get(table), 2);
      if (isRestore) destinationExists = false; // An external DROP leaves both cached layouts in place.
      if (reply.startsWith("-ERR")) await assert.rejects(pool.execute(statement, statement === "APPLY CATALOG $1" ? [Buffer.from("frame")] : []), { serverCode: "OUTCOME_UNKNOWN" });
      else {
        const result = await pool.execute(statement);
        if (statement === restoreAs) {
          assert.equal(result.type, "map");
          assert.equal(result.entries.length, 6);
        }
      }
      await readBoth();
      for (const table of tables) assert.equal(descriptions.get(table), changes.some((changed) => changed === table) ? 4 : 2);
      assert.equal(server.connections, 2);
    } finally { await pool.close(); await server.close(); }
  });
}

for (const route of ["raw", "typed", "leased"]) {
  test(`pool drains old typed writes before a ${route} SWAP and releases new writes with fresh layouts`, { timeout: 5000 }, async (t) => {
    const oldEntered = gate(), finishOld = gate(), swapEntered = gate(), finishSwap = gate();
    const old = "SET BLOCK 0 0 IN t h = $1";
    const later = "SET BLOCK 1 0 IN t h = $1";
    const swap = "SWAP TABLES t, other";
    const encoded: bigint[] = [];
    let swapped = false;
    const server = await startFakeServer(async ({ line, frames }) => {
      if (line === "HELLO 3") return FAKE_HELLO;
      if (line === "DESCRIBE t") return describeReply(swapped ? "u64" : "f64");
      if (line === old || line === later) {
        if (line === old) { oldEntered.open(); await finishOld.wait; }
        encoded.push(swapped ? frames[0]!.readBigUInt64LE() : BigInt(frames[0]!.readDoubleLE()));
        return ":1\r\n";
      }
      if (line === swap) {
        swapped = true;
        swapEntered.open();
        await finishSwap.wait;
        return "+OK\r\n";
      }
      throw new Error(line);
    });
    const pool = await connectPool({ port: server.port, maxConnections: 2, minConnections: 2 });
    try {
      await pool.withClient((first) => pool.withClient(async (second) => {
        await Promise.all([first.describe("t"), second.describe("t")]);
      }));
      const write = t.mock.method(net.Socket.prototype, "write");
      const sent = () => write.mock.calls.flatMap(({ this: socket, arguments: args }) =>
        socket instanceof net.Socket && socket.remotePort === server.port && Buffer.isBuffer(args[0])
          ? [args[0].toString("utf8").split("\r\n", 1)[0]] : []);
      const first = pool.setBlock(0, 0, { h: 1 }, { table: "t" });
      await oldEntered.wait;
      const ddl = route === "typed" ? pool.swapTables("t", "other") : route === "leased"
        ? pool.withClient((client) => client.execute(swap), { schemaChanges: true }) : pool.execute(swap);
      const second = pool.setBlock(1, 0, { h: 1 }, { table: "t" });
      const results = Promise.allSettled([first, ddl, second]);
      await nextTurn();
      assert.deepEqual(sent(), [old]);
      finishOld.open();
      await swapEntered.wait;
      await nextTurn();
      assert.deepEqual(sent(), [old, swap]);
      finishSwap.open();
      assert.deepEqual((await results).map(({ status }) => status), ["fulfilled", "fulfilled", "fulfilled"]);
      assert.deepEqual(sent(), [old, swap, "DESCRIBE t", later]);
      assert.deepEqual(encoded, [1n, 1n]);
      assert.equal(server.connections, 2);
    } finally {
      finishOld.open();
      finishSwap.open();
      await pool.close();
      await server.close();
    }
  });
}

test("a shared lease refuses raw and typed schema changes", async () => {
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : "+OK\r\n");
  const pool = new ChunkPool({ port: server.port, maxConnections: 2 });
  try {
    await pool.withClient(async (client) => {
      await assert.rejects(client.execute("SWAP TABLES t, other"), /schema changes require a pool schema method/);
      await assert.rejects(client.swapTables("t", "other"), /schema changes require a pool schema method/);
    });
    assert.deepEqual(server.requests.map(({ line }) => line), ["HELLO 3"]);
  } finally { await pool.close(); await server.close(); }
});

test("ChunkPool caps concurrent sockets at maxConnections", { timeout: 10000 }, async (t) => {
  const server = await startPingServer();
  const pool = new ChunkPool({ host: server.host, port: server.port, maxConnections: 2 });
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = Promise.allSettled([pool.ping(), pool.ping(), pool.ping()]);
    await server.waitForRequests(2);
    assert.equal(pool["waiters"].length, 1);
    assert.equal(server.totalConnections, 2);
    assert.equal(server.peakConnections, 2);
    assert.equal(server.requestCount, 2);

    server.respondNext();
    await server.waitForRequests(3);
    assert.equal(pool["waiters"].length, 0);
    assert.equal(server.totalConnections, 2);

    server.respondNext();
    server.respondNext();
    assert.deepEqual(await pending, Array(3).fill({ status: "fulfilled", value: "PONG" }));
  } finally {
    t.mock.timers.reset();
    await server.close();
    await pool.close();
  }
});

test("ChunkPool wakes queued waiters in FIFO order", async () => {
  const server = await startPingServer();
  try {
    const pool = new ChunkPool({
      host: server.host,
      port: server.port,
      maxConnections: 1,
      acquireTimeoutMs: 500,
    });

    const resolved: number[] = [];
    const first = pool.ping().then(() => {
      resolved.push(1);
    });
    const second = pool.ping().then(() => {
      resolved.push(2);
    });
    const third = pool.ping().then(() => {
      resolved.push(3);
    });

    await server.waitForRequests(1);
    server.respondNext();
    await first;

    await server.waitForRequests(2);
    assert.deepEqual(resolved, [1]);
    server.respondNext();
    await second;

    await server.waitForRequests(3);
    assert.deepEqual(resolved, [1, 2]);
    server.respondNext();
    await third;

    assert.deepEqual(resolved, [1, 2, 3]);
    assert.equal(server.totalConnections, 1);

    await pool.close();
  } finally {
    await server.close();
  }
});

test("ChunkPool times out queued acquires", { timeout: 10000 }, async (t) => {
  const server = await startPingServer();
  try {
    const pool = new ChunkPool({
      host: server.host,
      port: server.port,
      maxConnections: 1,
      commandTimeoutMs: 1000,
      acquireTimeoutMs: 50,
    });

    t.mock.timers.enable({ apis: ["setTimeout"] });
    const first = pool.ping();
    await server.waitForRequests(1);

    const rejection = assert.rejects(
      () => pool.ping(),
      (error: unknown) => {
        assert.ok(error instanceof ChunkTimeoutError);
        assert.equal((error as ChunkTimeoutError).command, "ACQUIRE");
        return true;
      },
    );

    t.mock.timers.tick(50);
    await rejection;
    assert.equal(pool["waiters"].length, 0);
    t.mock.timers.reset();
    server.respondNext();
    assert.equal(await first, "PONG");
    await pool.close();
  } finally {
    await server.close();
  }
});

test("ChunkPool close rejects queued waiters and drains active leases", async () => {
  const server = await startPingServer();
  try {
    const pool = new ChunkPool({
      host: server.host,
      port: server.port,
      maxConnections: 1,
      acquireTimeoutMs: 1000,
    });

    const first = pool.ping();
    await server.waitForRequests(1);

    const second = pool.ping();
    await wait(25);

    const closePromise = pool.close();

    await assert.rejects(
      () => second,
      (error: unknown) => {
        assert.ok(error instanceof ChunkConnectionError);
        assert.match((error as ChunkConnectionError).message, /pool is closing/);
        return true;
      },
    );

    server.respondNext();
    assert.equal(await first, "PONG");
    await closePromise;
  } finally {
    await server.close();
  }
});

test("ChunkClient clears stale buffered data after forced disconnect and can reconnect", async () => {
  const host = "127.0.0.1";
  let connectionCount = 0;
  const server = net.createServer((socket) => {
    connectionCount += 1;
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        const lineEnd = buffer.indexOf("\n");
        if (lineEnd === -1) {
          break;
        }
        const line = buffer.slice(0, lineEnd).replace(/\r$/, "");
        buffer = buffer.slice(lineEnd + 1);
        if (line.startsWith("HELLO 3")) {
          socket.write(FAKE_HELLO);
          continue;
        }
        if (line !== "PING") {
          socket.write("-ERR UNKNOWN_COMMAND unsupported\r\n");
          continue;
        }
        if (connectionCount === 1) {
          socket.write("+PO");
          setTimeout(() => {
            socket.destroy();
          }, 10);
          continue;
        }
        socket.write("+PONG\r\n");
      }
    });
    socket.on("error", () => {});
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("failed to determine reconnect test port");
  }

  const client = new ChunkClient({
    host,
    port: address.port,
    connectTimeoutMs: 500,
    commandTimeoutMs: 500,
  });

  try {
    await assert.rejects(
      () => client.ping(),
      (error: unknown) => {
        assert.ok(error instanceof ChunkConnectionError);
        return true;
      },
    );

    assert.equal(await client.ping(), "PONG");
    assert.equal(connectionCount, 2);
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
});

test("raw peer admission and fragments stay on one dedicated connection and close releases it", async () => {
  const hello = "REPLICATION HELLO 'g' 'identity' 'genesis' $1", member = Buffer.from("member record");
  let peer: Socket | undefined;
  let admitted = 0;
  const server = await startFakeServer(({ line, frames }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === hello) {
      assert.deepEqual(frames, [member]);
      if (peer) return "-ERR INVALID_ARGUMENT reason=duplicate_peer already admitted\r\n";
      peer = socket;
      admitted++;
      socket.on("end", () => { peer = undefined; });
      return "+OK\r\n";
    }
    if (line.startsWith("REPLICATION FETCH")) {
      assert.equal(socket, peer);
      return "+OK\r\n";
    }
    assert.notEqual(socket, peer);
    return "+PONG\r\n";
  });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    for (let i = 0; i < 2; i++) {
      const client = new ChunkClient({ port: server.port });
      try {
        await client.execute(hello, [member]);
        await client.execute("REPLICATION FETCH SNAPSHOT 1 6");
        await client.execute("REPLICATION FETCH SNAPSHOT 1 6 OFFSET 32768");
        await assert.rejects(pool.withClient((lease) => lease.execute(hello, [member])), /dedicated client/);
        assert.equal(await pool.ping(), "PONG");
      } finally { await client.close(); }
    }
    assert.equal(admitted, 2);
    assert.equal(server.connections, 3);
  } finally { await pool.close(); await server.close(); }
});
