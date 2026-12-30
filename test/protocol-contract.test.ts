import test from "node:test";
import assert from "node:assert/strict";
import {
  ChunkClient, ChunkPool, ChunkProtocolError, ChunkServerError, ChunkVersionMismatchError,
  ChunkSchemaMismatchError, ChunkOutcomeUnknownError, ChunkUnknownColumnTypeError,
  countParameters, emptyChunk, encodeStatement, parseReply, retryClassOf, type ChunkReply,
} from "../src/index";
import { ReplyReader } from "../src/protocol";
import { noTableAfterProgress, schemaAfterProgress } from "./watch-consumers";
import { parseSlots } from "../src/slots";
import { parseDescribe, parseServerInfo, parseStatus } from "../src/schema";
import { valueFromReply } from "../src/values";
import { encodeSectionedChunk } from "../src/sectioned-chunk";
import { chunkFormLimit, decodeChunkForm } from "../src/chunk-form";
import { describeReply, FAKE_HELLO, startFakeServer } from "./fake-server";

const bulk = (value: string | Buffer): ChunkReply => ({
  type: "bulk",
  value: typeof value === "string" ? Buffer.from(value) : value,
});
const integer = (value: bigint): ChunkReply => ({ type: "integer", value });
const map = (fields: Record<string, ChunkReply>): ChunkReply => ({ type: "map", entries: Object.entries(fields).map(([key, value]) => [bulk(key), value]) });
const array = (...items: ChunkReply[]): ChunkReply => ({ type: "array", items });
const parsed = (wire: string) => parseReply(Buffer.from(wire))!.reply;
function addFields(reply: ChunkReply, fields: Record<string, ChunkReply>): ChunkReply {
  assert.equal(reply.type, "map");
  reply.entries.push(...Object.entries(fields).map(([key, value]): [ChunkReply, ChunkReply] => [bulk(key), value]));
  return reply;
}

export function encode(reply: ChunkReply): string {
  switch (reply.type) {
    case "bulk": return `$${reply.value.length}\r\n${reply.value.toString("latin1")}\r\n`;
    case "simple": return `+${reply.value}\r\n`;
    case "integer": return `${reply.value < -(1n << 63n) || reply.value >= 1n << 63n ? "(" : ":"}${reply.value}\r\n`;
    case "boolean": return `#${reply.value ? "t" : "f"}\r\n`;
    case "null": return "_\r\n";
    case "double": return `,${reply.value}\r\n`;
    case "array": case "push": return `${reply.type === "array" ? "*" : ">"}${reply.items.length}\r\n${reply.items.map(encode).join("")}`;
    case "map": return `%${reply.entries.length}\r\n${reply.entries.map(([key, value]) => encode(key) + encode(value)).join("")}`;
    case "error": return `-ERR ${reply.code} ${reply.message}\r\n`;
  }
}

test("foundation: lexical occurrence count ignores all quoted forms and drains invalid indices", () => {
  for (const [line, count] of [
    ["bad $1 $1", 2], ["bad $3", 1], ["bad $0 $999999999999999999999999", 2],
    ["bad '$9' x'123$8' b'01$7' \"$6\" $2 $1", 2],
    ["bad 'a''$9' \"a\"\"$8\" $1", 1], ["bad '$1 unterminated $2", 0],
    ['bad "$1 unterminated $2', 0], ["bad $abc $$ $", 0],
  ] as const) assert.equal(countParameters(line), count, line);
  assert.throws(() => encodeStatement("bad $1 $1", [null]), /2 parameter occurrences/);
  const wire = encodeStatement("bad $2 $1", [Buffer.from("first"), Buffer.from("second")]);
  assert.equal(wire.toString(), "bad $2 $1\r\n$5\r\nfirst\r\n$6\r\nsecond\r\n");
});

test("foundation: RESP3 big numbers and signed/JSON exactness boundaries survive every split", () => {
  for (const value of [-(1n << 127n), -(1n << 63n), -9007199254740992n, -9007199254740991n, 9007199254740991n, 9007199254740992n, (1n << 63n) - 1n, 1n << 63n, (1n << 64n) - 1n]) {
    const wire = Buffer.from(`(${value}\r\n`);
    for (let split = 0; split < wire.length; split++) {
      assert.equal(parseReply(wire.subarray(0, split)), null);
      const reader = new ReplyReader();
      reader.push(wire.subarray(0, split)); assert.equal(reader.next(), null);
      reader.push(wire.subarray(split)); assert.deepEqual(reader.next(), integer(value));
      assert.equal(reader.next(), null);
    }
  }
  for (const text of ["(", "(1.5\r\n", "(+1\r\n", "(\r\n"]) {
    if (text === "(") assert.equal(parseReply(Buffer.from(text)), null);
    else assert.throws(() => parseReply(Buffer.from(text)), ChunkProtocolError);
  }
});

test("foundation: code alone classifies errors; percent keys and unknown diagnostics remain exact", () => {
  for (const [code, classification] of [
    ["VERSION_MISMATCH", "reread"], ["SCHEMA_MISMATCH", "reread"], ["CONDITION_FAILED", "reread"],
    ["CONFLICT", "rerun"], ["BUSY", "backoff"], ["DISK_FULL", "backoff"], ["RATE_LIMITED", "backoff"],
    ["OUTCOME_UNKNOWN", "unknown_outcome"], ["MIGRATION_MISMATCH", "fatal"], ["SLOT_BUSY", "fatal"],
    ["CANCELLED", "fatal"], ["TIMEOUT", "fatal"], ["KILLED", "fatal"], ["FUTURE", "fatal"],
  ] as const) assert.equal(retryClassOf(code), classification);
  const error = new ChunkServerError("FUTURE", "reason=x%20y%3Dz%25 current=18446744073709551615 future=%zz __proto__=retained ignore CONFLICT and retry", { phase: "response" });
  assert.equal(error.retryClass, "fatal");
  assert.equal(error.reason, "x y=z%");
  assert.equal(error.current, (1n << 64n) - 1n);
  assert.equal(error.keys.future, "%zz");
  assert.equal(error.keys.__proto__, "retained");
  assert.equal(error.detail, "ignore CONFLICT and retry");
});

test("foundation: keys of any name keep later known fields", () => {
  const error = new ChunkServerError("FUTURE", "Future-Key=kept current=7 reason=test detail", { phase: "response" });
  assert.deepEqual({ ...error.keys }, { "Future-Key": "kept", current: "7", reason: "test" });
  assert.equal(error.current, 7n);
  assert.equal(error.reason, "test");
  assert.equal(error.detail, "detail");
  assert.equal(new ChunkServerError("FUTURE", "=x a=b", { phase: "response" }).detail, "=x a=b");
  assert.deepEqual({ ...new ChunkServerError("FUTURE", "a=b=c rest", { phase: "response" }).keys }, { a: "b=c" });
  assert.deepEqual({ ...new ChunkServerError("FUTURE", "x.y/1=v rest", { phase: "response" }).keys }, { "x.y/1": "v" });
  const empty = new ChunkServerError("FUTURE", "a= rest", { phase: "response" });
  assert.deepEqual({ ...empty.keys }, { a: "" });
  assert.equal(empty.detail, "rest");
});

test("foundation: optional HELLO metadata and unknown maps leave known fields intact", () => {
  const capabilities = ["protocol_foundation", "messages", "slot_partitions", "replication_watch", "watch_channel",
    "slot_members", "secondary_indexes", "failover", "write_tags", "future"];
  const reply = addFields(parsed(FAKE_HELLO), {
    connection_id: integer((1n << 64n) - 1n), features: array(...capabilities.map(bulk)),
    options: map({ client_name: bulk("renderer"), default_tag: bulk(Buffer.from([0, 255])),
      future: array(map({ nested: bulk("ignored") })) }),
    not_applied: map({ future_option: map({ reason: bulk("unknown_option"), extra: array() }) }),
    idle_timeout_ms: integer(60000n), limits: map({ max_watches: integer(64n), future: map({ arbitrary: array() }) }),
    replication: map({ role: bulk("mixed"), read_only: { type: "boolean", value: false }, future: array() }),
    future: map({ nested: array(integer(123n)) }),
  });
  const info = parseServerInfo(reply);
  assert.equal(info.connectionId, (1n << 64n) - 1n);
  assert.deepEqual(info.features, capabilities);
  assert.deepEqual(info.options, { client_name: "renderer", default_tag: Buffer.from([0, 255]) });
  assert.deepEqual(info.notApplied, { future_option: { reason: "unknown_option" } });
  assert.equal(info.limits?.max_watches, 64);
  assert.deepEqual(info.replication, { role: "mixed", readOnly: false });
});

test("foundation: unknown column is raw independently of known neighbors; legacy packed form is refused", () => {
  const layout = parseDescribe(addFields(parsed(describeReply("future(17)")), {
    epoch: bulk("0123456789abcdef0123456789abcdef"), revision: integer((1n << 64n) - 1n),
    dims: integer(2n), chunk_columns: array(), future: map({ ignored: bulk("yes") }),
  }));
  assert.equal(layout.schema.revision, (1n << 64n) - 1n);
  assert.equal(layout.schema.columns[1].typeName, "future(17)");
  assert.equal(valueFromReply(layout.schema.columns[0], integer(7n)), 7);
  assert.deepEqual(valueFromReply(layout.schema.columns[1], bulk("raw")), Buffer.from("raw"));
  const form = Buffer.alloc(38); form.writeBigUInt64LE(1n, 8);
  assert.throws(() => decodeChunkForm(layout, form, [0, 1]), ChunkProtocolError);
});

test("foundation: an unknown push cannot consume any ordinary pipeline reply", { timeout: 5000 }, async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    return `>2\r\n$6\r\nfuture\r\n%1\r\n$1\r\nx\r\n*2\r\n(18446744073709551615\r\n_\r\n+PONG\r\n`;
  });
  const client = new ChunkClient({ port: server.port, pipelineDepth: 3 });
  try { assert.deepEqual(await Promise.all([client.ping(), client.ping(), client.ping()]), ["PONG", "PONG", "PONG"]); }
  finally { await client.close(); await server.close(); }
});

