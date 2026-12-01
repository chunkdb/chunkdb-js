import test from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkPool, ChunkProtocolError, ChunkServerError } from "../src/index";
import { describeReply, FAKE_HELLO, startFakeServer, watchPosition } from "./fake-server";

const epoch = "0123456789abcdef0123456789abcdef";
const bulk = (value: string) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
const map = (fields: Record<string, string>) =>
  `%${Object.keys(fields).length}\r\n${Object.entries(fields).map(([key, value]) => bulk(key) + value).join("")}`;
function slot(fields: Record<string, string> = {}): string {
  const values = { table: bulk("t"), name: bulk("consumer"), epoch: bulk(epoch), acked: ":9007199254740993\r\n",
    retained_bytes: ":18446744073709551615\r\n", lost: "#t\r\n", ...fields };
  return `*1\r\n%${Object.keys(values).length}\r\n${Object.entries(values).map(([key, value]) => bulk(key) + value).join("")}`;
}

test("slot management quotes names and preserves exact typed positions on client and pool", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "CREATE SLOT 'consumer' ON t" || line === "DROP SLOT 'consumer' ON t") return "+OK\r\n";
    if (line === "SHOW SLOTS" || line === "SHOW SLOTS ON t") return slot();
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    for (const api of [client, pool]) {
      await api.createSlot("t", "consumer");
      const expected = [{ table: "t", name: "consumer", epoch, acked: 9007199254740993n, retainedBytes: 18446744073709551615n, lost: true }];
      assert.deepEqual(await api.listSlots(), expected);
      assert.deepEqual(await api.listSlots("t"), expected);
      await api.dropSlot("t", "consumer");
    }
  } finally { await client.close(); await pool.close(); await server.close(); }
});

test("slot names and table names are checked before sending commands", async () => {
  const server = await startFakeServer(() => { throw new Error("unexpected connection"); });
  const client = new ChunkClient({ port: server.port });
  try {
    for (const name of ["", "a".repeat(64), "a' ON t\r\nPING", "Upper", "../consumer"]) {
      await assert.rejects(client.createSlot("t", name), ChunkProtocolError);
      await assert.rejects(client.dropSlot("t", name), ChunkProtocolError);
      await assert.rejects(client.watch("t", { slot: name }), ChunkProtocolError);
    }
    await assert.rejects(client.createSlot("t\r\nPING", "consumer"), ChunkProtocolError);
    await assert.rejects(client.listSlots("t\r\nPING"), ChunkProtocolError);
    assert.equal(server.connections, 0);
  } finally { await client.close(); await server.close(); }
});

test("SHOW SLOTS rejects malformed maps and uint64 fields", async () => {
  const replies = ["_\r\n", "*1\r\n_\r\n", slot({ acked: ":-1\r\n" }), slot({ retained_bytes: ":18446744073709551616\r\n" }),
    slot({ lost: ":1\r\n" }), slot({ epoch: bulk("bad") }), slot({ name: bulk("a".repeat(64)) }),
    slot().replace("%6", "%5").replace(bulk("acked") + ":9007199254740993\r\n", ""),
    slot().replace("%6", "%7") + bulk("acked") + ":1\r\n"];
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : replies.shift()!);
  const client = new ChunkClient({ port: server.port });
  try {
    while (replies.length !== 0) await assert.rejects(client.listSlots(), ChunkProtocolError);
  } finally { await client.close(); await server.close(); }
});

test("slot management preserves server errors", async () => {
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : "-ERR NO_TABLE unknown table\r\n");
  const client = new ChunkClient({ port: server.port });
  try {
    for (const request of [() => client.createSlot("t", "consumer"), () => client.dropSlot("t", "consumer"), () => client.listSlots("t")]) {
      await assert.rejects(request(), (error: unknown) => error instanceof ChunkServerError && error.serverCode === "NO_TABLE");
    }
  } finally { await client.close(); await server.close(); }
});

test("createSlot renders OWNER after the filters and checks the user name", async () => {
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : "+OK\r\n");
  const client = new ChunkClient({ port: server.port });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    await client.createSlot("t", "consumer", { owner: "reader" });
    await pool.createSlot("t", "consumer", { ifNotExists: true, noBefore: true, owner: "_reader_2" });
    for (const owner of ["", "Reader", "reader x", "reader\r\nPING", "a-b"]) {
      await assert.rejects(client.createSlot("t", "consumer", { owner }), ChunkProtocolError);
    }
    assert.deepEqual(server.requests.map(({ line }) => line).filter((line) => line.startsWith("CREATE SLOT")), [
      "CREATE SLOT 'consumer' ON t OWNER reader",
      "CREATE SLOT IF NOT EXISTS 'consumer' ON t NO BEFORE OWNER _reader_2",
    ]);
  } finally { await client.close(); await pool.close(); await server.close(); }
});

