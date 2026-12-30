import test from "node:test";
import assert from "node:assert/strict";
import { ChunkInvalidArgumentError, connectUri } from "../src/index";
import { startServer } from "./server-harness";

for (const tls of [false, true]) for (const dims of [2, 3] as const) test(`configured area pages ${dims}D over ${tls ? "TLS" : "plain"}`, async () => {
  const server = await startServer({ tls, maxAreaChunks: 2, maxAreaResponseBytes: 256, txnMaxWrittenChunks: 1, txnMaxReadChunks: 2 });
  const client = await connectUri(`${server.uri}space`, { tlsInsecure: tls });
  try {
    assert.equal(client.serverInfo()?.maxAreaChunks, 2);
    assert.equal(client.serverInfo()?.maxResponseBytes, 256);
    assert.equal(client.serverInfo()?.limits?.txn_max_written_chunks, 1);
    assert.equal(client.serverInfo()?.limits?.txn_max_read_chunks, 2);
    await client.createTable("space", { columns: [{ name: "n", type: "u8" }], chunkColumns: [{ name: "tag", type: "u8", default: 7 }], chunk: { width: 1, height: 1, ...(dims === 3 ? { depth: 1 } : {}) } });
    if (dims === 2) {
      await client.setBlock(5, 0, { n: 9 });
      const area = { cx0: 0, cy0: 0, cx1: 5, cy1: 0 };
      const first = await client.getAreaPage(area, { limit: 2 });
      assert.deepEqual(first.chunks, []); assert.equal(first.more, true); assert.deepEqual(first.after, { cx: 1n, cy: 0n });
      const last = await client.getAreaPage(area, { limit: 2, after: { cx: 3n, cy: 0n }, columns: ["n"] });
      assert.equal(last.chunks[0].cx, 5n); assert.equal(last.chunks[0].chunk.columns.n[0], 9); assert.equal(last.chunks[0].chunk.metadata?.tag, 7);
      assert.equal(last.more, false); assert.equal(last.after, null);
      assert.equal((await client.execute('GET AREA 0 0TO 5 0FROM space COLUMNS n LIMIT 1AFTER 4 0WITH SCHEMA')).type, "array");
      assert.equal((await client.execute('GET AREA-1-2 TO 0 0 FROM space LIMIT 1')).type, "map");
      assert.equal((await client.getAreaRawPage(area, { after: { cx: 5, cy: 0 } })).after, null);
      const past = client.getAreaPage(area, { after: { cx: 6, cy: 0 } });
      if (client.serverInfo()?.features?.includes("area_within")) assert.deepEqual([(await past).chunks, (await past).more], [[], false]);
      else await assert.rejects(past, ChunkInvalidArgumentError);
      await client.transaction(async (tx) => { assert.equal((await tx.getAreaPage(area, { limit: 2 })).more, true); });
      await client.setBlock(0, 0, { n: 1 }); await client.setBlock(1, 0, { n: 2 });
      const short = await client.getAreaPage(area, { limit: 2 });
      assert.equal(short.chunks.length, 1); assert.deepEqual(short.after, { cx: 0n, cy: 0n }); assert.equal(short.more, true);
      const next = await client.getAreaPage(area, { limit: 2, after: short.after! });
      assert.equal(next.chunks[0].cx, 1n); assert.deepEqual(next.after, { cx: 2n, cy: 0n });
      await assert.rejects(client.getArea(area), /area|chunk/i);
      await assert.rejects(client.getAreaPage(area, { limit: 3 }), /maxAreaChunks/);
    } else {
      await client.setBlock3D(5, 0, 0, { n: 9 });
      const area = { cx0: 0, cy0: 0, cz0: 0, cx1: 5, cy1: 0, cz1: 0 };
      const first = await client.getAreaPage3D(area, { limit: 2 });
      assert.deepEqual(first.chunks, []); assert.equal(first.more, true); assert.deepEqual(first.after, { cx: 1n, cy: 0n, cz: 0n });
      const last = await client.getAreaPage3D(area, { limit: 2, after: { cx: 3n, cy: 0n, cz: 0n }, columns: ["n"] });
      assert.equal(last.chunks[0].cx, 5n); assert.equal(last.chunks[0].cz, 0n); assert.equal(last.chunks[0].chunk.metadata?.tag, 7);
      assert.equal(last.more, false); assert.equal(last.after, null); assert.equal((await client.getAreaRawPage3D(area, { after: { cx: 5, cy: 0, cz: 0 } })).after, null);
      assert.equal((await client.execute('GET AREA 0 0 0TO 5 0 0FROM space COLUMNS n LIMIT 1AFTER 4 0 0WITH SCHEMA')).type, "array");
      assert.equal((await client.execute('GET AREA-1-2-3 TO 0 0 0 FROM space LIMIT 1')).type, "map");
      await client.transaction(async (tx) => { assert.equal((await tx.getAreaPage3D(area, { limit: 2 })).more, true); });
      await client.setBlock3D(0, 0, 0, { n: 1 }); await client.setBlock3D(1, 0, 0, { n: 2 });
      const short = await client.getAreaPage3D(area, { limit: 2 });
      assert.equal(short.chunks.length, 1); assert.deepEqual(short.after, { cx: 0n, cy: 0n, cz: 0n }); assert.equal(short.more, true);
      assert.deepEqual((await client.getAreaPage3D(area, { limit: 2, after: short.after! })).after, { cx: 2n, cy: 0n, cz: 0n });
      await assert.rejects(client.getArea3D(area), /area|chunk/i);
    }
  } finally { await client.close(); await server.stop(); }
});