test("foundation: rejected parameter frames keep the pipelined connection usable", { timeout: 5000 }, async () => {
  const server = await startFakeServer(({ line, frames }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "bad $1 $1") { assert.equal(frames.length, 2); return "-ERR SYNTAX reason=parse invalid statement\r\n"; }
    return "+PONG\r\n";
  });
  const client = new ChunkClient({ port: server.port, pipelineDepth: 3 });
  try {
    const results = await Promise.allSettled([client.ping(), client.execute("bad $1 $1", [null, null]), client.ping()]);
    assert.equal(results[0].status, "fulfilled");
    assert.equal(results[1].status, "rejected");
    assert.equal(results[2].status, "fulfilled");
    assert.equal(server.connections, 1);
  } finally { await client.close(); await server.close(); }
});

test("foundation: current metadata keeps existing typed errors; OUTCOME_UNKNOWN is explicit", { timeout: 5000 }, async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "VERSION") return "-ERR VERSION_MISMATCH current=18446744073709551615 reason=version_mismatch future=ignored\r\n";
    if (line === "SCHEMA") return "-ERR SCHEMA_MISMATCH current=9 actual=8 table=t reason=schema_mismatch changed\r\n";
    return "-ERR OUTCOME_UNKNOWN stage=wal_append_repair reason=outcome_unknown unknown result\r\n";
  });
  const client = new ChunkClient({ port: server.port });
  try {
    await assert.rejects(client.execute("VERSION"), (error: unknown) => error instanceof ChunkVersionMismatchError && error.currentVersion === (1n << 64n) - 1n);
    await assert.rejects(client.execute("SCHEMA"), (error: unknown) => error instanceof ChunkSchemaMismatchError &&
      error.currentSchemaVersion === 9n && error.actual === 8n && error.table === "t");
    await assert.rejects(client.execute("COMMIT"), (error: unknown) => error instanceof ChunkOutcomeUnknownError &&
      error.retryClass === "unknown_outcome" && error.stage === "wal_append_repair");
  } finally { await client.close(); await server.close(); }
});

const EPOCH = "0123456789abcdef0123456789abcdef";
const nullReply: ChunkReply = { type: "null" };
const push = (...items: ChunkReply[]): ChunkReply => ({ type: "push", items });
const watchStart = () => map({ epoch: bulk(EPOCH), revision: integer(1n), future: array() });
const schemaPush = (dims = 2) => {
  const fields = parsed(describeReply("u8"));
  assert.equal(fields.type, "map");
  const columns = fields.entries.find(([key]) => key.type === "bulk" && key.value.toString() === "columns")![1];
  return push(bulk("schema"), map({ epoch: bulk(EPOCH), revision: integer(20n), schema_version: integer(1n),
    dims: integer(BigInt(dims)), columns, chunk_columns: array(), future: map({ ignored: integer(99n) }) }), array(bulk("trailing")));
};
const changePush = (dims = 2, transaction: ChunkReply = integer((1n << 64n) - 1n)) => push(
  bulk("change"), bulk(EPOCH), integer(2n), integer(123n), nullReply, integer(1n),
  array(array(integer(-1n), integer(2n), ...(dims === 3 ? [integer(3n)] : []), nullReply, array(integer(7n), integer(8n), bulk("trailing row")), bulk("trailing entry"))),
  bulk("tag"), transaction, array(), map({ ignored: bulk("trailing event") }),
);

test("raw member WATCH transcript retains assignments, tags, messages and the rebalance boundary", () => {
  const assignment = map({ epoch: bulk(EPOCH), revision: integer(1n), generation: bulk(`${EPOCH}-1`),
    partitions: array(integer(0n), integer(1n)) });
  const tag = bulk(Buffer.from([0, 255]));
  const messages = array(array(bulk("jobs.ready"), bulk(Buffer.from([13, 10]))));
  const change = push(bulk("change"), bulk(EPOCH), integer(2n), integer(123n), nullReply, integer(1n),
    array(array(integer(0n), integer(0n), nullReply, array(integer(7n)))), tag, nullReply, array(), messages);
  const staleAck: ChunkReply = { type: "error", code: "INVALID_ARGUMENT", message: "reason=slot_generation ACK generation does not match the watch" };
  const rebalance = push(bulk("rebalance"), bulk(EPOCH), integer(1n));
  const pong: ChunkReply = { type: "simple", value: "PONG" };
  const frames = [assignment, change, staleAck, rebalance, pong];
  const reader = new ReplyReader();
  reader.push(Buffer.from(frames.map(encode).join(""), "latin1"));
  for (const frame of frames) assert.deepEqual(reader.next(undefined, true), frame);
  assert.equal(reader.next(), null);
});

test("WATCH CATALOG carries complete snapshots and resumes with a supplied position", { timeout: 5000 }, async () => {
  const otherEpoch = "a".repeat(32);
  const table = addFields(parsed(describeReply("u8")), { epoch: bulk(EPOCH), dims: integer(2n), chunk_columns: array() });
  const entry = map({ kind: bulk("table"), action: bulk("create"), name: bulk("t"), table: nullReply, data: table });
  const snapshot = push(bulk("catalog"), bulk(EPOCH), integer(8n), integer(123n), nullReply, array(entry), nullReply, { type: "boolean", value: true });
  const drop = map({ kind: bulk("table"), action: bulk("drop"), name: bulk("t"), table: nullReply, data: nullReply });
  const change = push(bulk("catalog"), bulk(EPOCH), integer(9n), integer(124n), bulk("admin"), array(drop), nullReply, { type: "boolean", value: false });
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return encode(addFields(parsed(FAKE_HELLO), { features: array(bulk("watch_catalog")) }));
    if (line === `WATCH CATALOG AFTER ${otherEpoch} 3`) {
      return [map({ epoch: bulk(EPOCH), revision: integer(8n) }),
        push(bulk("resync"), bulk(EPOCH), integer(8n), nullReply, nullReply), snapshot, change,
        push(bulk("progress"), bulk(EPOCH), integer(10n))].map(encode).join("");
    }
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  const watch = await pool.watchCatalog({ after: { epoch: otherEpoch, revision: 3n } });
  try {
    assert.deepEqual(watch.start, { epoch: EPOCH, revision: 8n });
    assert.equal((await watch.next()).value.kind, "resync");
    const first = (await watch.next()).value;
    assert.equal(first.kind, "catalog");
    assert.equal(first.whole, true);
    assert.deepEqual(first.events, [{
      kind: "table", action: "create", name: "t", table: null, data: table, tableSchema: parseDescribe(table).schema,
    }]);
    assert.deepEqual(first.wire, Buffer.from(encode(snapshot), "latin1"));
    assert.equal((await watch.next()).value.whole, false);
    const progress = push(bulk("progress"), bulk(EPOCH), integer(10n));
    assert.deepEqual((await watch.next()).value, {
      kind: "progress", position: { epoch: EPOCH, revision: 10n }, wire: Buffer.from(encode(progress), "latin1"),
    });
    await assert.rejects(watch.replaceAreas({ area: { cx0: 0, cy0: 0, cx1: 1, cy1: 1 } }), ChunkProtocolError);
    assert.equal(server.connections, 1);
  } finally { await watch.close(); await pool.close(); await server.close(); }
});

