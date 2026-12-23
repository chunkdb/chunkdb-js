import test from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkPool, ChunkProtocolError, parseReply } from "../src/index";
import { aggregateFunctions, aggregateSelector, parseAggregate, parseAggregateRows, parseMigrations, parseTableStats, userLimitsClause } from "../src/statements";
import { filterClause } from "../src/watch";
import { FAKE_HELLO, startFakeServer } from "./fake-server";

const bulk = (text: string) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`;
const map = (fields: Record<string, string>) => `%${Object.keys(fields).length}\r\n${Object.entries(fields).map(([key, value]) => bulk(key) + value).join("")}`;
const parsed = (wire: string) => parseReply(Buffer.from(wire))!.reply;
const EPOCH = "0123456789abcdef0123456789abcdef";

test("AGGREGATE statements cover chunk, box and ball selectors in two and three dimensions", () => {
  assert.equal(aggregateSelector({ chunk: [1, -2] }), "CHUNK 1 -2");
  assert.equal(aggregateSelector({ chunk: [1n, 2, -(1n << 63n)] }), "CHUNK 1 2 -9223372036854775808");
  assert.equal(aggregateSelector({ cx0: 0, cy0: 0, cx1: 1, cy1: 0 }), "AREA 0 0 TO 1 0");
  assert.equal(aggregateSelector({ cx0: 0, cy0: 0, cz0: 0, cx1: 1, cy1: 1, cz1: 2n }), "AREA 0 0 0 TO 1 1 2");
  assert.equal(aggregateSelector({ cx: 0, cy: 1, radius: 2 }), "AREA AROUND 0 1 RADIUS 2");
  assert.equal(aggregateSelector({ cx: 0, cy: 1, cz: 2, radius: 3 }), "AREA AROUND 0 1 2 RADIUS 3");
  assert.throws(() => aggregateSelector({ cx: 0, cy: 0, radius: -1 }), ChunkProtocolError);
  assert.throws(() => aggregateSelector({ chunk: [1] as unknown as [number, number] }), ChunkProtocolError);
  assert.equal(aggregateFunctions([{ fn: "count" }, { fn: "sum", column: "h" }, { fn: "avg", column: "d" }]), "COUNT(*), SUM(h), AVG(d)");
  assert.throws(() => aggregateFunctions([]), ChunkProtocolError);
  assert.throws(() => aggregateFunctions([{ fn: "sum", column: "H;" }]), ChunkProtocolError);
  assert.throws(() => aggregateFunctions([{ fn: "median" } as never]), ChunkProtocolError);
});

test("AGGREGATE replies keep exact integers, doubles and nulls", () => {
  const result = parseAggregate(parsed(map({
    "count(*)": ":3\r\n", "sum(u)": "(36893488147419103230\r\n", "avg(d)": ",1.5\r\n", "min(d)": "_\r\n", future: "*0\r\n",
  })), ["count(*)", "sum(u)", "avg(d)", "min(d)"]);
  assert.deepEqual(result, { "count(*)": 3n, "sum(u)": 36893488147419103230n, "avg(d)": 1.5, "min(d)": null });
  assert.deepEqual(Object.keys(result), ["count(*)", "sum(u)", "avg(d)", "min(d)"]);
  assert.throws(() => parseAggregate(parsed(map({ "count(*)": ":3\r\n" })), ["count(*)", "sum(u)"]), ChunkProtocolError);
  assert.throws(() => parseAggregate(parsed(map({ "count(*)": bulk("3") })), ["count(*)"]), ChunkProtocolError);
  assert.throws(() => parseAggregate(parsed("*0\r\n"), ["count(*)"]), ChunkProtocolError);
  const rows2D = parseAggregateRows(parsed("*1\r\n*5\r\n:0\r\n:0\r\n:2\r\n:17\r\n*0\r\n"), 2, 2);
  const rows3D = parseAggregateRows(parsed("*1\r\n*5\r\n:1\r\n:0\r\n:-4\r\n:1\r\n_\r\n"), 2, 3);
  assert.deepEqual(rows2D, [{ cx: 0n, cy: 0n, values: [2n, 17n] }]);
  assert.deepEqual(rows3D, [{ cx: 1n, cy: 0n, cz: -4n, values: [1n, null] }]);
  assert.deepEqual(parseAggregateRows(parsed("*0\r\n"), 1, 2), []);
  assert.throws(() => parseAggregateRows(parsed("*1\r\n*2\r\n:0\r\n:0\r\n"), 1, 2), ChunkProtocolError);
  assert.throws(() => parseAggregateRows(parsed("*1\r\n*3\r\n,0.5\r\n:0\r\n:1\r\n"), 1, 2), ChunkProtocolError);
});

test("statement helpers decode stats and migrations and check limits", () => {
  assert.deepEqual(parseTableStats(parsed(map({ epoch: bulk(EPOCH), revision: "_\r\n", dims: ":3\r\n", tombstones: ":2\r\n", retained_deletion_floor: ":18446744073709551615\r\n" }))),
    { epoch: EPOCH, revision: null, dims: 3, tombstones: 2n, retainedDeletionFloor: (1n << 64n) - 1n });
  assert.throws(() => parseTableStats(parsed(map({ epoch: bulk(EPOCH), revision: ":1\r\n", dims: ":4\r\n", tombstones: ":0\r\n", retained_deletion_floor: ":0\r\n" }))), ChunkProtocolError);
  assert.deepEqual(parseMigrations(parsed(`*1\r\n${map({ name: bulk("m1"), applied_ms: ":5\r\n", user: "_\r\n", statement: bulk("DROP TABLE t") })}`)),
    [{ name: "m1", appliedMs: 5n, user: null, statement: "DROP TABLE t" }]);
  assert.throws(() => parseMigrations(parsed(`*1\r\n${map({ name: bulk("m1") })}`)), ChunkProtocolError);
  assert.equal(userLimitsClause({ maxConnections: 4, statementsPerSec: 200 }), "LIMIT max_connections = 4, statements_per_sec = 200");
  assert.equal(userLimitsClause({ statementsPerSec: 0 }), "LIMIT statements_per_sec = 0");
  assert.throws(() => userLimitsClause({}), ChunkProtocolError);
  assert.throws(() => userLimitsClause({ statementsPerSec: 65537 }), ChunkProtocolError);
  assert.throws(() => userLimitsClause({ maxConnections: -1 }), ChunkProtocolError);
});

test("SHOW MIGRATIONS decodes a unit, preserves step order, and accepts an unparsed record", async () => {
  const steps = ["CREATE TABLE t (n u8)", "ALTER TABLE t ADD COLUMN label text(32) NULL"];
  const statement = steps.join("; ");
  const record = (name: string, user: string, statement: string, steps: string) =>
    map({ name: bulk(name), applied_ms: ":9007199254740993\r\n", user, statement: bulk(statement), outcome: bulk("applied"), steps });
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === `MIGRATE 'setup' ${statement}`) return "+applied\r\n";
    assert.equal(line, "SHOW MIGRATIONS");
    return "*2\r\n" + record("setup", bulk(""), statement, "*2\r\n" + steps.map(bulk).join("")) +
      record("old", "_\r\n", "DROP TABLE old", "_\r\n");
  });
  const client = new ChunkClient({ port: server.port });
  try {
    assert.deepEqual(await client.migrate([{ name: "setup", statement }]), [{ name: "setup", status: "applied" }]);
    assert.deepEqual(await client.listMigrations(), [
      { name: "setup", appliedMs: 9007199254740993n, user: "", statement, outcome: "applied", steps },
      { name: "old", appliedMs: 9007199254740993n, user: null, statement: "DROP TABLE old", outcome: "applied", steps: null },
    ]);
    assert.throws(() => parseMigrations(parsed("*1\r\n" + record("bad", "_\r\n", statement, ":2\r\n"))), ChunkProtocolError);
  } finally { await client.close(); await server.close(); }
});

test("table statistics retain every server byte counter and open transaction count", () => {
  const stats = parseTableStats(parsed(map({
    epoch: bulk(EPOCH), revision: ":7\r\n", dims: ":3\r\n", chunks: ":2\r\n", present_blocks: ":7\r\n", tombstones: ":1\r\n",
    retained_deletion_floor: ":0\r\n", loaded_chunks: ":2\r\n", cache_bytes: ":9007199254740993\r\n",
    history_bytes: ":120\r\n", open_transactions: ":1\r\n", files: ":10\r\n", disk_bytes: ":200\r\n",
    image_bytes: ":50\r\n", wal_bytes: ":40\r\n", archive_bytes: ":30\r\n", index_bytes: ":20\r\n",
    slots: ":2\r\n", watches: ":1\r\n", feed_bytes: ":0\r\n",
    wal_archive_bytes: "(18446744073709551615\r\n", wal_archive_state: bulk("available"), future: "*0\r\n",
  })));
  assert.deepEqual(stats, { epoch: EPOCH, revision: 7n, dims: 3, chunks: 2n, presentBlocks: 7n, tombstones: 1n, retainedDeletionFloor: 0n,
    loadedChunks: 2n, cacheBytes: 9007199254740993n, historyBytes: 120n, openTransactions: 1n, files: 10n, diskBytes: 200n,
    imageBytes: 50n, walBytes: 40n, archiveBytes: 30n, indexBytes: 20n, walArchiveBytes: 18446744073709551615n, walArchiveState: "available", slots: 2n, watches: 1n, feedBytes: 0n });
});

test("unavailable continuous archive bytes are null, independent of local feed archive bytes", () => {
  for (const state of ["disabled", "unavailable"]) {
    const stats = parseTableStats(parsed(map({
      epoch: bulk(EPOCH), revision: "_\r\n", dims: ":2\r\n", tombstones: ":0\r\n", retained_deletion_floor: ":0\r\n",
      archive_bytes: ":64\r\n", wal_archive_bytes: "_\r\n", wal_archive_state: bulk(state),
    })));
    assert.equal(stats.archiveBytes, 64n);
    assert.equal(stats.walArchiveBytes, null);
    assert.equal(stats.walArchiveState, state);
  }
});

test("CHECK TABLE and BACKUP SKIP DAMAGED preserve coordinates and file diagnostics", async () => {
  const expected = { chunk: [-9223372036854775808n, 2n, -3n], file: "C_-9223372036854775808_2_-3.chk",
    code: "chunk_image_invalid", detail: "not a 2.0 chunk image (bad magic)" };
  const damage = { chunk: "*3\r\n:-9223372036854775808\r\n:2\r\n:-3\r\n",
    file: bulk(expected.file), code: bulk(expected.code), detail: bulk(expected.detail) };
  const summary = { tables: ":1\r\n", files: ":2\r\n", bytes: ":3\r\n",
    cuts: "*1\r\n" + map({ table: bulk("t"), epoch: bulk(EPOCH), revision: ":7\r\n" }) };
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case "HELLO 3": return FAKE_HELLO;
      case "CHECK TABLE t": return map({ chunks: ":0\r\n", damaged: "*0\r\n" });
      case "CHECK TABLE t CHUNK -9223372036854775808 2 -3":
      case "CHECK TABLE t AREA AROUND -9223372036854775808 2 -3 RADIUS 1":
        return map({ chunks: ":1\r\n", damaged: "*1\r\n" + map(damage) });
      case "CHECK TABLE malformed": return map({ chunks: ":1\r\n", damaged: "*1\r\n" + map({ ...damage, chunk: "*1\r\n:1\r\n" }) });
      case "BACKUP TO 'snap' SKIP DAMAGED": return map({ ...summary, skipped: "*1\r\n" + map({ table: bulk("t"), ...damage }) });
      case "BACKUP TO 'clean' SKIP DAMAGED": return map({ ...summary, skipped: "*0\r\n" });
      case "BACKUP TO 'missing' SKIP DAMAGED": return map(summary);
      case "BACKUP TO 'member'": return map({ ...summary, replication: map({ group_id: bulk(EPOCH), member_id: bulk("b"), term: ":3\r\n", index: ":9007199254740993\r\n" }) });
      default: throw new Error(line);
    }
  });
  const client = new ChunkClient({ port: server.port });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    assert.deepEqual(await client.checkTable("t"), { chunks: 0n, damaged: [] });
    assert.deepEqual(await pool.checkTable("t", { chunk: [-9223372036854775808n, 2, -3] }), { chunks: 1n, damaged: [expected] });
    assert.deepEqual(await client.checkTable("t", { cx: -9223372036854775808n, cy: 2, cz: -3, radius: 1 }), { chunks: 1n, damaged: [expected] });
    assert.deepEqual((await pool.backup("snap", { skipDamaged: true })).skipped, [{ table: "t", ...expected }]);
    assert.deepEqual((await client.backup("clean", { skipDamaged: true })).skipped, []);
    await assert.rejects(client.backup("missing", { skipDamaged: true }), ChunkProtocolError);
    assert.deepEqual((await client.backup("member")).replication, { groupId: EPOCH, memberId: "b", term: 3n, index: 9007199254740993n });
    await assert.rejects(client.checkTable("malformed"), ChunkProtocolError);
  } finally { await client.close(); await pool.close(); await server.close(); }
});

test("WATCH takes several areas in two or three dimensions", () => {
  assert.equal(filterClause({ areas: [{ cx0: 0, cy0: 0, cx1: 1, cy1: 1 }, { cx0: 5, cy0: -2, cx1: 6, cy1: -1 }] }), " AREA 0 0 TO 1 1, AREA 5 -2 TO 6 -1");
  assert.equal(filterClause({ areas3D: [{ cx0: 0, cy0: 0, cz0: 0, cx1: 1, cy1: 1, cz1: 1 }, { cx0: 2, cy0: 2, cz0: 2, cx1: 2, cy1: 2, cz1: 2 }], chunks: true }),
    " AREA 0 0 0 TO 1 1 1, AREA 2 2 2 TO 2 2 2 CHUNKS");
  assert.equal(filterClause({ area: { cx0: 0, cy0: 0, cx1: 1, cy1: 1 } }), " AREA 0 0 TO 1 1");
  assert.throws(() => filterClause({ areas: [] }), ChunkProtocolError);
  assert.throws(() => filterClause({ areas: Array.from({ length: 65 }, () => ({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 })) }), ChunkProtocolError);
  assert.throws(() => filterClause({ area: { cx0: 0, cy0: 0, cx1: 0, cy1: 0 }, areas: [{ cx0: 0, cy0: 0, cx1: 0, cy1: 0 }] }), ChunkProtocolError);
  assert.throws(() => filterClause({ areas: [{ cx0: 1, cy0: 0, cx1: 0, cy1: 0 }] }), ChunkProtocolError);
});

test("client and pool send the statement helpers and decode their replies", async () => {
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case "HELLO 3": return FAKE_HELLO;
      case "AGGREGATE AREA 0 0 TO 1 0 FROM t COUNT(*), SUM(h)": return map({ "count(*)": ":3\r\n", "sum(h)": ":14\r\n" });
      case "AGGREGATE CHUNK 0 0 FROM t COUNT(*) BY CHUNK": return "*1\r\n*3\r\n:0\r\n:0\r\n:2\r\n";
      case "SHOW TABLE STATS t": return map({ epoch: bulk(EPOCH), revision: ":7\r\n", dims: ":2\r\n", tombstones: ":1\r\n", retained_deletion_floor: ":0\r\n" });
      case "COMPACT TOMBSTONES t BEFORE 7": return ":7\r\n";
      case "RECOVER TABLE t": case "SWAP TABLES t, u": case "RELOAD TLS": case "ALTER USER bot LIMIT max_connections = 4": return "+OK\r\n";
      case "BACKUP TO 'snap'": return map({ tables: ":1\r\n", files: ":2\r\n", bytes: ":3\r\n", cuts: `*1\r\n${map({ table: bulk("t"), epoch: bulk(EPOCH), revision: ":7\r\n" })}` });
      case "RESTORE TABLE t FROM 'snap' AS t2": return map({ table: bulk("t2"), epoch: bulk(EPOCH), parent_epoch: bulk(EPOCH), fork_revision: ":7\r\n", files: ":2\r\n", bytes: ":3\r\n" });
      case "SHOW MIGRATIONS": return "*0\r\n";
      default: throw new Error(`unexpected ${line}`);
    }
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  const pool = new ChunkPool({ port: server.port, table: "t", maxConnections: 1 });
  try {
    for (const c of [client, pool]) {
      assert.deepEqual(await c.aggregate({ cx0: 0, cy0: 0, cx1: 1, cy1: 0 }, [{ fn: "count" }, { fn: "sum", column: "h" }]), { "count(*)": 3n, "sum(h)": 14n });
      assert.deepEqual(await c.aggregateByChunk({ chunk: [0, 0] }, [{ fn: "count" }]), [{ cx: 0n, cy: 0n, values: [2n] }]);
      assert.deepEqual(await c.tableStats("t"), { epoch: EPOCH, revision: 7n, dims: 2, tombstones: 1n, retainedDeletionFloor: 0n });
      assert.equal(await c.compactTombstones("t", 7n), 7n);
      await c.recoverTable("t");
      await c.swapTables("t", "u");
      await c.reloadTls();
      await c.setUserLimits("bot", { maxConnections: 4 });
      assert.deepEqual(await c.backup("snap"), { tables: 1n, files: 2n, bytes: 3n, cuts: [{ table: "t", epoch: EPOCH, revision: 7n }] });
      assert.deepEqual(await c.restoreTable("t", "snap", { as: "t2" }), { table: "t2", epoch: EPOCH, parentEpoch: EPOCH, forkRevision: 7n, files: 2n, bytes: 3n });
      assert.deepEqual(await c.listMigrations(), []);
    }
    await assert.rejects(client.compactTombstones("t", -1n), ChunkProtocolError);
    await assert.rejects(client.backup("a\nb"), ChunkProtocolError);
  } finally {
    await client.close();
    await pool.close();
    await server.close();
  }
});

test("table and user DDL emit guards, checks, null expiry and atomic grants", async () => {
  const expected = [
    "CREATE TABLE IF NOT EXISTS t (n u8 NULL CHECK (n < 9)) CHECK bounded (n > 0) WITH expire_column = NULL",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS value u8",
    "ALTER TABLE t DROP COLUMN IF EXISTS value",
    "ALTER TABLE t ALTER COLUMN n SET DEFAULT NULL",
    "DROP TABLE IF EXISTS t",
    "CREATE USER IF NOT EXISTS bot VERIFIER $1 MANAGES USERS REQUIRE CHANNEL BINDING",
    "GRANT ADMIN, MONITOR, BACKUP ON * TO bot",
    "REVOKE READ, WRITE ON worlds_* FROM bot",
    "ALTER USER bot LIMIT max_connections = 18446744073709551615, statements_per_sec = 65536",
    "DROP USER IF EXISTS bot",
  ];
  const server = await startFakeServer(({ line, frames }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    assert.equal(line, expected.shift());
    if (line.startsWith("CREATE USER")) {
      assert.equal(frames.length, 1);
      assert.match(frames[0]!.toString("utf8"), /^SCRAM-SHA-256\$4096:/);
    }
    return "+OK\r\n";
  });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    await pool.createTable("t", { ifNotExists: true, columns: [{ name: "n", type: "u8", nullable: true, checks: [{ condition: "n < 9" }] }],
      checks: [{ name: "bounded", condition: "n > 0" }], options: { expireColumn: null } });
    await pool.alterTable("t", { kind: "addColumn", column: { name: "value", type: "u8" }, ifNotExists: true });
    await pool.alterTable("t", { kind: "dropColumn", column: "value", ifExists: true });
    await pool.alterTable("t", { kind: "setDefault", column: "n", value: null });
    await pool.dropTable("t", { ifExists: true });
    await pool.createUser("bot", "password", { ifNotExists: true, managesUsers: true, requiresChannelBinding: true });
    await pool.grant(["ADMIN", "MONITOR", "BACKUP"], "*", "bot");
    await pool.revoke(["READ", "WRITE"], "worlds_*", "bot");
    await pool.setUserLimits("bot", { maxConnections: (1n << 64n) - 1n, statementsPerSec: 65536 });
    await pool.dropUser("bot", { ifExists: true });
    assert.deepEqual(expected, []);
    await assert.rejects(pool.grant(["READ", "BACKUP"], "t", "bot"), /server right/);
  } finally { await pool.close(); await server.close(); }
});

test("raw APPLY GROUP preserves the server refusal and keeps the session after drained frames", async () => {
  const wire = Buffer.from(">3\r\n" + bulk("progress") + bulk(EPOCH) + ":5\r\n");
  const server = await startFakeServer(({ line, frames }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "PING") return "+PONG\r\n";
    assert.equal(line, "APPLY GROUP $1 $2");
    assert.deepEqual(frames, [wire, wire]);
    return "-ERR INVALID_ARGUMENT reason=invalid_argument APPLY GROUP requires commit group replication, which is not available yet\r\n";
  });
  const client = new ChunkClient({ port: server.port });
  try {
    await assert.rejects(client.execute("APPLY GROUP $1 $2", [wire, wire]), {
      command: "APPLY GROUP", serverCode: "INVALID_ARGUMENT", reason: "invalid_argument",
    });
    assert.equal(await client.ping(), "PONG");
    assert.equal(server.connections, 1);
  } finally { await client.close(); await server.close(); }
});

test("AGGREGATE BY CHUNK decodes the selector and function arity that went on the wire", async () => {
  const selector = { cx: 0, cy: 0, cz: 0, radius: 0 };
  const functions: Array<{ fn: "count" } | { fn: "sum"; column: string }> = [{ fn: "count" }];
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    assert.equal(line, "AGGREGATE AREA AROUND 0 0 0 RADIUS 0 FROM t COUNT(*) BY CHUNK");
    Reflect.deleteProperty(selector, "cz");
    functions.push({ fn: "sum", column: "value" });
    return "*1\r\n*4\r\n:0\r\n:0\r\n:0\r\n:1\r\n";
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    assert.deepEqual(await client.aggregateByChunk(selector, functions), [{ cx: 0n, cy: 0n, cz: 0n, values: [1n] }]);
  } finally { await client.close(); await server.close(); }
});
