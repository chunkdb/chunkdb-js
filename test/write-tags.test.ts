import test from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkProtocolError, ChunkReturningDecodeError, emptyChunk, expr } from "../src/index";
import { describeReply, startFakeServer, watchPosition } from "./fake-server";
import { array, bulk, EPOCH, extendMap, helloWith, integer, map, NULL, push, unsignedFrame } from "./wire-fixtures";

const tag = Buffer.from([0x00, 0x0a, 0xff]);
const empty = Buffer.alloc(0);
const helloLine = "HELLO 3 WITH default_tag = x'000aff'";

function withBinaryTag(reply: string): Buffer {
  const marker = "$3\r\nxyz\r\n";
  const start = reply.indexOf(marker);
  assert.ok(start >= 0);
  const payload = start + "$3\r\n".length;
  return Buffer.concat([Buffer.from(reply.slice(0, payload)), tag, Buffer.from(reply.slice(payload + 3))]);
}

test("write tags follow write options and bind the final binary frame, including an empty tag", async () => {
  const server = await startFakeServer(({ line, frames }) => {
    switch (line) {
      case helloLine:
        return withBinaryTag(extendMap(helloWith("write_tags", "messages", "block_batches"),
          { options: map({ default_tag: bulk("xyz") }) }));
      case "DESCRIBE t": return describeReply("u8");
      case "SET BLOCK 0 0 IN t h = $2 IF id = $1 RETURNING h PUBLISH 'edits' $3 TAG $4":
        assert.deepEqual(frames, [unsignedFrame(7), unsignedFrame(9), Buffer.from("saved"), tag]);
        return map({ applied: "#t\r\n", version: integer(5), rows: array(array(integer(0), integer(0), integer(9))) });
      case "DELETE BLOCK 0 0 FROM t IF VERSION 5 TAG $1":
        assert.deepEqual(frames, [empty]);
        return integer(6);
      case "SET CHUNK 0 0 IN t BLOCKS (SET 0 0 h = $1), (DELETE 1 0) IF ABSENT TAG $2":
        assert.deepEqual(frames, [unsignedFrame(9), tag]);
        return integer(7);
      case "BEGIN TAG $1":
        assert.deepEqual(frames, [tag]);
        return "+OK\r\n";
      case "SET CHUNK 0 0 IN t BLOCKS (SET 0 0 h = $1) TAG $2":
        assert.deepEqual(frames, [unsignedFrame(1), tag]);
        return NULL;
      case "COMMIT": return integer(8);
      default: throw new Error(line);
    }
  });
  const client = new ChunkClient({ port: server.port, table: "t", helloOptions: { default_tag: tag } });
  try {
    await client.connect();
    assert.deepEqual(client.serverInfo()?.options?.default_tag, tag);
    const result = await client.setBlockReturning(0, 0, { h: 9 }, {
      condition: "id = $1", args: [{ column: "id", value: 7 }], returning: { columns: ["h"] },
      publish: { channel: "edits", payload: "saved" }, tag,
    });
    assert.deepEqual(result, { applied: true, version: 5n, rows: [{ x: 0n, y: 0n, values: { h: 9 } }] });
    assert.equal(await client.deleteBlock(0, 0, { ifVersion: 5n, tag: empty }), 6n);
    assert.equal(await client.setChunkBlocks([0, 0], [
      { kind: "set", point: [0, 0], values: { h: 9 } }, { kind: "delete", point: [1, 0] },
    ], { ifAbsent: true, tag }), 7n);
    assert.equal(await client.transaction(async (tx) => {
      await tx.setChunkBlocks([0, 0], [{ kind: "set", point: [0, 0], values: { h: 1 } }], { tag });
    }, { tag }), 8n);
    await assert.rejects(client.transaction(() => {}, { readOnly: true, tag }), /BEGIN READ ONLY/);
    await assert.rejects(client.deleteBlock(0, 0, { tag: Buffer.alloc(257) }), ChunkProtocolError);
    assert.equal(server.requests.filter(({ line }) => line.startsWith("BEGIN")).length, 1);
    assert.equal(server.requests.filter(({ line }) => line.startsWith("DELETE")).length, 1);
  } finally { await client.close(); await server.close(); }
});