test("SHOW SLOTS parses a shown, hidden or absent owner and rejects a malformed one", async () => {
  const replies = [slot({ owner: bulk("reader") }), slot({ owner: "_\r\n" }), slot(), slot({ owner: bulk("Bad name") }), slot({ owner: ":1\r\n" })];
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : replies.shift()!);
  const client = new ChunkClient({ port: server.port });
  try {
    assert.equal((await client.listSlots())[0].owner, "reader");
    assert.equal((await client.listSlots())[0].owner, null);
    assert.equal("owner" in (await client.listSlots())[0], false);
    await assert.rejects(client.listSlots(), ChunkProtocolError);
    await assert.rejects(client.listSlots(), ChunkProtocolError);
  } finally { await client.close(); await server.close(); }
});

test("SHOW SLOTS distinguishes several areas, one area and the whole table", async () => {
  const filters = (area: string, areas: string) => `%6\r\n${bulk("area")}${area}${bulk("areas")}${areas}` +
    `${bulk("columns")}_\r\n${bulk("column_ids")}_\r\n${bulk("no_before")}#f\r\n${bulk("chunks")}#t\r\n`;
  const first = "*6\r\n:-9223372036854775808\r\n:0\r\n:1\r\n:-1\r\n:2\r\n:3\r\n";
  const second = "*6\r\n:4\r\n:5\r\n:6\r\n:7\r\n:8\r\n:9223372036854775807\r\n";
  const one = [-9223372036854775808n, 0n, 1n, -1n, 2n, 3n];
  const replies = [
    slot({ filters: filters("_\r\n", "*2\r\n" + first + second), peer: bulk("[::1]:4242"), last_ack_ms: ":9007199254740993\r\n" }),
    slot({ filters: filters(first, "*1\r\n" + first), peer: "_\r\n", last_ack_ms: "_\r\n" }),
    slot({ filters: filters("_\r\n", "_\r\n"), peer: "_\r\n", last_ack_ms: "_\r\n" }),
    slot({ filters: filters(first, "*1\r\n" + second) }),
    slot({ filters: filters("_\r\n", "*2\r\n" + first + "*4\r\n:0\r\n:0\r\n:0\r\n:0\r\n") }),
    slot({ last_ack_ms: ":-1\r\n" }),
    slot({ peer: ":1\r\n" }),
  ];
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : replies.shift()!);
  const client = new ChunkClient({ port: server.port });
  try {
    const [multi] = await client.listSlots();
    assert.equal(multi.filters?.area, null);
    assert.deepEqual(multi.filters?.areas, [one, [4n, 5n, 6n, 7n, 8n, 9223372036854775807n]]);
    assert.equal(multi.peer, "[::1]:4242");
    assert.equal(multi.lastAckMs, 9007199254740993n);
    const [single] = await client.listSlots();
    assert.deepEqual(single.filters?.area, one);
    assert.deepEqual(single.filters?.areas, [one]);
    assert.equal(single.peer, null);
    assert.equal(single.lastAckMs, null);
    const [whole] = await client.listSlots();
    assert.equal(whole.filters?.area, null);
    assert.equal(whole.filters?.areas, null);
    while (replies.length > 0) await assert.rejects(client.listSlots(), ChunkProtocolError);
  } finally { await client.close(); await server.close(); }
});

test("SHOW SLOTS refuses an oversized area count before decoding its entries", async () => {
  const filters = `%6\r\n${bulk("area")}_\r\n${bulk("areas")}*65\r\n${"_\r\n".repeat(65)}` +
    `${bulk("columns")}_\r\n${bulk("column_ids")}_\r\n${bulk("no_before")}#f\r\n${bulk("chunks")}#f\r\n`;
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : slot({ filters }));
  const client = new ChunkClient({ port: server.port });
  try {
    await assert.rejects(client.listSlots(), (error: unknown) => error instanceof ChunkProtocolError && error.message.includes("invalid area list"));
  } finally { await client.close(); await server.close(); }
});

