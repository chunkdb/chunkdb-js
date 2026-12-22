import test from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkPool, ChunkProtocolError } from "../src/index";
import { describeReply, startFakeServer, watchPosition } from "./fake-server";
import { array, bulk, EPOCH, extendMap, helloWith, integer, map, NULL, push } from "./wire-fixtures";

const definition = { name: "by_h", column: "h", prefix: null, state: "ready" };
const indexes = array(map({ name: bulk("by_h"), column: bulk("h"), prefix: NULL, state: bulk("ready"), future: "#t\r\n" }));

test("CREATE INDEX and DROP INDEX invalidate typed and raw pooled schema caches", async () => {
  let indexed = false;
  let descriptions = 0;
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case "HELLO 3": return helloWith("secondary_indexes", "unknown_feature");
      case "CREATE INDEX IF NOT EXISTS by_h ON t (h)": indexed = true; return "+OK\r\n";
      case "DROP INDEX IF EXISTS by_h ON t": indexed = false; return "+OK\r\n";
      case "DESCRIBE t":
        descriptions += 1;
        return indexed ? extendMap(describeReply("u8"), { indexes, future: array() }) : describeReply("u8");
      case "GET BLOCK 0 0 FROM t COLUMNS id, h": return array(integer(3), integer(7));
      default: throw new Error(line);
    }
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  const pool = new ChunkPool({ port: server.port, table: "t", maxConnections: 1 });
  try {
    await client.createIndex("t", "by_h", "h", { ifNotExists: true });
    assert.deepEqual(client.serverInfo()?.features, ["secondary_indexes", "unknown_feature"]);
    assert.deepEqual((await client.describe()).indexes, [definition]);
    await client.dropIndex("t", "by_h", { ifExists: true });
    assert.equal((await client.describe()).indexes, undefined);

    assert.deepEqual(await pool.getBlock(0, 0), { id: 3, h: 7 });
    const before = descriptions;
    await pool.createIndex("t", "by_h", "h", { ifNotExists: true });
    await pool.getBlock(0, 0);
    assert.equal(descriptions, before + 1);
    const drop = "DROP INDEX IF EXISTS by_h ON t";
    await assert.rejects(pool.withClient((leased) => leased.execute(drop)), /schema changes require/);
    await pool.execute(drop);
    await pool.getBlock(0, 0);
    assert.equal(descriptions, before + 2);
    await assert.rejects(client.createIndex("t", "x".repeat(64), "h"), ChunkProtocolError);
  } finally { await client.close(); await pool.close(); await server.close(); }
});

test("catalog table alterations expose added and removed index definitions", async () => {
  const event = (revision: number, data: string) => push(bulk("catalog"), bulk(EPOCH), integer(revision), integer(0), NULL,
    array(map({ kind: bulk("table"), action: bulk("alter"), name: bulk("t"), table: NULL, data })),
    NULL, "#f\r\n");
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("secondary_indexes", "catalog_revision");
    if (line === "WATCH CATALOG") return watchPosition(EPOCH, 1) +
      event(2, extendMap(describeReply("u8"), { indexes })) + event(3, describeReply("u8"));
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watchCatalog();
    try {
      const added = (await watch.next()).value;
      assert.equal(added.kind, "catalog");
      assert.equal(added.events[0].action, "alter");
      assert.equal(added.events[0].data.type, "map");
      assert.deepEqual(added.events[0].indexes, [definition]);
      const dropped = (await watch.next()).value;
      assert.equal(dropped.kind, "catalog");
      assert.equal(dropped.events[0].indexes, undefined);
    } finally { await watch.close(); }
  } finally { await client.close(); await server.close(); }
});

test("CREATE INDEX emits a byte prefix and DESCRIBE preserves online progress and fencing", async () => {
  const building = array(map({ name: bulk("by_h"), column: bulk("h"), prefix: integer(16), state: bulk("building"),
    chunks_done: integer(5), chunks_total: integer(6), future: array() }));
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case "HELLO 3": return helloWith("secondary_indexes", "future_feature");
      case "CREATE INDEX IF NOT EXISTS by_h ON t (h PREFIX 16)": return "+OK\r\n";
      case "DESCRIBE t": return extendMap(describeReply("text(32)"), { indexes: building, fenced: bulk("recover me"), revision: NULL });
      default: throw new Error(line);
    }
  });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    await pool.createIndex("t", "by_h", "h", { ifNotExists: true, prefix: 16 });
    const schema = await pool.describe("t");
    assert.equal(schema.fenced, "recover me");
    assert.equal(schema.revision, null);
    assert.deepEqual(schema.indexes, [{ name: "by_h", column: "h", prefix: 16n, state: "building", chunksDone: 5n, chunksTotal: 6n }]);
  } finally { await pool.close(); await server.close(); }
});