test("within divides a round area into two parts", async (t) => {
  const server = await startServer();
  const client = await connectUri(`${server.uri}field`);
  try {
    if (!client.serverInfo()?.features?.includes("area_within")) return t.skip("the server does not advertise area_within");
    await client.createTable("field", { columns: [{ name: "n", type: "u8" }], chunk: { width: 2, height: 2 } });
    await client.setArea({ blocks: [[-4, -4], [3, 3]] }, { n: 1 }, { where: { text: "NOT EXISTS" } });
    const ball = { cx: 0, cy: 0, radius: 1 };
    const left = { ...ball, within: { cx0: -9, cy0: -9, cx1: -1, cy1: 9 } }, right = { ...ball, within: { cx0: 0, cy0: -9, cx1: 9, cy1: 9 } };
    const outside = { ...ball, within: { cx0: 1, cy0: 1, cx1: 9, cy1: 9 } };
    for (const [area, blocks] of [[ball, 20n], [left, 4n], [right, 16n], [outside, 0n]] as const) {
      assert.deepEqual(await client.aggregate(area, [{ fn: "count" }]), { "count(*)": blocks });
    }
    assert.deepEqual((await client.getArea(left)).map(({ cx, cy }) => [cx, cy]), [[-1, 0]]);
    // One cursor continues both parts.
    const page = await client.getAreaPage(right, { limit: 2, after: { cx: -1, cy: 0 } });
    assert.deepEqual([page.chunks.length, page.after], [2, { cx: 0n, cy: 0n }]);
    assert.deepEqual((await client.getAreaPage(left, { limit: 2, after: page.after! })).chunks, []);
    assert.equal((await client.scanChunks({ area: right })).chunks.length, 4);
    assert.deepEqual((await client.checkTable("field", left)).damaged, []);
    assert.equal((await client.setArea(left, { n: 2 })).blocks, 4n);
    // The position belongs to the corner of the whole ball.
    assert.equal((await client.copyArea(left, [98, 98])).blocks, 4n);
    assert.deepEqual(await client.getBlock(98, 100), { n: 2 });
  } finally { await client.close(); await server.stop(); }
});

