# Find blocks by value

For a text or bytes index, `createIndex(table, name, column, { prefix: 16 })` indexes the first 16 bytes. Prefix lengths range from 1 through 256 bytes. During an online build, `describe()` reports `state: "building"` with `chunksDone` and the server's estimate `chunksTotal`.

Use `getBlocksInRange(range, undefined, options)` for an unfiltered block box. Both range methods accept `scale` and `reduction`. Use `getBlocksInRangeUnpaged(range, where?, options?)` to read the entire box in one response under the server's unpaged bounds. Supply `limit` and `after` only to the paged method.

Use a secondary index to find present blocks by a fixed-width column. Creating or dropping an index requires ADMIN on the table. A server administrator with ADMIN on `*` can enable `secondary_indexes` before creating the first index.

Run this after creating `world_js` in the [first write and read](../README.md#first-write-and-read) example.

```ts docs-check
await client.enableFeature("secondary_indexes");
await client.setBlock(0, 0, { id: 42, light: 7 });
await client.createIndex("world_js", "by_id", "id", { ifNotExists: true });

const where = { text: "id = $1", args: [{ column: "id", value: 42 }] };
let after: string | undefined;
do {
  const page = await client.getBlocksByValue(where, {
    table: "world_js", columns: ["id", "light"], limit: 100, after,
  });
  for (const { x, y, values } of page.rows) console.log(x, y, values);
  after = page.after ?? undefined;
} while (after !== undefined);
```

```output
0n 0n { id: 42, light: 7 }
```

Lookup methods require the `block_value_lookup` HELLO feature. Put the preferred indexed comparison first among the condition's top-level AND terms. The server checks the whole condition on its candidates. If it cannot use an index, the call fails unless you pass `allowScan: true`. A transaction uses scans of its snapshot and staged writes, and needs that permission.

Each row has exact bigint coordinates, including `z` on a 3D table, and a `values` object. The limit is 1 through 1024 rows. Pass the opaque `after` cursor back with the same filter, arguments and options while `more` is true, even after an empty page. If the index that served an earlier page becomes unavailable, restart at the first page. A cursor names an order in the selected index or scan. Outside a transaction each page can see later commits. Call `describe(table)` to pick up columns added by another client when you want the default projection to include them.

For an inclusive rectangular block range, use `getBlocksInRange([[x0, y0], [x1, y1]], where, options)`. Include a third axis in both corners for a 3D table. It returns decoded chunk forms with only the matching blocks. Its limit counts chunk cells and its `after` cursor contains chunk coordinates. With the default connection options, the server permits coordinate scans within its ordinary area limits. With `helloOptions: { block_value_lookup: true }`, filtered rectangles spanning more than 16 chunk cells need a usable index or `allowScan: true`.

`describe(table).indexes` reports each index's `name`, `column`, `prefix` and `state`. `prefix` is the configured byte count as a bigint, or null for an index without a prefix. During an online build the state is `"building"` and the definition includes `chunksDone` and `chunksTotal`. A published index has state `"ready"`. Catalog table events expose index definitions through `event.events[i].indexes` when the table has indexes. Use `dropIndex(table, name, { ifExists: true })` to remove a definition. With MONITOR, call `showConnections()` on a separate client to read `progress.chunksDone` and `progress.chunksTotal` while an index builds.

See [server secondary indexes](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/tables/secondary-indexes.md) and [block lookup rules and errors](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/blocks/block-value-lookups.md).