test("a second connection reads index progress while CREATE INDEX is still running", async () => {
  let started!: () => void, finish!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  const built = new Promise<void>((resolve) => { finish = resolve; });
  let done = 0, state = "building";
  const server = await startFakeServer(async ({ line }) => {
    switch (line) {
      case "HELLO 3": return helloWith("secondary_indexes");
      case "CREATE INDEX by_h ON t (h)": started(); await built; state = "ready"; return "+OK\r\n";
      case "DESCRIBE t": return extendMap(describeReply("u8"), { indexes: array(map({ name: bulk("by_h"), column: bulk("h"), prefix: NULL,
        state: bulk(state), ...(state === "ready" ? {} : { chunks_done: integer(done), chunks_total: integer(6) }) })) });
      default: throw new Error(line);
    }
  });
  const builder = new ChunkClient({ port: server.port }), observer = new ChunkClient({ port: server.port });
  try {
    let settled = false;
    const create = builder.createIndex("t", "by_h", "h").finally(() => { settled = true; });
    await running;
    for (done of [2, 5]) {
      assert.deepEqual((await observer.describe("t")).indexes,
        [{ name: "by_h", column: "h", prefix: null, state: "building", chunksDone: BigInt(done), chunksTotal: 6n }]);
    }
    assert.equal(settled, false);
    finish();
    await create;
    assert.deepEqual((await observer.describe("t")).indexes, [{ name: "by_h", column: "h", prefix: null, state: "ready" }]);
  } finally { finish(); await builder.close(); await observer.close(); await server.close(); }
});

test("CREATE INDEX sends both prefix bounds and rejects invalid lengths before sending", async () => {
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case "HELLO 3": return helloWith("secondary_indexes");
      case "CREATE INDEX by_label ON t (label PREFIX 1)":
      case "CREATE INDEX IF NOT EXISTS by_payload ON t (payload PREFIX 256)": return "+OK\r\n";
      default: throw new Error(line);
    }
  });
  const client = new ChunkClient({ port: server.port });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    await client.createIndex("t", "by_label", "label", { prefix: 1 });
    await pool.createIndex("t", "by_payload", "payload", { ifNotExists: true, prefix: 256 });
    for (const prefix of [-1, 0, 1.5, 257, NaN, Infinity]) {
      await assert.rejects(client.createIndex("t", "by_label", "label", { prefix }), /1 through 256/);
    }
    await assert.rejects(pool.createIndex("t", "by_payload", "payload", { prefix: 257 }), /1 through 256/);
    assert.deepEqual(server.requests.map(({ line }) => line).filter((line) => line.startsWith("CREATE INDEX")), [
      "CREATE INDEX by_label ON t (label PREFIX 1)",
      "CREATE INDEX IF NOT EXISTS by_payload ON t (payload PREFIX 256)",
    ]);
  } finally { await client.close(); await pool.close(); await server.close(); }
});

test("catalog replay forwards exact marker and progress pushes and invalidates pooled schemas", async () => {
  const table = extendMap(describeReply("u8"), {
    dims: integer(2), epoch: bulk(EPOCH), chunk_columns: array(),
  });
  const user = map({ name: bulk("admin"), manages_users: "#t\r\n", requires_channel_binding: "#f\r\n",
    verifiers: integer(1), grants: map({ "*": bulk("ADMIN") }), server_rights: array(bulk("REPLICATION")) });
  const filters = map({ area: NULL, areas: NULL, column_ids: NULL, columns: NULL, no_before: "#f\r\n",
    chunks: "#f\r\n", channels: array(bulk("world.edit")) });
  const entry = (kind: string, name: string, table: string, data: string) =>
    map({ kind: bulk(kind), action: bulk("create"), name: bulk(name), table, data });
  const snapshot = push(bulk("catalog"), bulk(EPOCH), integer(2), integer(11), NULL, array(
    entry("table", "t", NULL, table),
    entry("user", "admin", NULL, user),
    entry("slot", "workers", bulk("t"), map({ filters, owner: NULL })),
  ), NULL, "#t\r\n", bulk("snapshot"));
  const progress = push(bulk("progress"), bulk(EPOCH), integer(3));
  let saved: string | null = null;
  let describes = 0;
  const server = await startFakeServer(({ line, frames }) => {
    switch (line) {
      case "HELLO 3": return helloWith("watch_catalog", "catalog_apply", "future");
      case "WATCH CATALOG": return watchPosition(EPOCH, 2) + snapshot + progress;
      case "UNWATCH": return "+OK\r\n";
      case "DESCRIBE t": describes += 1; return describeReply("u8");
      case "GET BLOCK 0 0 FROM t COLUMNS id, h": return array(integer(1), integer(2));
      case "APPLY CATALOG $1": {
        const wire = frames[0]?.toString();
        if (wire === progress && saved === null) {
          return "-ERR INVALID_ARGUMENT reason=catalog_snapshot_required APPLY CATALOG needs a whole catalog for this epoch\r\n";
        }
        assert.equal(wire, saved === null ? snapshot : progress);
        saved = map({ epoch: bulk(EPOCH), revision: integer(wire === snapshot ? 2 : 3), future: array() });
        return saved;
      }
      case "SHOW APPLIED CATALOG": return saved ?? NULL;
      case "SHOW STATUS":
        return map({ directory: map({ enabled: array(), compat: integer(0), ro_compat: integer(0), incompat: integer(0) }),
          tables: array(), activation_pending: "#f\r\n", applied_catalog: saved ?? NULL });
      default: throw new Error(line);
    }
  });
  const pool = new ChunkPool({ port: server.port, table: "t", maxConnections: 1 });
  try {
    assert.equal(await pool.showAppliedCatalog(), null);
    assert.equal((await pool.showStatus()).appliedCatalog, null);
    assert.deepEqual(await pool.getBlock(0, 0), { id: 1, h: 2 });
    const watch = await pool.watchCatalog();
    try {
      const catalog = await watch.next();
      if (catalog.done || catalog.value.kind !== "catalog") throw new Error("expected catalog");
      const event = catalog.value;
      assert.equal(event.marker, "snapshot");
      assert.equal(event.whole, true);
      assert.equal(event.events[0].tableSchema?.version, 1);
      assert.deepEqual(event.events[1].user?.serverRights, ["REPLICATION"]);
      assert.deepEqual(event.events[2].slot?.filters.channels, ["world.edit"]);
      const next = await watch.next();
      if (next.done || next.value.kind !== "progress") throw new Error("expected progress");
      await assert.rejects(pool.applyCatalog(next.value.wire!), { serverCode: "INVALID_ARGUMENT", reason: "catalog_snapshot_required" });
      assert.equal(await pool.showAppliedCatalog(), null);
      assert.deepEqual(await pool.getBlock(0, 0), { id: 1, h: 2 });
      assert.equal(describes, 2);
      assert.deepEqual(await pool.applyCatalog(event.wire!), { epoch: EPOCH, revision: 2n });
      assert.deepEqual(await pool.getBlock(0, 0), { id: 1, h: 2 });
      assert.equal(describes, 3);
      assert.deepEqual(await pool.applyCatalog(next.value.wire!), { epoch: EPOCH, revision: 3n });
      assert.deepEqual((await pool.showStatus()).appliedCatalog, { epoch: EPOCH, revision: 3n });
      assert.deepEqual(await pool.showAppliedCatalog(), { epoch: EPOCH, revision: 3n });
    } finally { await watch.close(); }
  } finally { await pool.close(); await server.close(); }
});