test("WATCH REPLICATION delivers schema steps, parameter rows, forms, collection and compaction", { timeout: 5000 }, async () => {
  const column = (id: bigint, name: string, type: string, required: boolean, value: ChunkReply) => map({
    id: integer(id), name: bulk(name), type: bulk(type), null: { type: "boolean", value: false },
    required: { type: "boolean", value: required }, default: value,
  });
  const columns = array(column(1n, "id", "u10", true, nullReply), column(2n, "h", "u8", false, integer(255n)));
  const parameterBytes = Buffer.from([0xff, 0, 0, 0, 0, 0, 0, 0]);
  const rowBytes = Buffer.from([7, 0, 0, 0, 0, 0, 0, 0]);
  const namedCheck = map({ name: bulk("height_check"), expression: bulk("h < 200") });
  const schema = push(bulk("schema"), map({ epoch: bulk(EPOCH), revision: integer(4n), schema_version: integer(2n),
    dims: integer(2n), columns, chunk_columns: array(), checks: array(namedCheck),
    step: array(map({ kind: bulk("retype"), column_id: integer(2n), default: bulk(parameterBytes), conversion: bulk("clamp") }),
      map({ kind: bulk("add_check"), check: namedCheck })) }));
  const rowChunk = array(integer(-1n), integer(2n), integer(5n), bulk("rows"),
    array(array(array(integer(-4n), integer(8n), array(bulk(parameterBytes), bulk(rowBytes)))), nullReply));
  const formChunk = array(integer(1n), integer(2n), integer(6n), bulk("form"), nullReply);
  const commit = (revision: bigint, chunk: ChunkReply) => push(bulk("replication"), bulk(EPOCH), integer(revision),
    integer(9007199254740993n), bulk("writer"), integer(2n), array(chunk), nullReply, nullReply, nullReply);
  const collect = push(bulk("collect"), bulk(EPOCH), integer(7n), array(array(integer(1n), integer(2n), integer(6n), integer(9007199254740993n), integer(999n))));
  const compact = push(bulk("compact"), bulk(EPOCH), integer(8n), integer(6n));
  const progress = push(bulk("progress"), bulk(EPOCH), integer(9n));
  const rowCommit = commit(5n, rowChunk);
  const commitWire = Buffer.from(encode(rowCommit), "latin1");
  const progressWire = Buffer.from(encode(progress));
  const server = await startFakeServer(({ line, frames }) => {
    if (line === "HELLO 3") return encode(addFields(parsed(FAKE_HELLO), { features: array(bulk("replication_watch")) }));
    if (line === `WATCH t REPLICATION AFTER ${EPOCH} 3`) {
      return Buffer.from([map({ epoch: bulk(EPOCH), revision: integer(3n) }), schema, rowCommit, commit(6n, formChunk), collect, compact, progress]
        .map(encode).join(""), "latin1");
    }
    if (line === "APPLY $1") {
      if (frames[0]?.equals(commitWire)) return "+applied\r\n";
      assert.deepEqual(frames, [progressWire]);
      return "+skipped\r\n";
    }
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchReplication("t", { after: { epoch: EPOCH, revision: 3n } });
  try {
    const first = (await watch.next()).value;
    assert.equal(first.kind, "schema");
    assert.deepEqual(first.columnIds, [1, 2]);
    assert.equal(first.columns[1].default, 255);
    assert.deepEqual(first.checks, [{ name: "height_check", expression: "h < 200" }]);
    assert.deepEqual(first.step, [
      { kind: "retype", columnId: 2n, default: parameterBytes, conversion: "clamp" },
      { kind: "add_check", check: { name: "height_check", expression: "h < 200" } },
    ]);
    const rows = (await watch.next()).value;
    assert.deepEqual(rows, { kind: "replication", position: { epoch: EPOCH, revision: 5n }, commitTimeMs: 9007199254740993n,
      user: "writer", schemaVersion: 2, tag: null, txn: null, wire: commitWire, chunks: [{ cx: -1n, cy: 2n, version: 5n, kind: "rows", blocks: [
        { x: -4n, y: 8n, after: [parameterBytes, rowBytes] },
      ], chunkRow: null }] });
    assert.deepEqual((await watch.next()).value.chunks, [{ cx: 1n, cy: 2n, version: 6n, kind: "form", form: null }]);
    assert.deepEqual((await watch.next()).value, { kind: "collect", position: { epoch: EPOCH, revision: 7n },
      chunks: [{ cx: 1n, cy: 2n, version: 6n, commitTimeMs: 9007199254740993n }], wire: Buffer.from(encode(collect)) });
    assert.deepEqual((await watch.next()).value, { kind: "compact", position: { epoch: EPOCH, revision: 8n }, before: 6n, wire: Buffer.from(encode(compact)) });
    const advanced = (await watch.next()).value;
    assert.deepEqual(advanced, { kind: "progress", position: { epoch: EPOCH, revision: 9n }, wire: progressWire });
    assert.equal(server.connections, 1);
    assert.equal(await client.applyReplication(rows.wire), "applied");
    assert.equal(await client.applyReplication(advanced.wire), "skipped");
  } finally { await watch.close(); await client.close(); await server.close(); }
});

test("WATCH REPLICATION rejects a commit whose chunk version differs", { timeout: 5000 }, async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    assert.equal(line, "WATCH t REPLICATION");
    return encode(map({ epoch: bulk(EPOCH), revision: integer(1n) })) +
      encode(push(bulk("replication"), bulk(EPOCH), integer(2n), integer(10n), nullReply, integer(1n),
        array(array(integer(-1n), integer(2n), integer(-3n), integer(1n), bulk("form"), nullReply)), nullReply, nullReply, nullReply));
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchReplication("t");
  try { await assert.rejects(watch.next(), ChunkProtocolError); }
  finally { await watch.close(); await client.close(); await server.close(); }
});

test("PUBLISH appends a binary parameter to typed block and chunk writes, including inside a transaction", { timeout: 5000 }, async () => {
  const description = describeReply("u8");
  const layout = parseDescribe(parsed(description));
  const form = encodeSectionedChunk(layout, emptyChunk(layout.schema));
  const payload = Buffer.from([0, 255, 13, 10]);
  const word = (n: number) => Buffer.from([n, 0, 0, 0, 0, 0, 0, 0]);
  const hello = addFields(parsed(FAKE_HELLO), { features: array(bulk("messages")), limits: map({ max_message_bytes: integer(16384n) }) });
  const server = await startFakeServer(({ line, frames }) => {
    switch (line) {
      case "HELLO 3": return encode(hello);
      case "DESCRIBE t": return description;
      case "SET BLOCK 0 0 IN t h = $2 IF h = $1 PUBLISH 'app.changed' $3":
        assert.deepEqual(frames, [word(2), word(3), payload]);
        return ":7\r\n";
      case "DELETE BLOCK 0 0 FROM t RETURNING OLD h PUBLISH '_empty' $1":
        assert.deepEqual(frames, [Buffer.alloc(0)]);
        return encode(map({ applied: { type: "boolean", value: true }, version: integer(8n), rows: array(array(integer(0n), integer(0n), integer(3n))) }));
      case "BEGIN": return "+OK\r\n";
      case "SET CHUNK 0 0 IN t $1 PUBLISH 'app.changed' $2":
        assert.deepEqual(frames, [form, Buffer.from("é")]);
        return "_\r\n";
      case "COMMIT": return ":9\r\n";
      default: throw new Error(line);
    }
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    assert.equal(await client.setBlock(0, 0, { h: 3 }, { condition: "h = $1", args: [{ column: "h", value: 2 }],
      publish: { channel: "app.changed", payload } }), 7n);
    assert.equal(client.serverInfo()?.limits?.max_message_bytes, 16384);
    assert.equal((await client.deleteBlockReturning(0, 0, { returning: { old: true, columns: ["h"] }, publish: { channel: "_empty", payload: "" } })).version, 8n);
    assert.equal(await client.transaction((tx) => tx.setChunkRaw(0, 0, form, { publish: { channel: "app.changed", payload: "é" } })), 9n);
    await assert.rejects(client.deleteBlock(0, 0, { publish: { channel: "bad channel", payload } }), ChunkProtocolError);
    await assert.rejects(client.deleteBlock(0, 0, { publish: { channel: "ok", payload: "é".repeat(8193) } }), ChunkProtocolError);
  } finally { await client.close(); await server.close(); }
});

test("foundation: new WATCH maps, longer envelopes, 3D prefix, bytes tag and nullable u64 transaction", { timeout: 5000 }, async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t") return encode(watchStart()) + encode(schemaPush(3)) + encode(changePush(3)) + encode(push(bulk("resync"), bulk(EPOCH), integer(3n), bulk(EPOCH), integer(2n), array()));
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  let watch;
  try {
    watch = await client.watch("t");
    const schema = (await watch.next()).value;
    assert.equal(schema.kind, "schema"); assert.equal(schema.dims, 3);
    const event = (await watch.next()).value;
    assert.equal(event.kind, "change");
    assert.equal(event.blocks[0].z, 3n); assert.deepEqual(event.blocks[0].after, { id: 7, h: 8 });
    assert.deepEqual(event.tag, Buffer.from("tag")); assert.equal(event.txn, (1n << 64n) - 1n);
    assert.equal(event.messages, undefined);
    const resync = (await watch.next()).value;
    assert.equal(resync.kind, "resync"); assert.equal(resync.parentEpoch, EPOCH); assert.equal(resync.forkRevision, 2n);
  } finally { await watch?.close(); await client.close(); await server.close(); }
});

test("foundation: only application-delivered changes, chunks and progress advance slot ACK eligibility", { timeout: 5000 }, async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t SLOT 'consumer'") return encode(push(bulk("future"), map({ revision: integer(999n) }))) + encode(watchStart()) + encode(schemaPush()) + encode(push(bulk("future"), bulk(EPOCH), integer(1000n))) + encode(push(bulk("progress"), bulk(EPOCH), integer(7n), map({ trailing: array() })));
    if (line.startsWith("ACK ")) return null;
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  let watch;
  try {
    watch = await client.watch("t", { slot: "consumer" });
    await assert.rejects(watch.ack(7n), ChunkProtocolError);
    assert.equal((await watch.next()).value.kind, "schema");
    await assert.rejects(watch.ack(20n), ChunkProtocolError);
    const progress = (await watch.next()).value;
    assert.equal(progress.kind, "progress"); assert.equal(progress.position.revision, 7n);
    await watch.ack(7n);
    await assert.rejects(watch.ack(8n), ChunkProtocolError);
    await watch.close();
    assert.equal(server.requests.filter(({ line }) => line === "ACK 7").length, 1);
  } finally { await watch?.close(); await client.close(); await server.close(); }
});

test("foundation: chunks advance delivered ACK bounds while catalog only decodes typed prefixes", { timeout: 5000 }, async () => {
  const chunks = push(bulk("chunks"), bulk(EPOCH), integer(4n), integer(12n), nullReply, integer(1n),
    array(array(integer(-1n), integer(2n), integer(3n), integer(4n), nullReply, bulk("trailing"))), nullReply, nullReply, array());
  const catalog = push(bulk("catalog"), bulk(EPOCH), integer(5n), integer(13n), bulk("admin"), array(map({
    kind: bulk("table"), action: bulk("create"), name: bulk("t"), table: nullReply, data: map({ dims: integer(3n) }), extra: array(),
  })), integer((1n << 64n) - 1n), array());
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t SLOT 'consumer'") return encode(watchStart()) + encode(schemaPush(3)) + encode(chunks) + encode(catalog);
    if (line.startsWith("ACK ")) return null;
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  let watch;
  try {
    watch = await client.watch("t", { slot: "consumer" });
    await watch.next();
    await assert.rejects(watch.ack(4n), ChunkProtocolError);
    const event = (await watch.next()).value;
    assert.equal(event.kind, "chunks"); assert.equal(event.chunks[0].cz, 3n); assert.equal(event.chunks[0].version, 4n); assert.equal(event.chunks[0].form, null);
    await watch.ack(4n);
    const record = (await watch.next()).value;
    assert.equal(record.kind, "catalog"); assert.equal(record.events[0].kind, "table"); assert.equal(record.txn, (1n << 64n) - 1n);
    await assert.rejects(watch.ack(5n), ChunkProtocolError);
  } finally { await watch?.close(); await client.close(); await server.close(); }
});

test("foundation: transaction metadata rejects a string and uint64 overflow", { timeout: 5000 }, async () => {
  for (const txn of [bulk("opaque-id"), integer(1n << 64n), integer(-1n)]) {
    const server = await startFakeServer(({ line }) => {
      if (line === "HELLO 3") return FAKE_HELLO;
      if (line === "DESCRIBE t") return describeReply("u8");
      if (line === "WATCH t") return encode(watchStart()) + encode(changePush(2, txn));
      if (line === "UNWATCH") return "+OK\r\n";
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port });
    let watch;
    try { watch = await client.watch("t"); await assert.rejects(watch.next(), /transaction id is not uint64/); }
    finally { await watch?.close(); await client.close(); await server.close(); }
  }
});

