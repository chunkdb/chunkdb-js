# Values, chunks and areas

A block is one grid cell with named, typed columns.
A chunk groups a fixed box of blocks; an area selects chunks by box or radius.
Run these snippets inside the [first write and read](../README.md#first-write-and-read) example's `try` block, after creating `world_js`.

## Values

| Column type | JavaScript value |
|---|---|
| `uN`, `iN` | `number`; reads use `bigint` above 53 bits, writes accept either |
| `bool` | `boolean` |
| `f32`, `f64` | `number`, including `NaN` and infinity |
| `bits(N)` | `ChunkBits.from("101")`, bit 0 first |
| `text(max)` | `string`, limited in UTF-8 bytes |
| `bytes(max)` | `Uint8Array`; reads return `Buffer` |
| `NULL` | `null` |

The client sends values as parameters and rejects values outside their column's range before sending.
An absent block reads as `null`.
A new block fills omitted columns from defaults; updating a block preserves omitted columns.

```ts docs-check
await client.setBlock(10, 4, { id: 23, light: 7 });
console.log(await client.getBlock(10, 4, { columns: ["id"] }));
await client.deleteBlock(10, 4);
console.log(await client.getBlock(10, 4));
```

```output
{ id: 23 }
null
```

## Typed rows

Call `client.rowMapper(table, description)` or `pool.rowMapper(...)` to check a TypeScript description against `DESCRIBE`. List all block columns and chunk columns, using canonical CQL type names. A string type such as `"u16"` describes a non-nullable column. Use `{ type: "u16", nullable: true }` for a nullable column.

```ts docs-check
await client.setBlock(0, 0, { id: 7, light: 9 });
const rows = await client.rowMapper("world_js", { dims: 2, columns: { id: "u16", light: "u4" } });
const block = await rows.getBlock([0, 0], ["light"]);
const mappedChunk = rows.decodeChunk(await client.getChunkRaw(0, 0));
console.log(block?.light, mappedChunk?.row(0));
```

```output
9 { id: 7, light: 9 }
```

Use `[x, y, z]` with a three-axis mapper. `getBlock` checks the schema version returned with the row. `mapBlock(row, columns?)` checks an already decoded row, such as a watch event's `after`, against the named projection and value types. Absent rows return `null`.

`decodeChunk` takes the raw bytes returned by a chunk or area read. For a projected read pass the same `columns` in the same order. For a downsampled area page pass its `scale` and `reduction` as well. The result has a typed `metadata` object with every chunk column and a `row(index)` method that creates an object for a present block or sample. Indexes start at zero and x varies fastest, followed by y and z. The dimensions of a SCALE form count samples.

Bind a new mapper after a schema or table-lifetime change. Raw forms carry their schema version. Use forms and decoded rows from the table described by the mapper.

## Chunks and conditional writes

A chunk version identifies committed state and orders writes within the same table epoch.
A schema version identifies the table's column layout.
`describe` also reports the table epoch and completed revision; revisions can have gaps.
The revision can be null when a read-only OPEN has no completed frontier or when the table is fenced. Check `schema.fenced` for the reported fence reason.

`getChunk` and `getChunkRaw` return `null` for a never-written chunk.
A written chunk with no blocks and baseline metadata retains its empty form and version as a tombstone.
Nonbaseline metadata keeps a chunk populated even when it has no blocks.

A chunk state contains `version`, `schemaVersion`, `commitTimeMs`, `width`, `height`, `depth`, `present`, per-block `columns` and a `metadata` row.
`commitTimeMs` is the server time of the commit that produced the chunk, in milliseconds; the server assigns the version and time on each write.
The x axis varies fastest, followed by y and z.
`setChunk` replaces both column domains; it ignores block values at absent blocks.
Omitted chunk metadata uses its default, then nullable NULL or the type's zero value.
A REQUIRED chunk column without a default must be supplied on the first write.
Import `emptyChunk` alongside `connectUri` for this example:

```ts docs-check
const previous = await client.getChunk(0, 0);
const chunk = previous ?? emptyChunk(await client.describe());
chunk.present[0] = true;
chunk.columns.id[0] = 7;
chunk.columns.light[0] = 15;
await client.setChunk(0, 0, chunk, previous === null
  ? { ifAbsent: true }
  : { ifVersion: previous.version });
console.log(await client.getBlock(0, 0));
```

```output
{ id: 7, light: 15 }
```

Use a single-address client for this read-modify-write loop. The first write uses `ifAbsent` to guard against concurrent creation.
For an existing chunk, `ifVersion` compares the whole chunk's version for equality.
On `ChunkVersionMismatchError`, read the chunk again, merge your edits into the new state and retry with the corresponding guard.
Do not compare versions with time or assume they are consecutive.
`ifAbsent: true` writes only when the chunk is unpopulated, including a tombstone, and cannot be combined with `ifVersion`.
An occupied chunk raises `ChunkVersionMismatchError` with its current version and leaves the chunk unchanged.
Block-level writes do not accept `ifAbsent`.

`setChunkColumns(cx, cy, columns, state, options?)` replaces selected block columns while preserving chunk metadata.
`setChunkMetadata(cx, cy, values, options?)` changes only the named chunk columns and accepts explicit `null` for nullable columns.
The pool and transaction expose both methods.
GET projections always include the complete `metadata` row.
Typed chunk reads admit at most 4194304 block-column cells before allocating dense value arrays.
Select fewer columns or read the raw form when a chunk exceeds that limit.
Typed area reads apply the same aggregate limit across all returned chunks and their chunk metadata before allocating any dense chunk values.
Use a smaller page or a narrower projection when the complete area exceeds this limit.

`getChunkRaw`, `setChunkRaw` and `getAreaRaw` transfer binary forms.
Typed chunk decoding and raw writes require the checked CKCF form for both table dimensions.
A stale raw form raises `ChunkSchemaMismatchError`.
Raw mutations reject unknown sections or flags before sending.
Read decoding uses the structural hard limit, so lowering the table's variable-value quota does not make retained data unreadable.
Chunk write requests use the hard format limit and leave growth-aware quota admission to the server, which can accept non-growing replacements of older data above that quota.

## Conditions and computed values

Pass `ifVersionParameter: version` on a block write to bind the uint64 version as a frame. `ifVersion` sends the same guard as an integer literal. Either form can be combined with RETURNING, PUBLISH or TAG. A transaction handles version conflicts at COMMIT and accepts expression conditions on block writes.

Import `expr` and `ChunkConditionFailedError` alongside `connectUri`:

```ts docs-check
await client.setBlock(5, 5, { id: 1, light: 14 });
for (let i = 0; i < 2; i++) {
  try {
    await client.setBlock(5, 5, { light: expr("light + $1") }, {
      condition: "light < $2",
      args: [{ column: "light", value: 1 }, { column: "light", value: 15 }],
    });
    console.log("light raised");
  } catch (error) {
    if (!(error instanceof ChunkConditionFailedError)) throw error;
    console.log("light is already at the maximum");
  }
}
```

```output
light raised
light is already at the maximum
```

- `expr` values and `condition` are evaluated by the server against the block as it is when the write applies; see the [server expressions reference](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/expressions/expressions.md).
- `args` are the `$n` parameters: `args[0]` is `$1`, and plain values are numbered after them; each `$n` appears once.
- Each argument is encoded with the type of its `column`, the column it meets on the server; name a chunk column as `chunk.name`.
- An argument met only by a position or `NOW()`, as in `POS_X > $1`, has no column to take its type from; compare a column instead, or write the value into the condition.
- A false or NULL condition writes nothing and rejects with `ChunkConditionFailedError`, whose `current` is the chunk version.
- A computed value outside its column rejects with `ChunkOutOfRangeError`; `condition` excludes `ifVersion`.
- `deleteBlock`, the 3D block writes and transaction block writes take `condition` and `args` too.
- `setBlockReturning` and `deleteBlockReturning` add RETURNING and resolve `{ applied, version, rows }`. A refused condition or version resolves with `applied: false`. `returning: { old: true }` returns the block before the write and is required by `deleteBlockReturning` and its 3D variant. `columns` picks the returned columns.

If a schema change makes the returned rows undecodable, `ChunkReturningDecodeError` preserves `applied`, `version` and `rawRows` from the reply. Check the confirmed outcome before deciding what to do. Repeating an applied increment would apply it twice. Inside a transaction, `applied` describes the staged change and the transaction still needs to commit.

## Three dimensions

Use the explicit `getBlock3D`, `getBlock3DWithMetadata`, `setBlock3D`, `deleteBlock3D`, `getChunk3D`, `setChunk3D`, `getChunkRaw3D` and `setChunkRaw3D` methods for three-axis tables.
The pool and transaction expose the same methods, including `setChunkColumns3D` and `setChunkMetadata3D`.
Input axes accept a safe integer `number` or an exact int64 `bigint`; returned three-axis chunk coordinates are always `bigint`.
Explicit z=0 remains a three-axis request.
`getArea3D`, `getAreaRaw3D` and their `WithSchema` variants accept `{ cx0, cy0, cz0, cx1, cy1, cz1 }` or `{ cx, cy, cz, radius }`.
The radius selects a three-dimensional ball. It also takes [`within`](#divide-a-round-area).

## Areas and scans

Area methods accept `where: { text, args? }` with block and chunk column references. The returned forms keep only matching blocks and still include chunk metadata. Pass `scale` and `reduction` to sample the filtered values. The paged methods advance their chunk cursor even across cells with no matches.

Pass `blocks: [[x0, y0], [x1, y1]]` to `scanChunksWithOptions` to clip the scan to an inclusive block box. Use `scanChunks2D` for exact bigint coordinates in the returned chunks and cursor, or use three-axis endpoints with `scanChunks3D`. Choose either `blocks` or `area`. With `blocks` or `where`, follow the returned `after` while `more` is true, even on an empty page. Add `withData: true` to combine either filter with `since`.

Typed area, rectangular block and scan reads enforce a budget of 4,194,304 decoded values per response. Each form costs at least one value per cell, plus its chunk columns. Scaled forms count their output sample cells. Scan tombstones carry no form and use none of this budget. Use a smaller page or projection when a reply exceeds the budget.

Area boxes use inclusive chunk coordinates and return populated chunks only.
`serverInfo()` reports the server's area and response limits.
`getAreaPage` and `getAreaRawPage` accept the same box or radius selector, exact int64 axes, and `{ limit?, after?, columns?, table? }`.
Use `getAreaPage3D` or `getAreaRawPage3D` for three-axis selectors and cursors.
`scale` and `reduction` (`"MAX"`, `"MIN"`, `"MODE"`, `"FIRST"` or `"ANY"`) read each chunk downsampled, as `GET AREA ... SCALE k USING`: every `scale` blocks on each axis become one sample whose values the reduction picks from the group's present blocks.
A downsampled chunk has `scale` and `reduction` set and `width`, `height` and `depth` counted in samples; `scale` must divide every chunk side, the server must offer `area_scale`, and `setChunk` refuses such a chunk.
See the server's [downsampled areas](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/chunks/downsampled-areas.md) for the column types each reduction takes.
These methods require the advertised `area_paging` feature and return `{ schemaVersion, chunks, more, after }` with bigint cursor axes.
Pass a returned cursor back with the same selector and projection; each call retains only that page.
On a server with the `area_within` feature, `after` can lie outside the area. The page starts at the first chunk of the area after it. An older server refuses such a cursor.
The cursor advances over requested empty cells too, so an unfinished page can have no populated chunks.
A completed page always has a null cursor, including when its final page contains populated chunks.
The server can shorten a page at its response byte limit.
The original `commandTimeoutMs` deadline also covers typed area validation and decoding; expiry closes that response's connection and ends an active transaction.
All GET AREA replies, including unpaged and raw reads, enforce the negotiated response-byte limit while parsing, before allocating declared bulk bodies.
Malformed or oversized replies close the connection; later independent calls may reconnect.
Successful area replies also admit at most 1048576 aggregate reply slots before constructing their arrays and maps.
Server errors and unsolicited pushes keep their separate framing rules.
Pages and schema metadata do not provide a snapshot across separate calls.

```ts docs-check
const area = await client.getArea({ cx0: 0, cy0: 0, cx1: 1, cy1: 1 });
console.log(area.map(({ cx, cy }) => [cx, cy]));
console.log((await client.getArea({ cx: 0, cy: 0, radius: 1 })).length);
for await (const { cx, cy } of client.scanAllChunks()) console.log(cx, cy);
```

```output
[ [ 0, 0 ] ]
1
0 0
```

`scanChunks({ area, after, limit, epoch })` returns 2D coordinates in `chunks`, plus `more`. The optional `area` takes a box or a radius with an optional `within`, in chunk coordinates. Keep passing the same area on subsequent pages. The `after` coordinate may be outside it.
Pass the last returned coordinate as `after` on each later call. `scanAllChunks` does this automatically and stops with an error if the table is replaced between pages. To check this in manual paging, use `scanChunksWithOptions` and pass the first page's `epoch`. Use `scanChunks3D` or `scanAllChunks3D` for three-axis tables.
`scanChunksWithOptions({ area, after, limit, since, withData, columns, epoch, where })` includes retained versions and optional decoded forms.
`where: { text, args }` keeps only matching blocks; a page can hold fewer chunks than `limit`, or none, so continue from the page's `after` while `more` is true.
With `since`, `where` needs `withData`, and a changed chunk without a matching block is reported as deleted.
`scanChunks3D` provides the same options with three-axis coordinates; `scanAllChunks3D` iterates populated coordinates.
These pages include `epoch`, nullable `position` and `retainedDeletionFloor`.
`since` selects revisions strictly greater than its value and includes retained tombstones; their decoded `chunk` is null and `deleted` is true.
Without data, `deleted` is omitted because the row carries only coordinates and a version.
Pass the saved `epoch` to refuse a drop-and-recreate lifetime change.
A revision below the retained deletion floor fails with `RESYNC_REQUIRED`, `reason=history_lost` and `error.floor`; rebuild the snapshot before resuming.
The client caches schemas and refreshes them after its own schema changes.
A stale-schema typed operation refreshes and retries once.

`describe(table?)` refreshes the schema; `clearSchemaCache(table?)` removes cached layouts.
See [tables](TABLES.md) and the [server chunks reference](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/chunks/chunk-statements.md).

## Read metadata

`getBlockWithMetadata` reads the row, chunk version and schema version under one read boundary.
Absent blocks in written chunks keep that chunk's version.

Never-written chunks and transaction-private modified chunks have a null version.
`getAreaWithSchema` and `getAreaRawWithSchema` include schema metadata without promising an atomic snapshot across chunks.

```ts docs-check
await client.setBlock(10, 4, { id: 23, light: 7 });
const read = await client.getBlockWithMetadata(10, 4);
console.log(read.row);
console.log(typeof read.version, typeof read.schemaVersion);
```

```output
{ id: 23, light: 7 }
bigint bigint
```

An unknown DESCRIBE type keeps its original name and returns raw bytes for that row column.
Known neighboring columns keep their usual typed values.
Checked chunk forms preserve unknown column payloads as raw bytes during typed reads.
`getChunkRaw` and `getAreaRaw` retain that undecoded form without knowing the unknown column's width.

Mutations require known column types and reject unknown descriptors before sending SET.

## Read several blocks

Pass up to 1024 two- or three-axis points of the same dimensionality to `getBlocksAt`. Each entry has a `row`, which is null for a missing block. Input order and duplicates are preserved. Set `withVersion: true` for each entry's nullable chunk version and `withSchema: true` for the schema version of the whole list.

```ts docs-check
await client.setBlock(0, 0, { id: 7 });
const { entries, schemaVersion } = await client.getBlocksAt([[0, 0], [16, 0], [0, 0]], {
  table: "world_js",
  columns: ["id"],
  withVersion: true,
  withSchema: true,
});
console.log(entries.map(({ row }) => row?.id ?? null));
console.log(typeof entries[0].version, typeof schemaVersion);
```

```output
[ 7, null, 7 ]
bigint bigint
```

Use `getBlockAt(point, options)` to request the same metadata independently for one point. Point coordinates accept safe numbers or int64 bigint. Both methods are available inside transactions. Point lists outside a transaction read each point independently. [Server point-list reference](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/blocks/point-list-reads.md)

## Edit several blocks in one chunk

`setChunkBlocks([cx, cy], edits, options?)` applies up to 1024 edits in one write. Each edit uses global block coordinates within that chunk and must name a different block. For a 3D table, supply three coordinates for the chunk and each edit. Write options such as `ifVersion`, `ifAbsent`, `publish` and `tag` apply to the whole batch. The helper returns the written chunk's version, or stages the edits when used on a transaction handle.

```ts docs-check
await client.setBlock(1, 0, { id: 8, light: 10 });
await client.setChunkBlocks([0, 0], [
  { kind: "set", point: [0, 0], values: { id: 23, light: 15 } },
  { kind: "delete", point: [1, 0] },
]);
console.log(await client.getBlock(0, 0));
console.log(await client.getBlock(1, 0));
```

```output
{ id: 23, light: 15 }
null
```

See [server block edits](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/chunks/block-edits.md).

## Divide a round area

Add `within` to a radius to keep only the chunks inside a box, corners included. The server must advertise `area_within`. Otherwise the client sends no statement with the box.

```js
const ball = { cx: 0, cy: 0, radius: 8 };
const parts = [
  { ...ball, within: { cx0: -8, cy0: -8, cx1: -1, cy1: 8 } },
  { ...ball, within: { cx0: 0, cy0: -8, cx1: 8, cy1: 8 } },
];
const pages = await Promise.all(parts.map((area) => client.getAreaPage(area, { limit: 64, after: { cx: -3, cy: 0 } })));
```

- Every method that takes a radius takes `within`: area reads and pages, scans, aggregates, area writes, copies, `checkTable` and `explain`. Use `{ cx0, cy0, cz0, cx1, cy1, cz1 }` on a 3D table.
- Limits and transaction reads count only the chunks inside the box. If it leaves no chunk, the call selects nothing.
- The position of `copyArea` and `moveArea` belongs to the corner of the whole ball, so all parts take the same position.
- To read the parts together, ask for a page of each part with the same `after`. Of the parts with `more` take the lowest `after`, keep the chunks up to it, and use it as the next cursor for every part.

## Write an area

`setArea(selector, values, options?)` and `deleteArea(selector, options?)` change every selected block of one table in one commit. The server must advertise `area_writes`.
A selector is a chunk box `{ cx0, cy0, cx1, cy1 }`, a radius `{ cx, cy, radius, within? }`, or a block box `{ blocks: [[x0, y0], [x1, y1]] }` with both corners included. Add the third axis on a 3D table.

```js
const result = await client.setArea({ cx: 0, cy: 0, radius: 2 }, { light: expr("light + $2") }, {
  where: { text: "id = $1" },
  args: [{ column: "id", value: 7 }, { column: "light", value: 1 }],
  returning: { columns: ["light"] },
});
console.log(result.chunks, result.blocks, result.versions, result.rows);
```

- Without `where`, `setArea` updates the blocks that are present. With `where`, it also creates a block at an absent position where the condition is true. Start the condition with `EXISTS AND` to update only.
- `deleteArea` visits only present blocks. With `returning` it needs `old: true`.
- `args` holds the `$n` parameters of the condition and of `expr` values. A condition alone can carry its own `args`.
- `chunks` and `blocks` count what changed. `versions` lists each changed chunk, all at one version, and is null inside a transaction.
- A failed check, an oversized reply or an expression error changes nothing.

`setChunks(chunks, options?)` replaces whole chunks in one commit. Each entry has `chunk` coordinates, either a `state` or a full `form`, and optionally `ifVersion` or `ifAbsent`.

```js
await client.setChunks([
  { chunk: [0, 0], state: first, ifVersion: first.version },
  { chunk: [1, 0], state: second, ifAbsent: true },
]);
```

If one condition fails, nothing is written and `ChunkVersionMismatchError` gives the `chunk` and its `currentVersion`.
These methods accept `table` and `tag`. They take no request ID: to repeat them safely, run them in a [transaction with an ID](TRANSACTIONS.md#repeat-after-a-lost-reply).
[Server limits](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/chunks/area-writes.md#results-and-limits)

## Copy or move an area

`copyArea(selector, at, options?)` places the selected blocks at another position, in the same table or in another one. `moveArea(selector, at, options?)` does the same inside one table and removes the blocks from their old place. Each call is one commit. The server must advertise `area_copy`.

```js
const copied = await client.copyArea({ blocks: [[0, 0], [9, 4]] }, [-5, 30], {
  from: "plans",
  into: "world",
  where: { text: "id > $1", args: [{ column: "id", value: 0 }] },
});
console.log(copied.chunks, copied.blocks, copied.versions);
await client.moveArea({ blocks: [[-5, 30], [4, 34]] }, [-3, 31], { table: "world" });
```

- The selectors are those of `setArea`. `at` is the block that receives the lowest corner of the selection.
- `from` and `into` default to the client's table, and so does `table` of `moveArea`.
- An absent block of the selection leaves its target position alone. `clearAbsent: true` deletes the block there.
- `where` reads the source table, and its `args` have the types of the source columns. A block that it refuses is not copied, and `moveArea` leaves it in place.
- Columns pair by name. If the target lacks a column of the source or has it with another type, you get `ChunkInvalidArgumentError` with the `reason` `incompatible_columns`.
- The result describes the target table, and `returning` gives its changed blocks at their new positions.
- If a table is dropped or replaced meanwhile, you get `ChunkConflictError` and nothing changes. Run the call again.

Both accept `tag` and take no request ID. [Server rules and limits](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/chunks/copy-area.md)

## Tag a write

Pass `tag: Uint8Array` to a block or chunk write to attach up to 256 bytes to its commit. An explicit tag, including an empty array, overrides the connection's `helloOptions.default_tag` for a standalone write. Tagging requires the `write_tags` feature. Change and CHUNKS events report the result as a Buffer or null.

```ts docs-check
const taggedWatch = await client.watch("world_js");
try {
  await client.setBlock(0, 0, { id: 23, light: 7 }, { tag: Buffer.from("terrain-import") });
  for await (const event of taggedWatch) {
    if (event.kind === "resync") throw new Error("rebuild state before continuing");
    if (event.kind !== "change") continue;
    console.log(event.tag?.toString("utf8"));
    break;
  }
} finally {
  await taggedWatch.close();
}
```

```output
terrain-import
```

Use the [transaction tag](TRANSACTIONS.md#tag-a-transaction) to tag all writes in a transaction. See [server write tags](https://github.com/chunkdb/chunkdb/blob/main/docs/protocol/write-tags.md).