test("default tag deferral and feed tags preserve binary, empty and null values", async () => {
  const change = push(bulk("change"), bulk(EPOCH), integer(2), integer(3), NULL, integer(1),
    array(array(integer(0), integer(0), NULL, array(integer(1), integer(2)))), bulk("xyz"), NULL, array());
  const chunks = (revision: number, tagFrame: string) =>
    push(bulk("chunks"), bulk(EPOCH), integer(revision), integer(3), NULL, integer(1),
      array(array(integer(0), integer(0), integer(revision), NULL)), tagFrame, NULL);
  const server = await startFakeServer(({ line }) => {
    if (line === helloLine) {
      return extendMap(helloWith("write_tags"), { not_applied: map({ default_tag: map({ reason: bulk("feature_disabled") }) }) });
    }
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "WATCH t") return withBinaryTag(watchPosition(EPOCH, 1) + change);
    if (line === "WATCH t CHUNKS") return watchPosition(EPOCH, 2) + chunks(3, bulk("")) + chunks(4, NULL);
    if (line === "UNWATCH") return "+OK\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port, helloOptions: { default_tag: tag } });
  try {
    await client.connect();
    assert.equal(client.serverInfo()?.notApplied?.default_tag.reason, "feature_disabled");
    const watch = await client.watch("t");
    try {
      const event = (await watch.next()).value;
      assert.deepEqual([event.kind, event.tag], ["change", tag]);
    } finally { await watch.close(); }
    const chunkWatch = await client.watch("t", { chunks: true });
    try {
      const events = [(await chunkWatch.next()).value, (await chunkWatch.next()).value];
      assert.deepEqual(events.map(({ kind, tag }) => [kind, tag]), [["chunks", empty], ["chunks", null]]);
    } finally { await chunkWatch.close(); }
  } finally { await client.close(); await server.close(); }
});

test("full, projected and metadata chunk mutations keep their data before the tag", async () => {
  const description = extendMap(describeReply("u8"), { chunk_columns: array(map({
    id: integer(1), name: bulk("owner"), type: bulk("u8"), null: "#f\r\n", required: "#f\r\n", default: NULL,
  })) });
  const server = await startFakeServer(({ line, frames }) => {
    if (line === "HELLO 3") return helloWith("write_tags");
    if (line === "DESCRIBE t") return description;
    if (line === "SET CHUNK 0 0 IN t $1 TAG $2" || line === "SET CHUNK 0 0 IN t COLUMNS h $1 TAG $2") {
      assert.ok(frames[0] && frames[0].length > 32);
    } else {
      assert.equal(line, "SET CHUNK 0 0 IN t META owner = $1 TAG $2");
      assert.deepEqual(frames[0], unsignedFrame(3));
    }
    assert.deepEqual(frames[1], tag);
    return integer(7);
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    const state = emptyChunk(await client.describe());
    assert.equal(await client.setChunk(0, 0, state, { tag }), 7n);
    const form = server.requests.at(-1)!.frames[0]!;
    assert.equal(await client.setChunkRaw(0, 0, form, { tag }), 7n);
    assert.equal(await client.setChunkColumns(0, 0, ["h"], state, { tag }), 7n);
    assert.equal(await client.setChunkMetadata(0, 0, { owner: 3 }, { tag }), 7n);
    assert.equal(server.requests.filter(({ line }) => line.startsWith("SET CHUNK")).length, 4);
  } finally { await client.close(); await server.close(); }
});

test("batch edits reject block conditions and arguments before an IF ABSENT write", async () => {
  const unexpected: string[] = [];
  const server = await startFakeServer(({ line }) => {
    unexpected.push(line);
    if (line === "HELLO 3") return helloWith("block_batches");
    if (line === "DESCRIBE t") return describeReply("u8");
    return integer(1);
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  const edits = [{ kind: "delete", point: [0, 0] }] as const;
  try {
    // @ts-expect-error A batch accepts chunk guards, and checks JS callers too.
    await assert.rejects(client.setChunkBlocks([0, 0], edits, { ifAbsent: true, condition: "FALSE" }), /condition needs a block write/);
    // @ts-expect-error A batch takes its edit values directly.
    await assert.rejects(client.setChunkBlocks([0, 0], edits, { ifAbsent: true, args: [] }), /args need a block write/);
    assert.deepEqual(unexpected, []);
  } finally { await client.close(); await server.close(); }
});

test("bound block versions use a u64 frame before publish and tag, and transactions decode RETURNING", async () => {
  const max = (1n << 64n) - 1n;
  const applied = (version: string, rows: string) => map({ applied: "#t\r\n", version, rows });
  const server = await startFakeServer(({ line, frames }) => {
    switch (line) {
      case "HELLO 3": return helloWith("returning", "write_tags", "messages");
      case "DESCRIBE t": return describeReply("u8");
      case "SET BLOCK 0 0 IN t h = $1 IF VERSION $2 PUBLISH 'world.edit' $3 TAG $4":
        assert.deepEqual(frames, [unsignedFrame(7), unsignedFrame(max), Buffer.from("saved"), Buffer.from([0])]);
        return integer(max);
      case "DELETE BLOCK 0 0 FROM t IF VERSION $1 RETURNING OLD h":
        assert.deepEqual(frames, [unsignedFrame(max)]);
        return map({ applied: "#f\r\n", version: integer(5), rows: array() });
      case "BEGIN": return "+OK\r\n";
      case "SET BLOCK 0 0 IN t h = $1 RETURNING h":
        assert.deepEqual(frames, [unsignedFrame(7)]);
        return applied(NULL, array(array(integer(0), integer(0), integer(7))));
      case "COMMIT": return integer(6);
      default: throw new Error(line);
    }
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    assert.equal(await client.setBlock(0, 0, { h: 7 }, {
      ifVersionParameter: max, publish: { channel: "world.edit", payload: "saved" }, tag: Uint8Array.of(0),
    }), max);
    const beforeDelete = server.requests.length;
    await assert.rejects(client.deleteBlockReturning(0, 0), /returning\.old/);
    assert.equal(server.requests.length, beforeDelete);
    assert.deepEqual(await client.deleteBlockReturning(0, 0, { ifVersionParameter: max, returning: { old: true, columns: ["h"] } }),
      { applied: false, version: 5n, rows: [] });
    assert.equal(await client.transaction(async (tx) => {
      assert.deepEqual(await tx.setBlockReturning(0, 0, { h: 7 }, { returning: { columns: ["h"] } }), {
        applied: true, version: null, rows: [{ x: 0n, y: 0n, values: { h: 7 } }],
      });
    }), 6n);
  } finally { await client.close(); await server.close(); }
});

test("HELLO preserves parameter bytes and tolerates future capabilities", async () => {
  const tag = Buffer.from([0xff, 0, 0x0a]);
  const name = Buffer.from("world");
  const server = await startFakeServer(({ line, frames }) => {
    assert.equal(line, "HELLO 3 WITH block_value_lookup = TRUE, client_name = $1, statement_timeout_ms = $2, default_tag = $3");
    assert.deepEqual(frames, [name, unsignedFrame(500), tag]);
    const reply = extendMap(helloWith("write_tags", "future_feature"), {
      options: map({ statement_timeout_ms: integer(500), client_name: bulk("world"), default_tag: bulk("XXX"), block_value_lookup: "#t\r\n" }),
      future: array(NULL),
    });
    const start = reply.indexOf("XXX");
    return Buffer.concat([Buffer.from(reply.slice(0, start)), tag, Buffer.from(reply.slice(start + 3))]);
  });
  const client = new ChunkClient({ port: server.port, helloOptions: { block_value_lookup: true },
    helloOptionParameters: { client_name: name, statement_timeout_ms: unsignedFrame(500), default_tag: tag } });
  try {
    await client.connect();
    assert.deepEqual(client.serverInfo()?.features, ["write_tags", "future_feature"]);
    assert.deepEqual(client.serverInfo()?.options, { client_name: "world", statement_timeout_ms: 500, default_tag: tag, block_value_lookup: true });
  } finally { await client.close(); await server.close(); }
});

test("RETURNING treats a leading old or new projection as a column name", async () => {
  const returning = map({ applied: "#t\r\n", version: integer(3), rows: array(array(integer(0), integer(0), integer(1))) });
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("returning");
    if (line === "DESCRIBE t") return describeReply("u8").replace(bulk("h"), bulk("new"));
    if (line === "SET BLOCK 0 0 IN t new = $1 RETURNING NEW new") return returning;
    if (line === "DELETE BLOCK 0 0 FROM t RETURNING OLD new") return returning;
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    const columns = ["new"];
    assert.deepEqual((await client.setBlockReturning(0, 0, { new: 1 }, { returning: { columns } })).rows[0].values, { new: 1 });
    assert.deepEqual((await client.deleteBlockReturning(0, 0, { returning: { old: true, columns } })).rows[0].values, { new: 1 });
  } finally { await client.close(); await server.close(); }
});

for (const deleting of [false, true]) test("RETURNING preserves a confirmed " + (deleting ? "delete" : "increment") + " when the row layout changed", async () => {
  const version = (1n << 64n) - 1n;
  const values = deleting ? [1] : [1, 8, 5];
  const row = [0, 0, ...values];
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("returning");
    if (line === "DESCRIBE t") return describeReply("u8");
    if (line === "SET BLOCK 0 0 IN t h = h + 1 RETURNING *" || line === "DELETE BLOCK 0 0 FROM t RETURNING OLD *") {
      return map({ applied: "#t\r\n", version: integer(version), rows: array(array(...row.map(integer))) });
    }
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port, table: "t" });
  try {
    await client.describe();
    const result = deleting ? client.deleteBlockReturning(0, 0, { returning: { old: true } }) :
      client.setBlockReturning(0, 0, { h: expr("h + 1") });
    await assert.rejects(result, (error: unknown) => {
      assert.ok(error instanceof ChunkReturningDecodeError);
      assert.equal(error.applied, true);
      assert.equal(error.version, version);
      assert.equal(error.retryClass, undefined);
      assert.ok(error.cause instanceof ChunkProtocolError);
      assert.deepEqual(error.rawRows, [{ type: "array", items: row.map((n) => ({ type: "integer", value: BigInt(n) })) }]);
      return true;
    });
    assert.equal(server.requests.length, 3);
    assert.equal(server.requests.filter(({ line }) => line.includes("RETURNING")).length, 1);
  } finally { await client.close(); await server.close(); }
});