test("foundation: CREATE SLOT and WATCH keep filter clauses explicit, including timeout and takeover", { timeout: 5000 }, async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return encode(addFields(parsed(describeReply("u8")), { epoch: bulk(EPOCH) }));
    if (line.startsWith("WATCH ")) return encode(watchStart());
    return "+OK\r\n";
  });
  const client = new ChunkClient({ port: server.port });
  let watch;
  try {
    const filters = { area: { cx0: -1, cy0: 0, cx1: 2, cy1: 3 }, columns: ["h", "id"], noBefore: true, chunks: true };
    await client.createSlot("t", "consumer", { ...filters, ifNotExists: true });
    watch = await client.watch("t", { ...filters, slot: "consumer", takeover: true, ackTimeoutMs: 5000 });
    assert.ok(server.requests.some(({ line }) => line === "CREATE SLOT IF NOT EXISTS 'consumer' ON t AREA -1 0 TO 2 3 COLUMNS h, id NO BEFORE CHUNKS"));
    assert.ok(server.requests.some(({ line }) => line === "WATCH t SLOT 'consumer' TAKEOVER AREA -1 0 TO 2 3 COLUMNS h, id NO BEFORE CHUNKS ACK TIMEOUT 5000"));
    await assert.rejects(client.watch("t", { takeover: true }), /requires a slot/);
    await assert.rejects(client.watch("t", { ackTimeoutMs: 1 }), /requires a slot/);
  } finally { await watch?.close(); await client.close(); await server.close(); }
});


test("foundation: read metadata preserves absent/private versions, exact schema versions and unknown neighbors", { timeout: 5000 }, async () => {
  const version = (1n << 64n) - 1n;
  const description = addFields(parsed(describeReply("future(17)")), { version: integer(version) });
  let reads = 0;
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return encode(description);
    if (line === "GET BLOCK 0 0 FROM t COLUMNS id, h WITH VERSION WITH SCHEMA") {
      reads++;
      return encode(array(reads === 1 ? integer(version) : nullReply, integer(version), reads === 3 ? nullReply : array(integer(7n), bulk("opaque"), map({ extra: array() })), bulk("extension")));
    }
    if (line === "GET AREA 0 0 TO 0 0 FROM t COLUMNS id, h WITH SCHEMA") return encode(array(integer(version), array(), map({ extra: array() })));
    if (["BEGIN", "ROLLBACK"].includes(line)) return "+OK\r\n";
    if (line === "COMMIT") return "_\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    assert.equal((await client.describe()).version, version);
    assert.deepEqual(await client.getBlockWithMetadata(0, 0), { version, schemaVersion: version, row: { id: 7, h: Buffer.from("opaque") } });
    await client.transaction(async (tx) => {
      assert.deepEqual(await tx.getBlockWithMetadata(0, 0), { version: null, schemaVersion: version, row: { id: 7, h: Buffer.from("opaque") } });
      assert.deepEqual(await tx.getAreaWithSchema({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 }), { schemaVersion: version, entries: [] });
    });
    assert.deepEqual(await client.getBlockWithMetadata(0, 0), { version: null, schemaVersion: version, row: null });
    assert.deepEqual(await client.getAreaRawWithSchema({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 }), { schemaVersion: version, entries: [] });
  } finally { await client.close(); await server.close(); }
});

test("foundation: read metadata refreshes schema before decoding a changed layout", { timeout: 5000 }, async () => {
  let descriptions = 0;
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return encode(addFields(parsed(describeReply(descriptions++ ? "text(8)" : "u8")), { version: integer(BigInt(descriptions)) }));
    if (line.startsWith("GET BLOCK")) return encode(array(integer(3n), integer(2n), array(integer(7n), bulk("known"))));
    throw new Error(line);
  });
  const pool = new ChunkPool({ port: server.port, table: "t", maxConnections: 1 });
  try {
    assert.deepEqual(await pool.getBlockWithMetadata(0, 0), { version: 3n, schemaVersion: 2n, row: { id: 7, h: "known" } });
    assert.equal(descriptions, 2);
  } finally { await pool.close(); await server.close(); }
});

test("foundation: unknown types leave known columns on both sides typed", () => {
  const description = parsed(describeReply("future(17)"));
  assert.equal(description.type, "map");
  const columns = description.entries.find(([key]) => key.type === "bulk" && key.value.toString() === "columns")![1];
  assert.equal(columns.type, "array");
  columns.items.push(map({ id: integer(3n), name: bulk("tail"), type: bulk("text(8)"), null: { type: "boolean", value: false }, required: { type: "boolean", value: false }, default: nullReply }));
  const layout = parseDescribe(description);
  const values = [integer(7n), bulk("unknown"), bulk("typed")];
  assert.deepEqual(layout.schema.columns.map((column, i) => valueFromReply(column, values[i])), [7, Buffer.from("unknown"), "typed"]);
});

test("foundation: HELLO WITH reports a disabled default tag and quotes literal parameter text", { timeout: 5000 }, async () => {
  const line = "HELLO 3 WITH client_name = 'renderer $1', statement_timeout_ms = 500, default_tag = x'00ff'";
  const server = await startFakeServer(({ line: request, frames }) => {
    assert.equal(request, line); assert.deepEqual(frames, []);
    return encode(addFields(parsed(FAKE_HELLO), { options: map({ client_name: bulk("renderer $1"), statement_timeout_ms: integer(500n) }), not_applied: map({
      default_tag: map({ reason: bulk("feature_disabled") }),
    }) }));
  });
  const client = new ChunkClient({ port: server.port, helloOptions: { client_name: "renderer $1", statement_timeout_ms: 500, default_tag: Buffer.from([0, 255]) } });
  try {
    await client.connect();
    assert.equal(client.serverInfo()?.options?.client_name, "renderer $1");
    assert.equal(client.serverInfo()?.options?.statement_timeout_ms, 500);
    assert.equal(client.serverInfo()?.options?.default_tag, undefined);
    assert.equal(client.serverInfo()?.notApplied?.default_tag.reason, "feature_disabled");
  } finally { await client.close(); await server.close(); }
});

test("foundation: STATUS and slot filters retain exact masks, dropped-column IDs and future reasons", { timeout: 5000 }, async () => {
  const features = map({ enabled: array(bulk("feed"), bulk("future_feature")), compat: integer((1n << 64n) - 1n), ro_compat: integer(1n), incompat: integer(1n << 63n), future: array() });
  const slot = map({ table: bulk("t"), name: bulk("consumer"), epoch: bulk(EPOCH), acked: integer(4n), retained_bytes: integer(6n), lost: { type: "boolean", value: true },
    filters: map({ area: array(integer(-2n), integer(-3n), integer(1n), integer(2n)), columns: array(bulk("renamed"), nullReply), column_ids: array(integer(7n), integer((1n << 64n) - 1n)), no_before: { type: "boolean", value: true }, chunks: { type: "boolean", value: false },
      channels: array(bulk("jobs.ready")), future: map({ nested: array() }) }), lost_reason: bulk("future_reason"), future: array() });
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "SHOW STATUS") return encode(map({ directory: features, tables: array(addFields(parsed(encode(features)), { name: bulk("t") })), activation_pending: { type: "boolean", value: true }, future: array() }));
    if (line === "SHOW SLOTS ON t") return encode(array(slot));
    if (line === "ENABLE FEATURE feed") return "+OK\r\n";
    throw new Error(line);
  });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    const status = await pool.showStatus();
    assert.equal(status.directory.compat, (1n << 64n) - 1n); assert.equal(status.directory.incompat, 1n << 63n);
    assert.deepEqual(status.directory.enabled, ["feed", "future_feature"]); assert.equal(status.tables[0].name, "t"); assert.equal(status.activationPending, true);
    const [result] = await pool.listSlots("t");
    assert.deepEqual(result.filters, { area: [-2n, -3n, 1n, 2n], columns: ["renamed", null], columnIds: [7n, (1n << 64n) - 1n],
      channels: ["jobs.ready"], noBefore: true, chunks: false });
    assert.equal(result.lostReason, "future_reason");
    await pool.enableFeature("feed");
  } finally { await pool.close(); await server.close(); }
});

test("SHOW STATUS decodes frozen tables and both WAL archive modes", async () => {
  const features = { enabled: array(), compat: integer(0n), ro_compat: integer(0n), incompat: integer(0n) };
  const directory = map({ ...features, enabled: array(bulk("wal_archive")), incompat: integer(2048n) });
  const reason = "its slots' durable frontier stopped because barrier sync failed";
  const status = { version: bulk("2.0.0"), uptime_ms: integer(5n), read_only: { type: "boolean", value: false } as const,
    directory: map(features), tables: array(map({ name: bulk("t"), state: bulk("frozen"), reason: bulk(reason), ...features })),
    fenced: array(), activation_pending: { type: "boolean", value: false } as const };
  const archive = (mode: string, error: ChunkReply) => map({
    mode: bulk(mode), last_seal_ms: integer(10n), last_txn: integer(9007199254740995n), error, staged_bytes: integer(9007199254740993n),
    tables: array(map({ name: bulk("t"), revision: integer(21n) })),
  });
  const replies = [map(status), map({ ...status, directory, archive: archive("dir", nullReply) }),
    map({ ...status, directory, archive: archive("command", bulk("archive command failed")) })];
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    assert.equal(line, "SHOW STATUS");
    return encode(replies.shift()!);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const first = await client.showStatus();
    assert.equal(first.archive, undefined);
    assert.equal(first.tables[0].state, "frozen");
    assert.equal(first.tables[0].reason, reason);
    const expected = { lastSealMs: 10n, lastTxn: 9007199254740995n, stagedBytes: 9007199254740993n, tables: [{ name: "t", revision: 21n }] };
    assert.deepEqual((await client.showStatus()).archive, { mode: "dir", error: null, ...expected });
    assert.deepEqual((await client.showStatus()).archive, { mode: "command", error: "archive command failed", ...expected });
  } finally { await client.close(); await server.close(); }
});

test("table file budgets use exact bytes in CREATE, ALTER and DESCRIBE", async () => {
  const description = describeReply("u8").replace("%8\r\n", "%9\r\n") + encode(bulk("max_disk_bytes")) + ":9007199254740993\r\n";
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case "HELLO 3": return FAKE_HELLO;
      case "CREATE TABLE t (n u8) CHUNK 4 x 4 WITH max_disk_bytes = 9007199254740993":
      case "ALTER TABLE t SET max_disk_bytes = 0": return "+OK\r\n";
      case "DESCRIBE t": return description;
      default: throw new Error(line);
    }
  });
  const client = new ChunkClient({ port: server.port });
  try {
    await client.createTable("t", { columns: [{ name: "n", type: "u8" }], chunk: { width: 4, height: 4 },
      options: { maxDiskBytes: 9007199254740993n } });
    assert.equal((await client.describe("t")).options.maxDiskBytes, 9007199254740993n);
    await client.alterTable("t", { kind: "setOption", option: "maxDiskBytes", value: 0 });
    await assert.rejects(client.alterTable("t", { kind: "setOption", option: "maxDiskBytes", value: 1n << 64n }), ChunkProtocolError);
  } finally { await client.close(); await server.close(); }
});

