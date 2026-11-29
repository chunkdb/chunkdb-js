# Watch block changes

A change feed reports committed block updates as an asynchronous stream.
A revision orders commits; an epoch identifies a table across dropping and recreating it.
Save both as a position when you need to resume.

Run this inside the [first write and read](../README.md#first-write-and-read) example's `try` block, after creating `world_js`:

```ts docs-check
const watch = await client.watchResumable("world_js");
try {
  await client.setBlock(0, 0, { id: 7, light: 9 });
  for await (const event of watch) {
    if (event.kind === "resync") throw new Error("rebuild state before continuing");
    if (event.kind !== "change") continue;
    console.log(event.blocks[0].after);
    break;
  }
} finally {
  await watch.close();
}
```

```output
{ id: 7, light: 9 }
```

Pass `areas` (or `areas3D`) with up to 64 inclusive chunk boxes to keep changes inside any of them; a watch without a slot accepts several areas.

## Guarantees

- `watch` opens a dedicated connection with the same login and TLS settings.
- Registration finishes before `watch` resolves, so a later update is observable.
- Ordinary client calls keep working while you watch.
- Revisions can have gaps; timestamps do not order commits.
- `watch` leaves reconnects and acknowledgments to the caller. `watchResumable` reconnects as you consume it.

Change events contain `position: { epoch, revision: bigint }`, `commitTimeMs: bigint`, `user`, `schemaVersion` and typed before/after `blocks`.
`user` is null for anonymous writes.
Coordinates are `bigint`, or `{ chunk: bigint, offset: number }` beyond absolute int64 coordinates.

Schema events contain `version`, `dims`, projected `columns` and `chunkColumns`.
Change events also include nullable bytes `tag`, nullable uint64 `txn`, and typed `chunkChanges`.
Progress events report the completed frontier, including quiet or filtered streams.
CHUNKS events carry versioned raw forms, with null forms for deletion.
On servers advertising `messages`, change and CHUNKS events from a commit with `PUBLISH` include `messages`. Each message has a string `channel` and a binary `payload` as a `Buffer`. A message-only commit can have empty data arrays.
The decoder recognizes the catalog events of WATCH CATALOG, which a table watch does not receive; the client has no method that sends WATCH CATALOG.
Resync events identify the position from which you must rebuild state, with nullable `parentEpoch` and `forkRevision` lineage.
Unknown push kinds are fully decoded and ignored without consuming an ordinary reply or advancing ACK eligibility.
Use `area` for inclusive chunk coordinates, `columns` for projection, `noBefore` to omit before rows, or `chunks` for raw forms.
For three-axis tables, use `area3D: { cx0, cy0, cz0, cx1, cy1, cz1 }` instead of `area`.
Rows follow the requested block-column order, including the first change before a schema event; chunk metadata remains complete.
Coordinates can include a third axis when `dims` is 3; entry extensions are ignored after the known prefix.
Close watches separately from their originating client or pool.

## Resume

`start` reports the first attachment. Each connection checks event epochs against its own start and accepts an ordinary `resync` into the table's current epoch.

Use `client.watchResumable(table, { after: savedPosition })` or `pool.watchResumable(...)` to reconnect a plain watch from the most recent delivered change, chunks, progress or resync position. Start without `after` to watch from the current frontier. When you restart your application, pass the position you saved with its output.

The first attach returns connection and server errors directly. After an established stream loses its connection, each `next()` that needs to reconnect tries up to `maxReconnectAttempts` times (default 8). The delay starts at `initialReconnectDelayMs` (default 50) and doubles up to `maxReconnectDelayMs` (default 2000). A busy server or slot during reattach uses the same budget. A delivered event gives the next read a fresh budget. Closing the iterator cancels pending reconnects.

Pass `{ slot: "consumer" }` to resume the slot from the server's saved position. Call `watch.ack(event.position)` after persisting the applied position with your output. [Durable slots](SLOTS.md#acknowledgments)

A plain watch can exhaust its retained history between connections. The iterator delivers `resync` events so you can rebuild the watched state and apply later changes above the versions you read. [Server resume guide](https://github.com/chunkdb/chunkdb/blob/main/docs/FEED_RESUME.md)

## Replace watched areas

Both watch iterators accept `replaceAreas({ area })`, `replaceAreas({ area3D })`, `replaceAreas({ areas })` or `replaceAreas({ areas3D })` on an ordinary watch when the server advertises `watch_area_replace`. Keep consuming while the replacement is pending so earlier pushes can drain. The promise returns the cut `{ epoch, revision }` between the old and new filters. Earlier pushes may still be in the iterator's queue. Read newly watched areas after the reply and apply pushes above the chunk versions you read. [WATCH AREA reference](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/FEED.md)

If the connection drops before confirming a replacement, `watchResumable` reattaches with the previous confirmed areas. After confirmation it drains the queued old-filter pushes through the cut before reattaching with the new areas. If a connection loss prevents decoding an earlier push, the iterator returns `resync` at the cut so the application can rebuild state.

## Fill an area and watch a change

Use the same installation and `CHUNKDB_URI` as in [First write and read](../README.md#first-write-and-read). Save [the world example](../examples/world.ts) as `world.mts` and run `npx tsx world.mts`. It fills a 4 × 4 patch of blocks, reads the containing chunk with `getArea()` and uses `watch()` to observe one update.

```output
area chunks 1 block 3 3 { id: 1, light: 6 }
change { id: 2, light: 9 }
```

On a second run, the server skips the recorded migration and the program prints the same output.
