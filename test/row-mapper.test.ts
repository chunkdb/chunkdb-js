import assert from "node:assert/strict";
import test from "node:test";
import { ChunkClient, ChunkPool, ChunkProtocolError } from "../src/index";
import { describeReply, FAKE_HELLO, startFakeServer } from "./fake-server";

const columns = { id: "u10", h: "u64" } as const;

test("row descriptions match both DESCRIBE column domains and dimensions", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    assert.equal(line, "DESCRIBE t");
    return describeReply("u64");
  });
  const pool = new ChunkPool({ port: server.port, maxConnections: 1 });
  try {
    assert.equal((await pool.rowMapper("t", { dims: 2, columns })).schemaVersion, 1);
    for (const description of [
      { dims: 3, columns },
      { dims: 2, columns: { ...columns, h: "u53" } },
      { dims: 2, columns: { ...columns, h: { type: "u64", nullable: true } } },
      { dims: 2, columns: { h: "u64" } },
      { dims: 2, columns, chunkColumns: { h: "u64" } },
    ] as const) await assert.rejects(pool.rowMapper("t", description), /does not match DESCRIBE t/);
  } finally { await pool.close(); await server.close(); }
});

test("typed block reads and local mapping check the projection, runtime values and schema version", async () => {
  let version = 1;
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "DESCRIBE t") return describeReply("u64").replace("$7\r\nversion\r\n:1", `$7\r\nversion\r\n:${version}`);
    if (line === "GET BLOCK -1 2 FROM t COLUMNS h, id WITH VERSION WITH SCHEMA") return `*3\r\n:8\r\n:${version}\r\n*2\r\n:9007199254740993\r\n:7\r\n`;
    if (line === "GET BLOCK 0 0 FROM t COLUMNS id, h WITH VERSION WITH SCHEMA") return `*3\r\n_\r\n:${version}\r\n_\r\n`;
    if (line === "GET BLOCK 1 1 FROM t COLUMNS h WITH VERSION WITH SCHEMA") return `*3\r\n:8\r\n:${version}\r\n*1\r\n_\r\n`;
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const mapper = await client.rowMapper("t", { dims: 2, columns });
    const row = await mapper.getBlock([-1, 2], ["h", "id"]);
    assert.deepEqual(row, { h: 9007199254740993n, id: 7 });
    assert.deepEqual(Object.keys(row!), ["h", "id"]);
    assert.equal(await mapper.getBlock([0, 0]), null);
    assert.deepEqual(mapper.mapBlock({ id: 3 }, ["id"]), { id: 3 });
    assert.deepEqual(mapper.mapBlock({ id: 3, h: 5n }, []), { id: 3, h: 5n });
    assert.equal(mapper.mapBlock(null), null);
    assert.equal(mapper.decodeChunk(null), null);
    assert.throws(() => mapper.mapBlock({ id: 3, h: 5 }), /row value does not match h/);
    assert.throws(() => mapper.mapBlock({ id: 1024 }, ["id"]), /holds 0\.\.1023/);
    assert.throws(() => mapper.mapBlock({ id: 3 }, ["h"]), /missing column h/);
    assert.throws(() => mapper.mapBlock({ id: 3 }, ["id", "id"]), /no duplicates/);
    await assert.rejects(mapper.getBlock([1, 1], ["h"]), /cannot be NULL/);
    version = 2;
    await assert.rejects(mapper.getBlock([-1, 2], ["h", "id"]), { message: /bind a new row mapper/, name: ChunkProtocolError.name });
  } finally { await client.close(); await server.close(); }
});