test("slots accept several areas and a partition count and list each written position", async () => {
  const position = 9007199254740993n;
  const attached = map({ partition: ":0\r\n", acked: `:${position + 1n}\r\n`, attached: "#t\r\n",
    peer: bulk("[::1]:4242"), last_ack_ms: ":123\r\n" });
  const idle = map({ partition: ":1\r\n", acked: `:${position}\r\n`, attached: "#f\r\n", peer: "_\r\n", last_ack_ms: "_\r\n" });
  const filters = map({ area: "_\r\n", areas: "*2\r\n*4\r\n:0\r\n:0\r\n:1\r\n:1\r\n*4\r\n:3\r\n:3\r\n:4\r\n:4\r\n",
    columns: "_\r\n", column_ids: "_\r\n", no_before: "#f\r\n", chunks: "#f\r\n" });
  const record = { table: bulk("t"), name: bulk("consumer"), epoch: bulk(epoch), acked: `:${position}\r\n`,
    revision: `:${position + 2n}\r\n`, lag_revisions: ":2\r\n", retained_bytes: ":10\r\n", attached: "#t\r\n",
    peer: bulk("[::1]:4242"), last_ack_ms: ":123\r\n", lost: "#f\r\n", lost_reason: "_\r\n", filters,
    owner: "_\r\n", partitions: "*2\r\n" + attached + idle };
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "CREATE SLOT 'consumer' ON t AREA 0 0 TO 1 1, AREA 3 3 TO 4 4 PARTITIONS 2") return "+OK\r\n";
    if (line === "SHOW SLOTS ON t") return "*1\r\n" + map(record);
    if (line === "SHOW SLOTS ON t PREFIX 'bad'") return "*1\r\n" + map({ ...record, name: bulk("bad"), partitions: "*2\r\n" + attached + attached });
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    await client.createSlot("t", "consumer", { partitions: 2, areas: [{ cx0: 0, cy0: 0, cx1: 1, cy1: 1 }, { cx0: 3, cy0: 3, cx1: 4, cy1: 4 }] });
    for (const partitions of [0, 257, 1.5]) await assert.rejects(client.createSlot("t", "consumer", { partitions }), ChunkProtocolError);
    for (const partitions of [[], [0, 0], [-1], [256], [0.5]]) {
      await assert.rejects(client.watch("t", { slot: "consumer", partitions }), ChunkProtocolError);
    }
    await assert.rejects(client.watch("t", { partitions: [0] }), ChunkProtocolError);
    const [result] = await client.listSlots("t");
    assert.equal(result.acked, position);
    assert.deepEqual(result.filters?.areas, [[0n, 0n, 1n, 1n], [3n, 3n, 4n, 4n]]);
    assert.deepEqual(result.partitions, [
      { partition: 0, acked: position + 1n, attached: true, peer: "[::1]:4242", lastAckMs: 123n },
      { partition: 1, acked: position, attached: false, peer: null, lastAckMs: null },
    ]);
    await assert.rejects(client.listSlots("t", "bad"), ChunkProtocolError);
  } finally { await client.close(); await server.close(); }
});

test("slot epoch guards and channel names follow the server's clause order", async () => {
  const filter = " CHANNEL 'world.edit', 'system'";
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === `CREATE SLOT IF NOT EXISTS 'consumer' ON t IF EPOCH '${epoch}'${filter}`) return "+OK\r\n";
    if (line === `DROP SLOT IF EXISTS 'consumer' ON t IF EPOCH '${epoch}'`) return "+OK\r\n";
    if (line === "SHOW SLOTS ON t PREFIX 'cons'") return slot({ filters: map({
      area: "_\r\n", areas: "_\r\n", column_ids: "_\r\n", columns: "_\r\n", no_before: "#f\r\n", chunks: "#f\r\n",
      channels: "*2\r\n" + bulk("system") + bulk("world.edit"),
    }) });
    throw new Error(line);
  });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    await pool.createSlot("t", "consumer", { ifNotExists: true, ifEpoch: epoch, channels: ["world.edit", "system"] });
    assert.deepEqual((await pool.listSlots("t", "cons"))[0].filters?.channels, ["system", "world.edit"]);
    await pool.dropSlot("t", "consumer", { ifExists: true, ifEpoch: epoch });
    await assert.rejects(pool.dropSlot("t", "consumer", { ifEpoch: "short" }), /32 hex digits/);
    await assert.rejects(pool.createSlot("t", "consumer", { channels: ["bad-channel"] }), /needs a channel/);
  } finally { await pool.close(); await server.close(); }
});

test("WATCH CHANNEL works on an ordinary watch and a slot member", async () => {
  const start = watchPosition(epoch, 0);
  const memberStart = map({ epoch: bulk(epoch), revision: ":0\r\n", generation: bulk("g1"), partitions: "*1\r\n:1\r\n" });
  const hello = FAKE_HELLO.replace("%8", "%9") + bulk("features") + "*1\r\n" + bulk("slot_members");
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case "HELLO 3": return hello;
      case "DESCRIBE t": return describeReply("u8");
      case "WATCH t AREA -9223372036854775808 0 TO -9223372036854775808 1 CHANNEL 'world.edit'": return start;
      case "WATCH t SLOT 'workers' MEMBER 'a' ACK TIMEOUT 100 CHANNEL 'world.edit'": return memberStart;
      case "UNWATCH": return "+OK\r\n";
      default: throw new Error(line);
    }
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const cx = -(1n << 63n);
    const watch = await client.watch("t", { area: { cx0: cx, cy0: 0, cx1: cx, cy1: 1 }, channels: ["world.edit"] });
    await watch.close();
    const member = await client.watchSlotMember("t", "workers", "a", { ackTimeoutMs: 100, channels: ["world.edit"] });
    try {
      assert.deepEqual(member.assignment, { generation: "g1", partitions: [1] });
    } finally { await member.close(); }
  } finally { await client.close(); await server.close(); }
});