test("follower creation, expiration and commit-time defaults follow the CQL and DESCRIBE shapes", async () => {
  const timestamp = map({ id: integer(1n), name: bulk("updated"), type: bulk("u64"), null: { type: "boolean", value: false },
    required: { type: "boolean", value: false }, default: bulk("COMMIT_TIME") });
  const description = parsed(describeReply("text(32)"));
  assert.equal(description.type, "map");
  const options = description.entries.find(([key]) => key.type === "bulk" && key.value.toString() === "options")!;
  addFields(options[1], { expire_column: bulk("updated") });
  const columns = description.entries.find(([key]) => key.type === "bulk" && key.value.toString() === "columns")!;
  const columnList = columns[1];
  assert.ok(columnList.type === "array");
  const label = columnList.items[1];
  assert.ok(label.type === "map");
  label.entries[label.entries.length - 1][1] = bulk("COMMIT_TIME");
  columns[1] = array(timestamp, label);
  const follower = parsed(describeReply("u8").replace(encode(bulk("t")), encode(bulk("mirror"))));
  assert.ok(follower.type === "map");
  addFields(follower.entries.find(([key]) => key.type === "bulk" && key.value.toString() === "options")![1],
    { follower: { type: "boolean", value: true } });
  const server = await startFakeServer(({ line }) => {
    switch (line) {
      case "HELLO 3": return FAKE_HELLO;
      case "CREATE TABLE t (updated u64 DEFAULT COMMIT_TIME) CHUNK 4 x 4 WITH expire_column = 'updated'":
      case `CREATE TABLE mirror (updated u64) CHUNK 4 x 4 WITH follower = '${EPOCH}'`:
      case "ALTER TABLE t ALTER COLUMN updated SET DEFAULT COMMIT_TIME":
      case "ALTER TABLE t SET expire_column = ''": return "+OK\r\n";
      case "DESCRIBE t": return encode(description);
      case "DESCRIBE mirror": return encode(follower);
      default: throw new Error(line);
    }
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const chunk = { width: 4, height: 4 };
    await client.createTable("t", { columns: [{ name: "updated", type: "u64", defaultCommitTime: true }], chunk, options: { expireColumn: "updated" } });
    await client.createTable("mirror", { columns: [{ name: "updated", type: "u64" }], chunk, follower: EPOCH });
    assert.equal((await client.describe("mirror")).options.follower, true);
    const schema = await client.describe("t");
    assert.equal(schema.options.expireColumn, "updated");
    assert.equal(schema.columns[0].defaultCommitTime, true);
    assert.equal(schema.columns[0].default, null);
    assert.equal(schema.columns[1].default, "COMMIT_TIME");
    assert.equal(schema.columns[1].defaultCommitTime, undefined);
    await client.alterTable("t", { kind: "setCommitTimeDefault", column: "updated" });
    await client.alterTable("t", { kind: "setOption", option: "expireColumn", value: "" });
  } finally { await client.close(); await server.close(); }
});

test("foundation: a missing default table fails locally rather than addressing an implicit table", async () => {
  const client = new ChunkClient();
  try {
    assert.equal(client.defaultTable(), "");
    await assert.rejects(client.getBlock(0, 0), (error: unknown) => error instanceof ChunkProtocolError && error.phase === "request" && /name a table/.test(error.message));
  } finally { await client.close(); }
});


test("foundation: typed integer replies reject signed and unsigned overflow before conversion", () => {
  for (const [type, valid, invalid] of [
    ["u64", (1n << 64n) - 1n, 1n << 64n], ["i64", -(1n << 63n), -(1n << 63n) - 1n],
    ["u53", (1n << 53n) - 1n, 1n << 53n], ["i53", (1n << 52n) - 1n, 1n << 52n],
  ] as const) {
    const column = parseDescribe(parsed(describeReply(type))).schema.columns[1];
    assert.equal(BigInt(valueFromReply(column, integer(valid)) as number | bigint), valid);
    assert.throws(() => valueFromReply(column, integer(invalid)), ChunkProtocolError);
  }
});

test("foundation: unknown prototype-named error codes stay fatal server errors", { timeout: 5000 }, async () => {
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : `-ERR ${line} reason=future unknown code\r\n`);
  const client = new ChunkClient({ port: server.port });
  try {
    for (const code of ["constructor", "__proto__", "FUTURE_CODE"]) {
      await assert.rejects(client.execute(code), (error: unknown) => error instanceof ChunkServerError && error.serverCode === code && error.retryClass === "fatal");
    }
  } finally { await client.close(); await server.close(); }
});

test("foundation: raw AREA metadata uses described 3D coordinate prefixes and ignores trailing fields", { timeout: 5000 }, async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") {
      const description = addFields(parsed(describeReply("u8")), { dims: integer(3n) });
      assert.equal(description.type, "map");
      for (const name of ["chunk", "large"]) {
        const entry: [ChunkReply, ChunkReply] = description.entries.find(([key]) => key.type === "bulk" && key.value.toString() === name)!;
        assert.equal(entry[1].type, "array");
        entry[1].items.push(integer(2n));
      }
      return encode(description);
    }
    if (line.startsWith("GET AREA")) return encode(array(integer(1n), array(array(integer(-1n), integer(2n), integer(3n), bulk("raw"), map({ extension: array() }))), array()));
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    assert.deepEqual(await client.getAreaRawWithSchema({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 }), { schemaVersion: 1n, entries: [{ cx: -1, cy: 2, cz: 3n, chunk: Buffer.from("raw") }] });
  } finally { await client.close(); await server.close(); }
});


test("foundation: DESCRIBE distinguishes an unavailable read-only frontier from numeric read-write frontiers", () => {
  assert.equal(parseDescribe(addFields(parsed(describeReply("u8")), { revision: nullReply })).schema.revision, null);
  assert.equal(parseDescribe(addFields(parsed(describeReply("u8")), { revision: integer(0n) })).schema.revision, 0n);
  assert.equal(parseDescribe(addFields(parsed(describeReply("u8")), { revision: integer((1n << 64n) - 1n) })).schema.revision, (1n << 64n) - 1n);
  for (const revision of [bulk("unknown"), integer(-1n), integer(1n << 64n)]) {
    assert.throws(() => parseDescribe(addFields(parsed(describeReply("u8")), { revision })), ChunkProtocolError);
  }
});

test("foundation: WATCH schema and change keep uint64 schema versions above the number range", { timeout: 5000 }, async () => {
  const version = (1n << 64n) - 1n;
  const schema = schemaPush(); assert.equal(schema.type, "push"); assert.equal(schema.items[1].type, "map"); addFields(schema.items[1], { schema_version: integer(version) });
  const change = changePush(); assert.equal(change.type, "push"); change.items[5] = integer(version);
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return encode(addFields(parsed(describeReply("u8")), { version: integer(version) }));
    if (line === "WATCH t") return encode(watchStart()) + encode(schema) + encode(change);
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port }); let watch;
  try {
    watch = await client.watch("t");
    const first = (await watch.next()).value; assert.equal(first.kind, "schema"); assert.equal(first.version, version);
    const second = (await watch.next()).value; assert.equal(second.kind, "change"); assert.equal(second.schemaVersion, version);
  } finally { await watch?.close(); await client.close(); await server.close(); }
});


test("foundation: status masks and persisted filter metadata reject invalid signedness and alignment", () => {
  const base = { area: nullReply, columns: nullReply, column_ids: nullReply, no_before: { type: "boolean", value: false } as ChunkReply, chunks: { type: "boolean", value: false } as ChunkReply };
  for (const fields of [
    { ...base, columns: array(bulk("n")), column_ids: array() },
    { ...base, column_ids: array(integer(1n)) },
    { ...base, area: array(integer(0n), integer(0n), integer(1n)) },
    { ...base, area: array(integer(-(1n << 63n) - 1n), integer(0n), integer(1n), integer(1n)) },
    { ...base, columns: array(bulk("n")), column_ids: array(integer(-1n)) },
    { ...base, chunks: bulk("true") },
  ]) {
    assert.throws(() => parseSlots(array(map({ table: bulk("t"), name: bulk("consumer"), epoch: bulk(EPOCH), acked: integer(0n), retained_bytes: integer(0n), lost: { type: "boolean", value: false }, filters: map(fields) }))), ChunkProtocolError);
  }
  for (const mask of [integer(-1n), integer(1n << 64n), bulk("1")]) {
    assert.throws(() => parseStatus(map({ directory: map({ enabled: array(), compat: mask, ro_compat: integer(0n), incompat: integer(0n) }), tables: array(), activation_pending: { type: "boolean", value: false } })), ChunkProtocolError);
  }
});


const NEXT_EPOCH = "fedcba9876543210fedcba9876543210";
const positionReply = (epoch: string, revision: bigint) => map({ epoch: bulk(epoch), revision: integer(revision) });
const progressPush = (epoch: string, revision: bigint) => push(bulk("progress"), bulk(epoch), integer(revision));
const resyncPush = (epoch: string, revision: bigint, parent: ChunkReply = nullReply, fork: ChunkReply = nullReply) =>
  push(bulk("resync"), bulk(epoch), integer(revision), parent, fork);
const changedEpoch = (epoch: string, revision: bigint, value: ChunkReply = integer(8n)) => push(
  bulk("change"), bulk(epoch), integer(revision), integer(123n), nullReply, integer(1n),
  array(array(integer(0n), integer(0n), nullReply, array(integer(7n), value))), nullReply, nullReply, array());
const chunkEpoch = (epoch: string, revision: bigint) => push(
  bulk("chunks"), bulk(epoch), integer(revision), integer(123n), nullReply, integer(1n),
  array(array(integer(0n), integer(0n), integer(revision), nullReply)), nullReply, nullReply);