test("catalog markers distinguish empty snapshots, partial inventories and deltas, with exact frames", async () => {
  const markers = ["snapshot", "incomplete", "delta"];
  const frames = markers.map((marker, index) => push(bulk("catalog"), bulk(EPOCH), integer(index + 1), integer(1),
    NULL, array(), NULL, index === 0 ? "#t\r\n" : "#f\r\n", bulk(marker)));
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("watch_catalog", "catalog_apply");
    if (line === "WATCH CATALOG") return watchPosition(EPOCH, 1) + frames.join("");
    return "+OK\r\n";
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const watch = await client.watchCatalog();
    try {
      for (const [i, marker] of markers.entries()) {
        const event = (await watch.next()).value;
        assert.equal(event.kind, "catalog");
        assert.equal(event.marker, marker);
        assert.equal(event.whole, i === 0);
        assert.deepEqual(event.events, []);
        assert.deepEqual(event.wire, Buffer.from(frames[i]));
      }
    } finally { await watch.close(); }
  } finally { await client.close(); await server.close(); }
});

test("catalog rejects malformed markers and conflicting snapshot flags", async () => {
  const invalid = [bulk("delta"), bulk("incomplete"), bulk("unknown"), integer(1)];
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("watch_catalog");
    if (line === "WATCH CATALOG") return watchPosition(EPOCH, 1) +
      push(bulk("catalog"), bulk(EPOCH), integer(1), integer(1), NULL, array(), NULL, "#t\r\n", invalid.shift()!);
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    while (invalid.length) {
      const watch = await client.watchCatalog();
      try { await assert.rejects(watch.next(), ChunkProtocolError); } finally { await watch.close(); }
    }
  } finally { await client.close(); await server.close(); }
});

test("an unavailable frontier without a fence and an exact uint64 slot budget permit typed reads", async () => {
  const budget = 9007199254740993n;
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("slot_filters");
    if (line === "DESCRIBE t") return extendMap(describeReply("u8").replace(integer(1073741824), integer(budget)), { revision: NULL });
    if (line === "GET BLOCK 0 0 FROM t COLUMNS id, h") return array(integer(1), integer(2));
    if (line === "ALTER TABLE t SET slot_max_bytes = " + budget) return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    const schema = await client.describe();
    assert.equal(schema.revision, null);
    assert.equal(schema.fenced, undefined);
    assert.equal(schema.options.slotMaxBytesExact, budget);
    assert.throws(() => schema.options.slotMaxBytes, /read slotMaxBytesExact/);
    assert.equal({ ...schema.options }.slotMaxBytesExact, budget);
    for (const value of [Number(budget), -1n, 1n << 64n]) {
      await assert.rejects(client.alterTable("t", { kind: "setOption", option: "slotMaxBytes", value }), /uint64/);
    }
    await client.alterTable("t", { kind: "setOption", option: "slotMaxBytes", value: budget });
    assert.deepEqual(await client.getBlock(0, 0), { id: 1, h: 2 });
  } finally { await client.close(); await server.close(); }
});
