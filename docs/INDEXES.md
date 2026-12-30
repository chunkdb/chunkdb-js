# Find blocks by value

Use a secondary index to find present blocks by a fixed-width, text or bytes block column. Creating or dropping an index requires ADMIN on the table. Before the first index, a server administrator with ADMIN on `*` must enable `secondary_indexes`.

Fixed-width index keys can be at most 256 bytes, so `bits(2048)` fits. Use `prefix` only for text or bytes. These column types require an integer prefix from 1 through 256 bytes. For example, `createIndex(table, name, column, { prefix: 16 })` indexes up to the first 16 bytes of each value. The server uses bytewise ordering and checks the full value when it rechecks a prefix-index candidate.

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

## Table-wide lookups

`getBlocksByValue` requires the `block_value_lookup` feature advertised by HELLO. Put the preferred indexed term first in a top-level AND. A bare column compared with a literal or parameter, such as `id = $1`, can select an index. The server checks the whole condition on its candidates. Transactions can use an index and see their snapshot and staged writes. Read-only servers can use an index when its persisted coverage matches the visible chunk state. [Eligible predicates](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/blocks/block-value-lookups.md)

Set `allowScan: true` on the first page if the server cannot use an index or if a transactional seek exceeds the candidate budget. The option sends `ALLOW SCAN` and still lets the server select an eligible index. A scan cursor requires `allowScan: true` on every page. An indexed cursor requires a usable plan on the same index slot and column with the same prefix length. If that plan is unavailable, restart from the first page with `allowScan: true` to permit a scan. Within a transaction, the same option lets a page that reaches the candidate budget continue as a scan in coordinate order.

Each row has exact bigint coordinates, including `z` on a 3D table, and a `values` object. The limit is 1 through 1024 rows. Pass the opaque `after` cursor back with the same filter and arguments while `more` is true, even after an empty page. Continue transactional pages within the same transaction. Outside a transaction each page can see later commits.

Scan and index cursors both bind to the table identity and block schema version. A block schema change, including adding a column unrelated to the filter, or a table replacement makes the server reject the old cursor with `INVALID_ARGUMENT`. Restart at the first page by omitting `after`. Call `describe(table)` to refresh the schema if you want the default projection to include columns added by another client.

## Rectangular lookups

Use `getBlocksInRange([[x0, y0], [x1, y1]], where, options)` for an inclusive rectangle. Include a third axis in both corners for a 3D table. It returns decoded chunk forms containing the matching blocks. Its limit counts chunk cells and `after` contains chunk coordinates. `getBlocksInRangeUnpaged(range, where?, options?)` reads the rectangle in one response under the server's unpaged bounds. Both methods accept `scale` and `reduction`. Supply `limit` and `after` only to the paged method.

Filtered rectangles covering at most 16 chunk cells use coordinate scans. Larger filtered rectangles also scan by default. When `client.serverInfo()?.options?.block_value_lookup === true`, a larger filtered rectangle requires `allowScan: true` if no index qualifies, the selected index is unavailable, or the index plan exceeds its page bounds. Request the option with `helloOptions: { block_value_lookup: true }` or `helloOptionParameters: { block_value_lookup: Buffer.from([1]) }`. The 16-cell threshold applies to the entire rectangle even if `limit` is smaller. With either connection setting, passing `allowScan: true` for a larger rectangle allows the server to try an index and fall back to a scan. To read an unfiltered rectangle, pass `undefined` for `where` and omit `allowScan`.

## Check how a read runs

`client.explain` has a method for each read by value, range or area, for scans and for aggregates. It takes the arguments of the read and resolves a `ChunkReadPlan` without reading a chunk. Pools and transactions have it too. It requires the `explain` feature advertised by HELLO.

```ts docs-check
const plan = await client.explain.getBlocksByValue(where, { table: "world_js" });
if (plan.refused) console.log(plan.reason, plan.detail);
else console.log(plan.access, plan.index?.name);
```

```output
index by_id
```

- `access` is `index` or `scan`. `reason` and `detail` say why a read scans.
- `index` holds the index name, column, prefix and key ranges. Integer bounds are bigints. Bounds of text, bytes and bits columns are `Buffer` values, because a prefix index can cut a text bound inside a character.
- `residual` is the part of the condition that the ranges do not decide.
- `allowScan` is `needed`, `not_needed` or `on_index_limit`. The last value means that the read needs `allowScan: true` only if the index has too many candidates.
- `refused` is true if the read as written fails with `INVALID_ARGUMENT` and this `reason`.

The plan describes the moment of the call. An index can appear, disappear or lag behind before the read runs. The `Raw` and `WithSchema` reads have the plan of the plain read. See [Explain a read](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/blocks/explain.md) for every field and reason.

## Inspect or drop indexes

`describe(table).indexes` reports each index's `name`, `column`, `prefix` and `state`. `prefix` is the configured byte count as a bigint, or null for an index without a prefix. During an online build the state is `"building"` and the definition includes `chunksDone` and `chunksTotal`. A published index has state `"ready"`. Catalog table events expose index definitions through `event.events[i].indexes` when the table has indexes. Use `dropIndex(table, name, { ifExists: true })` to remove a definition. With MONITOR, call `showConnections()` on a separate client to read `progress.chunksDone` and `progress.chunksTotal` while an index builds.

See [server secondary indexes](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/tables/secondary-indexes.md) and [block lookup rules and errors](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/blocks/block-value-lookups.md).