for (const mode of ["start race", "resync", "schema then rename"]) {
  test(`WATCH projection binds IDs to the table epoch (${mode})`, async () => {
    const resync = mode === "resync", announced = mode === "schema then rename";
    let descriptions = 0;
    const server = await startFakeServer(({ line }) => {
      if (line === "HELLO 3") return FAKE_HELLO;
      if (line === "DESCRIBE t") {
        const replaced = ++descriptions > (mode === "start race" ? 1 : 2);
        const description = addFields(parsed(describeReply("u8")), {
          epoch: bulk(replaced ? NEXT_EPOCH : EPOCH), version: integer(replaced && announced ? 2n : 1n),
        });
        assert.equal(description.type, "map");
        const columns = description.entries.find(([key]) => key.type === "bulk" && key.value.toString() === "columns")![1];
        assert.equal(columns.type, "array");
        if (replaced) columns.items.forEach((column, index) => {
          assert.equal(column.type, "map");
          column.entries.find(([key]) => key.type === "bulk" && key.value.toString() === "name")![1] = bulk(index === 0 ? "unused" : announced ? "renamed" : "id");
        });
        return encode(description);
      }
      if (line.startsWith("WATCH t COLUMNS id")) return [
        positionReply(mode === "start race" ? NEXT_EPOCH : EPOCH, resync ? 900n : 1n),
        ...(resync || announced ? [resyncPush(NEXT_EPOCH, 4n, bulk(EPOCH), integer(3n))] : []),
        ...(announced ? [push(bulk("schema"), map({ epoch: bulk(NEXT_EPOCH), revision: integer(1n), schema_version: integer(1n),
          dims: integer(2n), columns: array(map({ id: integer(2n), name: bulk("id"), type: bulk("u8"),
            null: { type: "boolean", value: false }, required: { type: "boolean", value: false }, default: nullReply })), chunk_columns: array() }))] : []),
        push(bulk("change"), bulk(NEXT_EPOCH), integer(6n), integer(123n), nullReply, integer(announced ? 2n : 1n),
          array(array(integer(0n), integer(0n), nullReply, array(integer(7n)))), nullReply, nullReply, array()),
      ].map(encode).join("");
      if (line === "UNWATCH") return "+OK\r\n";
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port });
    try {
      if (mode === "start race") {
        await assert.rejects(client.watch("t", { columns: ["id"] }), /projected schema changed/);
        return;
      }
      const watch = await client.watch("t", { columns: ["id"], ...(resync ? { after: { epoch: EPOCH, revision: 900n } } : {}) });
      try {
        assert.equal((await watch.next()).value.kind, "resync");
        if (announced) assert.equal((await watch.next()).value.kind, "schema");
        const event = (await watch.next()).value;
        assert.equal(event.kind, "change");
        assert.deepEqual(event.blocks[0].after, announced ? { renamed: 7 } : { id: 7 });
        assert.equal(descriptions, 3);
      } finally { await watch.close(); }
    } finally { await client.close(); await server.close(); }
  });
}

for (const initialSchemaEpoch of [EPOCH, NEXT_EPOCH]) {
  test("resync review: ordinary transition uses epoch-owned layouts with unchanged version from " + initialSchemaEpoch, { timeout: 5000 }, async () => {
    let descriptions = 0;
    const server = await startFakeServer(({ line }) => {
      if (line === "HELLO 3") return FAKE_HELLO;
      if (line === "DESCRIBE t") {
        const epoch = descriptions++ === 0 ? initialSchemaEpoch : NEXT_EPOCH;
        return encode(addFields(parsed(describeReply(epoch === EPOCH ? "u8" : "text(8)")), { epoch: bulk(epoch) }));
      }
      if (line === "WATCH t AFTER " + EPOCH + " 900") return [
        positionReply(EPOCH, 900n), resyncPush(NEXT_EPOCH, 4n, bulk(EPOCH), integer(3n)),
        progressPush(NEXT_EPOCH, 5n), changedEpoch(NEXT_EPOCH, 6n, bulk("new")), chunkEpoch(NEXT_EPOCH, 7n),
      ].map(encode).join("");
      if (line === "UNWATCH") return "+OK\r\n";
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port }); let watch;
    try {
      watch = await client.watch("t", { after: { epoch: EPOCH, revision: 900n } });
      assert.deepEqual(watch.start, { epoch: EPOCH, revision: 900n });
      const resync = (await watch.next()).value; assert.equal(resync.kind, "resync");
      assert.deepEqual(resync.position, { epoch: NEXT_EPOCH, revision: 4n });
      // The otherwise-unobservable atomic state must not inherit an old epoch's ACK floor.
      assert.equal(Reflect.get(watch, "available"), null);
      const progress = (await watch.next()).value; assert.equal(progress.kind, "progress");
      assert.equal(Reflect.get(watch, "available"), 5n);
      const change = (await watch.next()).value; assert.equal(change.kind, "change");
      assert.deepEqual(change.blocks[0].after, { id: 7, h: "new" });
      const chunks = (await watch.next()).value; assert.equal(chunks.kind, "chunks");
      assert.equal(chunks.chunks[0].version, 7n); assert.equal(Reflect.get(watch, "available"), 7n);
      assert.equal(descriptions, initialSchemaEpoch === EPOCH ? 2 : 1);
      assert.deepEqual(watch.start, { epoch: EPOCH, revision: 900n });
    } finally { await watch?.close(); await client.close(); await server.close(); }
  });
}

test("resync review: eligible wrong epochs and schema pushes cannot authorize a transition", { timeout: 5000 }, async () => {
  const schema = schemaPush(); assert.equal(schema.type, "push"); assert.equal(schema.items[1].type, "map");
  addFields(schema.items[1], { epoch: bulk(NEXT_EPOCH) });
  for (const frame of [progressPush(NEXT_EPOCH, 2n), changedEpoch(NEXT_EPOCH, 2n), chunkEpoch(NEXT_EPOCH, 2n), schema]) {
    const server = await startFakeServer(({ line }) => {
      if (line === "HELLO 3") return FAKE_HELLO;
      if (line === "DESCRIBE t") return encode(addFields(parsed(describeReply("u8")), { epoch: bulk(EPOCH) }));
      if (line === "WATCH t") return encode(positionReply(EPOCH, 1n)) + encode(frame);
      if (line === "UNWATCH") return "+OK\r\n";
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port }); let watch;
    try {
      watch = await client.watch("t");
      await assert.rejects(watch.next(), /event changed its epoch/);
      assert.equal(Reflect.get(watch, "currentEpoch"), EPOCH);
      assert.equal(Reflect.get(watch, "available"), 1n);
      assert.equal(server.requests.filter(({ line }) => line === "DESCRIBE t").length, 1);
    } finally { await watch?.close(); await client.close(); await server.close(); }
  }
});

test("resync review: malformed lineage leaves active epoch and eligible bound unchanged", { timeout: 5000 }, async () => {
  const frames = [
    resyncPush(NEXT_EPOCH, 2n, bulk(EPOCH), nullReply), resyncPush(NEXT_EPOCH, 2n, nullReply, integer(1n)),
    resyncPush(NEXT_EPOCH, 2n, bulk("invalid"), integer(1n)), resyncPush(NEXT_EPOCH, 2n, bulk(EPOCH), integer(-1n)),
    resyncPush(NEXT_EPOCH, 2n, bulk(EPOCH), integer(1n << 64n)), resyncPush(NEXT_EPOCH, -1n),
    push(bulk("resync"), bulk(NEXT_EPOCH), integer(2n)),
  ];
  for (const frame of frames) {
    const server = await startFakeServer(({ line }) => {
      if (line === "HELLO 3") return FAKE_HELLO;
      if (line === "DESCRIBE t") return encode(addFields(parsed(describeReply("u8")), { epoch: bulk(EPOCH) }));
      if (line === "WATCH t") return encode(positionReply(EPOCH, 900n)) + encode(frame) + encode(progressPush(NEXT_EPOCH, 3n));
      if (line === "UNWATCH") return "+OK\r\n";
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port }); let watch;
    try {
      watch = await client.watch("t");
      let failure: unknown;
      await assert.rejects(watch.next(), (error: unknown) => { failure = error; return error instanceof ChunkProtocolError; });
      assert.equal(Reflect.get(watch, "currentEpoch"), EPOCH);
      assert.equal(Reflect.get(watch, "available"), 900n);
      assert.deepEqual(watch.start, { epoch: EPOCH, revision: 900n });
      await assert.rejects(watch.next(), (error: unknown) => error === failure);
    } finally { await watch?.close(); await client.close(); await server.close(); }
  }
});

test("resync review: slots reject cross-epoch resync and retain same-epoch delivered bounds", { timeout: 5000 }, async () => {
  for (const epoch of [EPOCH, NEXT_EPOCH]) {
    const server = await startFakeServer(({ line }) => {
      if (line === "HELLO 3") return FAKE_HELLO;
      if (line === "DESCRIBE t") return encode(addFields(parsed(describeReply("u8")), { epoch: bulk(EPOCH) }));
      if (line === "WATCH t SLOT 'consumer'") return [positionReply(EPOCH, 9n), changedEpoch(EPOCH, 10n), resyncPush(epoch, 20n), progressPush(EPOCH, 11n)].map(encode).join("");
      if (line.startsWith("ACK ")) return null;
      if (line === "UNWATCH") return "+OK\r\n";
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port }); let watch;
    try {
      watch = await client.watch("t", { slot: "consumer" });
      assert.equal((await watch.next()).value.kind, "change");
      await assert.rejects(watch.ack(11n), ChunkProtocolError);
      if (epoch !== EPOCH) {
        await assert.rejects(watch.next(), /slot resync changed its epoch/);
        assert.equal(Reflect.get(watch, "currentEpoch"), EPOCH);
        assert.equal(Reflect.get(watch, "available"), 10n);
      } else {
        assert.equal((await watch.next()).value.kind, "resync");
        await assert.rejects(watch.ack(20n), ChunkProtocolError);
        await watch.ack(10n);
        assert.equal((await watch.next()).value.kind, "progress"); await watch.ack(11n);
        await watch.close();
        assert.deepEqual(server.requests.filter(({ line }) => line.startsWith("ACK ")).map(({ line }) => line), ["ACK 10", "ACK 11"]);
      }
      assert.deepEqual(watch.start, { epoch: EPOCH, revision: 9n });
    } finally { await watch?.close(); await client.close(); await server.close(); }
  }
});