test("downsampled area pages read section 7 forms", async () => {
  const server = await startServer();
  const client = await connectUri(`${server.uri}terrain`);
  try {
    await client.createTable("terrain", { columns: [{ name: "h", type: "u8" }, { name: "kind", type: "u8", nullable: true }], chunk: { width: 4, height: 4 } });
    for (const [x, y, h] of [[0, 0, 3], [1, 1, 7], [2, 0, 5], [5, 0, 1]]) await client.setBlock(x, y, { h });
    const page = await client.getAreaPage({ cx0: 0, cy0: 0, cx1: 1, cy1: 0 }, { scale: 2, reduction: "MAX", columns: ["h"] });
    assert.equal(page.chunks.length, 2);
    const first = page.chunks[0].chunk;
    assert.deepEqual([first.scale, first.reduction, first.width, first.height], [2, "MAX", 2, 2]);
    assert.deepEqual([first.present, first.columns.h], [[true, true, false, false], [7, 5, null, null]]);
    assert.deepEqual(page.chunks[1].chunk.columns.h, [1, null, null, null]);
    const minimum = await client.getAreaPage({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 }, { scale: 4, reduction: "MIN" });
    assert.deepEqual([minimum.chunks[0].chunk.width, minimum.chunks[0].chunk.columns.h], [1, [3]]);
    await assert.rejects(client.getAreaPage({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 }, { scale: 3, reduction: "MAX" }), ChunkInvalidArgumentError);
    await assert.rejects(client.getAreaPage({ cx0: 0, cy0: 0, cx1: 0, cy1: 0 }, { scale: 0, reduction: "MAX" }), /positive integer/);
    await assert.rejects(client.setChunk(0, 0, first), /downsampled/);
  } finally { await client.close(); await server.stop(); }
});

test("row mappers read full and projected 2D and 3D forms, including scaled samples and chunk columns", async () => {
  const server = await startServer();
  const client = await connectUri(server.uri);
  const wide = 9007199254740993n;
  try {
    for (const dims of [2, 3] as const) {
      const table = `terrain_${dims}d`;
      await client.createTable(table, {
        columns: [{ name: "h", type: "u64" }, { name: "kind", type: "u8", nullable: true }],
        chunkColumns: [{ name: "zone", type: "text(16)", default: "north" }],
        chunk: { width: 4, height: 4, ...(dims === 3 ? { depth: 4 } : {}) },
      });
      const mapper = await client.rowMapper(table, {
        dims, columns: { h: "u64", kind: { type: "u8", nullable: true } }, chunkColumns: { zone: "text(16)" },
      });
      const scale = { scale: 2, reduction: "MAX", columns: ["h"] } as const;
      const box = { cx0: 0, cy0: 0, cx1: 0, cy1: 0 };
      const values = { h: wide, kind: null };
      let full: Buffer | null, partial: Buffer | null, scaled: Buffer;
      if (dims === 2) {
        await client.setBlock(1, 1, values, { table });
        assert.deepEqual(await mapper.getBlock([1, 1]), values);
        full = await client.getChunkRaw(0, 0, { table });
        partial = await client.getChunkRaw(0, 0, { table, columns: ["kind"] });
        scaled = (await client.getAreaRawPage(box, { table, ...scale })).chunks[0].chunk;
      } else {
        await client.setBlock3D(1, 1, 1n, values, { table });
        assert.deepEqual(await mapper.getBlock([1, 1, 1n]), values);
        full = await client.getChunkRaw3D(0, 0, 0, { table });
        partial = await client.getChunkRaw3D(0, 0, 0, { table, columns: ["kind"] });
        scaled = (await client.getAreaRawPage3D({ ...box, cz0: 0, cz1: 0 }, { table, ...scale })).chunks[0].chunk;
      }
      const sourceIndex = dims === 2 ? 5 : 21;
      const complete = mapper.decodeChunk(full)!;
      assert.deepEqual(complete.row(sourceIndex), values);
      assert.equal(complete.row(0), null);
      assert.throws(() => complete.row(-1), RangeError);
      assert.throws(() => complete.row(4 ** dims), RangeError);
      const projected = mapper.decodeChunk(partial, { columns: ["kind"] })!;
      assert.deepEqual(projected.row(sourceIndex), { kind: null });
      assert.equal(projected.projected, true);
      assert.equal(projected.metadata.zone, "north");
      const samples = mapper.decodeChunk(scaled, scale)!;
      assert.deepEqual([samples.width, samples.height, samples.depth, samples.scale, samples.reduction], [2, 2, dims === 2 ? 1 : 2, 2, "MAX"]);
      assert.deepEqual(samples.row(0), { h: wide });
      assert.equal(samples.row(1), null);
      assert.equal(samples.metadata.zone, "north");
      assert.throws(() => mapper.decodeChunk(scaled, { ...scale, reduction: "MIN" }), /scale section differs/);
    }
  } finally { await client.close(); await server.stop(); }
});