test("progress consumer review: progress before schema preserves schema-before-row ordering", { timeout: 5000 }, async () => {
  const description = parsed(describeReply("u64")); assert.equal(description.type, "map");
  const columns = description.entries.find(([key]) => key.type === "bulk" && key.value.toString() === "columns")![1];
  const schema = push(bulk("schema"), map({ epoch: bulk(EPOCH), revision: integer(3n), schema_version: integer(2n), dims: integer(2n), columns, chunk_columns: array() }));
  const change = changedEpoch(EPOCH, 4n, integer(9007199254740993n)); assert.equal(change.type, "push"); change.items[5] = integer(2n);
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return encode(addFields(parsed(describeReply("u8")), { epoch: bulk(EPOCH) }));
    if (line === "WATCH t") return [positionReply(EPOCH, 1n), progressPush(EPOCH, 2n), schema, change].map(encode).join("");
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port }); let watch;
  try {
    watch = await client.watch("t");
    const received = await schemaAfterProgress(watch); assert.equal(received.version, 2);
    assert.equal(received.columns[1].typeName, "u64");
    const row = (await watch.next()).value; assert.equal(row.kind, "change");
    assert.equal(row.schemaVersion, received.version); assert.equal(row.blocks[0].after!.h, 9007199254740993n);
  } finally { await watch?.close(); await client.close(); await server.close(); }
});

test("progress consumer review: delivered progress precedes the actual NO_TABLE terminal error", { timeout: 5000 }, async () => {
  let delivered!: () => void; const observed = new Promise<void>((resolve) => { delivered = resolve; });
  let terminate!: () => void;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t") { terminate = () => { socket.write("-ERR NO_TABLE reason=watch_table_dropped watched table was dropped\r\n"); }; return encode(positionReply(EPOCH, 1n)) + encode(progressPush(EPOCH, 2n)); }
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port }); let watch;
  try {
    watch = await client.watch("t"); let progressCount = 0;
    const terminated = noTableAfterProgress({ start: watch.start, next: async () => {
      const next = await watch!.next();
      if (!next.done && next.value.kind === "progress") { progressCount++; delivered(); }
      return next;
    } });
    await observed; terminate(); await terminated;
    assert.equal(progressCount, 1);
    await assert.rejects(watch.next(), (error: unknown) => error instanceof ChunkServerError && error.serverCode === "NO_TABLE");
  } finally { await watch?.close(); await client.close(); await server.close(); }
});

test("progress consumer review: bounded helpers reject mutations, invalid progress and non-NO_TABLE endings", { timeout: 5000 }, async () => {
  const start = { epoch: EPOCH, revision: 1n };
  const progress = { kind: "progress" as const, position: { epoch: EPOCH, revision: 2n } };
  const mutation = { kind: "change" as const, position: start, commitTimeMs: 1n, user: null, schemaVersion: 1, blocks: [] };
  for (const consumer of [schemaAfterProgress, noTableAfterProgress]) {
    await assert.rejects(consumer({ start, next: async () => ({ done: false, value: mutation }) }), /unexpected change/);
    await assert.rejects(consumer({ start, next: async () => ({ done: false, value: { ...progress, position: { epoch: NEXT_EPOCH, revision: 2n } } }) }), /invalid progress/);
    await assert.rejects(consumer({ start, next: async () => ({ done: false, value: progress }) }), /more than 16 progress/);
    await assert.rejects(consumer({ start, next: async () => ({ done: true, value: undefined }) }), /stream ended/);
  }
  await assert.rejects(noTableAfterProgress({ start, next: async () => { throw new ChunkServerError("SLOT_LOST", "lost", { phase: "response" }); } }), (error: unknown) => error instanceof ChunkServerError && error.serverCode === "SLOT_LOST");
});


const maximumVersion = (1n << 64n) - 1n;
type ProducerReplyCase = { wire: string; version?: bigint; malformedFrame?: boolean; unknownOutcome?: boolean };
const producerCases: ProducerReplyCase[] = [
  { wire: ":0\r\n", version: 0n }, { wire: "(" + maximumVersion + "\r\n", version: maximumVersion },
  { wire: ":-1\r\n" }, { wire: "(" + (1n << 64n) + "\r\n" },
  { wire: "+OK\r\n" }, { wire: "$4\r\nnope\r\n" }, { wire: ",1\r\n" },
  { wire: "#t\r\n" }, { wire: "*0\r\n" }, { wire: "_\r\n" }, { wire: ":1.5\r\n", malformedFrame: true },
];
const producerSchema = parseDescribe(parsed(describeReply("u8"))).schema;
const producerForm = encodeSectionedChunk(parseDescribe(parsed(describeReply("u8"))), emptyChunk(producerSchema));
const producerOperations = [
  { name: "SET BLOCK", send: (client: ChunkClient) => client.setBlock(0, 0, { h: 8 }) },
  { name: "DELETE BLOCK", send: (client: ChunkClient) => client.deleteBlock(0, 0) },
  { name: "SET CHUNK typed", command: "SET CHUNK", send: (client: ChunkClient) => client.setChunk(0, 0, emptyChunk(producerSchema)) },
  { name: "SET CHUNK raw", command: "SET CHUNK", send: (client: ChunkClient) => client.setChunkRaw(0, 0, producerForm) },
];

for (const operation of producerOperations) {
  test("producer review: " + operation.name + " accepts uint64 boundaries and rejects malformed versions once", { timeout: 10000 }, async () => {
    const command = operation.command ?? operation.name;
    for (const reply of producerCases) {
      const server = await startFakeServer(({ line }) => {
        if (line === "HELLO 3") return FAKE_HELLO;
        if (line === "DESCRIBE t") return describeReply("u8");
        if (line.startsWith(command + " ")) return reply.wire;
        if (line === "PING") return "+PONG\r\n";
        throw new Error(line);
      });
      const client = new ChunkClient({ port: server.port, table: "t" });
      try {
        if (reply.version !== undefined) assert.equal(await operation.send(client), reply.version);
        else await assert.rejects(operation.send(client), (error: unknown) => error instanceof ChunkProtocolError &&
          error.phase === "protocol" && (reply.malformedFrame || error.command === command));
        assert.equal(await client.ping(), "PONG");
        assert.equal(server.requests.filter(({ line }) => line.startsWith(command + " ")).length, 1);
      } finally { await client.close(); await server.close(); }
    }
  });
}

test("producer review: COMMIT checks uint64, preserves null, and never replays malformed or unknown outcomes", { timeout: 10000 }, async () => {
  const replies: ProducerReplyCase[] = [...producerCases, { wire: "-ERR OUTCOME_UNKNOWN stage=publish unknown result\r\n", unknownOutcome: true }];
  for (const reply of replies) {
    const server = await startFakeServer(({ line }) => {
      if (line === "HELLO 3") return FAKE_HELLO;
      if (line === "DESCRIBE t") return describeReply("u8");
      if (line === "BEGIN" || line === "ROLLBACK") return "+OK\r\n";
      if (line.startsWith("SET BLOCK ")) return "_\r\n";
      if (line === "COMMIT") return reply.wire;
      if (line === "PING") return "+PONG\r\n";
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port, table: "t" }); let callbacks = 0;
    try {
      const nullCommit = reply.wire === "_\r\n";
      const transaction = client.transaction(async (tx) => {
        callbacks++;
        if (!nullCommit) await tx.setBlock(0, 0, { h: 8 });
      }, { retries: 9 });
      if (nullCommit) assert.equal(await transaction, null);
      else if (reply.version !== undefined) assert.equal(await transaction, reply.version);
      else if ("unknownOutcome" in reply) await assert.rejects(transaction, (error: unknown) =>
        error instanceof ChunkOutcomeUnknownError && error.retryClass === "unknown_outcome" && error.stage === "publish");
      else await assert.rejects(transaction, (error: unknown) => error instanceof ChunkProtocolError &&
        error.phase === "protocol" && (reply.malformedFrame || error.command === "COMMIT"));
      assert.equal(await client.ping(), "PONG");
      assert.equal(callbacks, 1);
      for (const command of ["BEGIN", "COMMIT"]) assert.equal(server.requests.filter(({ line }) => line === command).length, 1);
      assert.equal(server.requests.filter(({ line }) => line.startsWith("SET BLOCK ")).length, nullCommit ? 0 : 1);
    } finally { await client.close(); await server.close(); }
  }
  const arbitrary = (1n << 100n) + 123n;
  assert.deepEqual(parseReply(Buffer.from("(" + arbitrary + "\r\n"))!.reply, integer(arbitrary));
});

const binaryBulk = (bytes: Buffer) => Buffer.concat([Buffer.from("$" + bytes.length + "\r\n"), bytes, Buffer.from("\r\n")]);

test("raw write review: unknown columns retain exact raw reads and typed neighbors but cannot send SET", { timeout: 5000 }, async () => {
  const description = parsed(describeReply("future(17)")); assert.equal(description.type, "map");
  const columns = description.entries.find(([key]) => key.type === "bulk" && key.value.toString() === "columns")![1]; assert.equal(columns.type, "array");
  columns.items.push(map({ id: integer(3n), name: bulk("tail"), type: bulk("text(8)"), null: { type: "boolean", value: false }, required: { type: "boolean", value: false }, default: nullReply }));
  const raw = Buffer.from([0, 255, 13, 10, 128, 36, 0, 10]);
  const unknownValue = Buffer.from([255, 0, 13, 10]);
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return encode(description);
    if (line === "GET CHUNK 0 0 FROM t") return binaryBulk(raw);
    if (line === "GET AREA 0 0 TO 0 0 FROM t") return Buffer.concat([Buffer.from("*1\r\n*3\r\n:0\r\n:0\r\n"), binaryBulk(raw)]);
    if (line === "GET BLOCK 0 0 FROM t COLUMNS id, h, tail") return Buffer.concat([Buffer.from("*3\r\n:7\r\n"), binaryBulk(unknownValue), binaryBulk(Buffer.from("neighbor"))]);
    if (line === "PING") return "+PONG\r\n";
    if (line.startsWith("SET CHUNK ")) return ":1\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    assert.deepEqual(await client.getChunkRaw(0, 0), raw);
    assert.deepEqual(await client.getAreaRaw({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 }), [{ cx: 0, cy: 0, chunk: raw }]);
    assert.deepEqual(await client.getBlock(0, 0), { id: 7, h: unknownValue, tail: "neighbor" });
    await assert.rejects(client.setChunkRaw(0, 0, raw), (error: unknown) => error instanceof ChunkUnknownColumnTypeError &&
      error.phase === "request" && error.command === "SET CHUNK" && /column h/.test(error.message) && /future\(17\)/.test(error.message) && /known column widths/.test(error.message) && !/use raw chunk forms/.test(error.message));
    assert.equal(await client.ping(), "PONG");
    assert.equal(server.requests.filter(({ line }) => line.startsWith("SET CHUNK ")).length, 0);
    assert.equal(server.connections, 1);
  } finally { await client.close(); await server.close(); }
});

test("raw write review: known-width exact frame bound is sent, one extra byte is refused without disconnect", { timeout: 5000 }, async () => {
  const description = parsed(describeReply("bytes(6)")); assert.equal(description.type, "map");
  const options = description.entries.find(([key]) => key.type === "bulk" && key.value.toString() === "options")![1]; assert.equal(options.type, "map");
  addFields(options, { var_max_chunk_bytes: integer(18n) });
  const layout = parseDescribe(description);
  const bound = chunkFormLimit(layout);
  assert.equal(bound, 64 * 1024 * 1024 + 158);
  const state = emptyChunk(layout.schema);
  state.present[0] = true; state.columns.id[0] = 7;
  const value = Buffer.from([0, 255, 13, 10, 128, 36]);
  state.columns.h[0] = value;
  const form = encodeSectionedChunk(layout, state);
  const decoded = decodeChunkForm(layout, form, [0, 1]);
  assert.equal(decoded.columns.id[0], 7); assert.deepEqual(decoded.columns.h[0], value);
  const server = await startFakeServer(({ line, frames }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return encode(description);
    if (line === "SET CHUNK 0 0 IN t $1") { assert.deepEqual(frames, [form]); return "(" + maximumVersion + "\r\n"; }
    if (line === "PING") return "+PONG\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    assert.equal(await client.setChunkRaw(0, 0, form), maximumVersion);
    await assert.rejects(client.setChunkRaw(0, 0, Buffer.alloc(bound + 1)), (error: unknown) =>
      error instanceof ChunkProtocolError && error.phase === "request" && error.command === "SET CHUNK" && new RegExp(`at most ${bound} bytes, got ${bound + 1}`).test(error.message));
    assert.equal(await client.ping(), "PONG");
    assert.equal(server.requests.filter(({ line }) => line.startsWith("SET CHUNK ")).length, 1);
    assert.equal(await client.setChunkRaw(0, 0, form), maximumVersion);
    assert.equal(server.requests.filter(({ line }) => line.startsWith("SET CHUNK ")).length, 2);
    assert.equal(server.connections, 1);
  } finally { await client.close(); await server.close(); }
});

for (const dims of [2, 3] as const) test(`WATCH REPLICATION binds ${dims}D before decoding an extended first collect`, async () => {
  const coords = [integer(4n), integer(5n), ...(dims === 3 ? [integer(6n)] : [])];
  const collect = push(bulk("collect"), bulk(EPOCH), integer(101n),
    array(array(...coords, integer(100n), integer(200n), integer(999n))));
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "WATCH t REPLICATION") return encode(watchStart()) + encode(collect);
    if (line === "DESCRIBE t" && dims === 2) return encode(addFields(parsed(describeReply("u8")), { epoch: bulk(EPOCH), dims: integer(2n) }));
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchReplication("t", dims === 3 ? { dims } : {});
  try {
    assert.deepEqual((await watch.next()).value, { kind: "collect", position: { epoch: EPOCH, revision: 101n },
      chunks: [{ cx: 4n, cy: 5n, ...(dims === 3 ? { cz: 6n } : {}), version: 100n, commitTimeMs: 200n }], wire: Buffer.from(encode(collect)) });
    assert.equal(server.requests.filter(({ line }) => line === "DESCRIBE t").length, dims === 2 ? 1 : 0);
  } finally { await watch.close(); await client.close(); await server.close(); }
});

test("resumable replication reuses learned dimensions only for the same epoch", { timeout: 5000 }, async () => {
  const other = "a".repeat(32);
  const n = map({ id: integer(1n), name: bulk("n"), type: bulk("u8"), null: { type: "boolean", value: false },
    required: { type: "boolean", value: false }, default: nullReply });
  const schema = push(bulk("schema"), map({ epoch: bulk(EPOCH), revision: integer(2n), schema_version: integer(1n),
    dims: integer(3n), columns: array(n), chunk_columns: array(), checks: array(), step: array() }));
  const collect = (epoch: string, revision: bigint, ...coords: bigint[]) => push(bulk("collect"), bulk(epoch), integer(revision),
    array(array(...coords.map(integer), integer(1n), integer(200n), integer(999n))));
  let disconnect: (() => void) | undefined;
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "UNWATCH") return "+OK\r\n";
    if (line === "WATCH t REPLICATION") {
      disconnect = () => { socket.end(); };
      return encode(watchStart()) + encode(schema);
    }
    if (line === `WATCH t REPLICATION AFTER ${EPOCH} 2`) {
      disconnect = () => { socket.end(); };
      return encode(positionReply(EPOCH, 2n)) + encode(collect(EPOCH, 3n, 4n, 5n, 6n));
    }
    if (line === `WATCH t REPLICATION AFTER ${EPOCH} 3`) {
      const resync = push(bulk("resync"), bulk(other), integer(8n), nullReply, nullReply);
      return encode(positionReply(EPOCH, 3n)) + encode(resync) + encode(collect(other, 9n, 4n, 5n));
    }
    if (line === "DESCRIBE t") return encode(addFields(parsed(describeReply("u8")), { epoch: bulk(other), dims: integer(2n) }));
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  const watch = await client.watchReplicationResumable("t", { initialReconnectDelayMs: 1, maxReconnectDelayMs: 2 });
  try {
    assert.equal((await watch.next()).value.kind, "schema");
    disconnect!();
    assert.deepEqual((await watch.next()).value.chunks, [{ cx: 4n, cy: 5n, cz: 6n, version: 1n, commitTimeMs: 200n }]);
    assert.equal(server.requests.filter(({ line }) => line === "DESCRIBE t").length, 0);
    disconnect!();
    assert.equal((await watch.next()).value.kind, "resync");
    assert.deepEqual((await watch.next()).value.chunks, [{ cx: 4n, cy: 5n, version: 1n, commitTimeMs: 200n }]);
    assert.equal(server.requests.filter(({ line }) => line === "DESCRIBE t").length, 1);
  } finally { await watch.close(); await client.close(); await server.close(); }
});

// Earlier servers sent more fields, which mean nothing to this client.
for (const older of [false, true]) test(`managed HELLO and SHOW REPLICATION GROUP retain the write fence, identities, voters and exact optional positions${older ? " of an earlier server" : ""}`, async () => {
  const extra: Record<string, ChunkReply> = older ? { elections_fenced: { type: "boolean", value: true }, mode: bulk("synchronous"), sync_writes: { type: "boolean", value: true } } : {};
  const fences: Record<string, ChunkReply> = { writes_fenced: { type: "boolean", value: true }, ...extra };
  const waits = { memberId: "west", endpoint: "chunks://west.example:4242/", reason: "peer_unreachable" };
  const waiting = { state: bulk("waiting"), ...fences, member_id: bulk(waits.memberId), endpoint: bulk(waits.endpoint), reason: bulk(waits.reason) };
  const detail = "chunks://east.example:4242/ does not answer";
  const identity = { groupId: EPOCH, memberId: "east", identity: "1".repeat(32), genesis: "a".repeat(64), configurationIndex: (1n << 64n) - 1n };
  const active = { state: bulk("bootstrapped"), ...fences, group_id: bulk(identity.groupId), member_id: bulk(identity.memberId),
    identity: bulk(identity.identity), genesis: bulk(identity.genesis), configuration_index: integer(identity.configurationIndex) };
  const voter = { memberId: "east", identity: identity.identity, endpoint: "east.example:4242" };
  const voters = array(map({ member_id: bulk(voter.memberId), identity: bulk(voter.identity), endpoint: bulk(voter.endpoint) }));
  const commitTerm = 9007199254740993n, commitIndex = (1n << 64n) - 1n;
  const group = { state: "bootstrapped", writesFenced: true, ...identity };
  for (const [login, shown, expectedLogin, expected] of [
    [undefined, map({ state: bulk("standalone") }), undefined, { state: "standalone" }],
    [map(waiting), map({ ...waiting, detail: bulk(detail), later: array() }), { state: "waiting", ...waits }, { state: "waiting", ...waits, detail }],
    [map({ ...waiting, state: bulk("joining") }), map({ state: bulk("joining"), ...fences }), { state: "joining", ...waits }, { state: "joining" }],
    [map({ state: bulk("later_state") }), map({ state: bulk("later_state"), reason: bulk("later") }),
      { state: "other", reported: "later_state" }, { state: "other", reported: "later_state", reason: "later" }],
    [map(active), map({ ...active, voters }), group, { ...group, voters: [voter] }],
    [map(active), map({ ...active, voters, commit_term: integer(commitTerm), commit_index: integer(commitIndex) }), group,
      { ...group, voters: [voter], commitTerm, commitIndex }],
  ] as const) {
    const server = await startFakeServer(({ line }) => {
      if (line === "HELLO 3") return encode(addFields(parsed(FAKE_HELLO), { replication: map({
        role: bulk(login ? "unknown" : "primary"), read_only: { type: "boolean", value: !!login }, ...(login ? { group: login } : {}),
      }) }));
      if (line === "SHOW REPLICATION GROUP") return encode(shown);
      throw new Error(line);
    });
    const client = new ChunkClient({ port: server.port }), pool = new ChunkPool({ port: server.port, maxConnections: 1 });
    try {
      await client.connect();
      assert.deepEqual(client.serverInfo()?.replication?.group, expectedLogin);
      assert.deepEqual(await client.showReplicationGroup(), expected);
      assert.deepEqual(await pool.showReplicationGroup(), expected);
    } finally { await pool.close(); await client.close(); await server.close(); }
  }
  for (const invalid of [map({ state: integer(1n) }), map({ ...active, genesis: bulk("bad") }), map({ ...active, identity: bulk("east") }),
    map({ ...active, configuration_index: integer(0n) }), map({ ...active, writes_fenced: integer(1n) }), map({ ...waiting, reason: integer(1n) })]) {
    assert.throws(() => parseServerInfo(addFields(parsed(FAKE_HELLO), { replication: map({
      role: bulk("unknown"), read_only: { type: "boolean", value: true }, group: invalid,
    }) })), ChunkProtocolError);
  }
  const truncated = map({ ...active, voters, commit_index: integer(1n) });
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : encode(truncated));
  const client = new ChunkClient({ port: server.port });
  try { await assert.rejects(client.showReplicationGroup(), /commit_term/); }
  finally { await client.close(); await server.close(); }
});
