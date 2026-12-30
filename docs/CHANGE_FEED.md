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

To keep a copy of an area, use [`subscribeArea`](AREA_SUBSCRIPTIONS.md): it loads the present chunks and follows them.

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
Change events also include nullable bytes `tag` from [tagged writes](VALUES.md#tag-a-write), nullable uint64 [`txn`](#transactions-over-several-tables), and typed `chunkChanges`.
Progress events report the completed frontier, including quiet or filtered streams.
CHUNKS events carry versioned raw forms, with null forms for deletion.
On servers advertising `messages`, change and CHUNKS events from a commit with `PUBLISH` include `messages`. Each message has a string `channel` and a binary `payload` as a `Buffer`. A message-only commit can have empty data arrays.

Pass `publish: { channel, payload }` to a block or chunk write, including writes inside a transaction. A transaction can publish one message at COMMIT. The payload is UTF-8 text or bytes, up to 16,384 bytes. The channel is 1 to 63 lowercase ASCII letters, digits, underscores or dots and starts with a letter or underscore. The server must have the `messages` table feature enabled.

```ts docs-check
const messageWatch = await client.watch("world_js");
try {
  await client.setBlock(1, 0, { light: 10 }, {
    table: "world_js",
    publish: { channel: "world.changed", payload: Buffer.from([1, 0]) },
  });
  for await (const event of messageWatch) {
    if (event.kind === "resync") throw new Error("rebuild state before continuing");
    if (event.kind !== "change") continue;
    const message = event.messages?.find(({ channel }) => channel === "world.changed");
    if (message === undefined) continue;
    console.log(message.channel, message.payload.toString("hex"));
    break;
  }
} finally {
  await messageWatch.close();
}
```

```output
world.changed 0100
```

Resync events identify the position from which you must rebuild state, with nullable `parentEpoch` and `forkRevision` lineage.
Unknown push kinds are fully decoded and ignored without consuming an ordinary reply or advancing ACK eligibility.
Use `area` for inclusive chunk coordinates, `columns` for projection, `noBefore` to omit before rows, or `chunks` for raw forms.
For three-axis tables, use `area3D: { cx0, cy0, cz0, cx1, cy1, cz1 }` instead of `area`.
Rows follow the requested block-column order, including the first change before a schema event; chunk metadata remains complete.
Projected watches check the table epoch and schema version again on a second connection to the same endpoint before delivering events. Allow room for that connection during setup. If the schema changes during setup, refresh your view and reopen the watch.
The client keeps a bounded history of layouts. When an older event needs a missing layout, the client checks DESCRIBE for its exact epoch and version. If unavailable, decoding stops with `ChunkProtocolError`. Rebuild from current state before resuming.
Coordinates can include a third axis when `dims` is 3; entry extensions are ignored after the known prefix.
Close watches separately from their originating client or pool.

## Transactions over several tables

A transaction that wrote several tables sends one event on the watch of each table. The events carry the same `txn`, the commit ID from [`transactionWithResult`](TRANSACTIONS.md#write-several-tables), and `txnTables` with the `{ table, epoch }` of every changed table. You hold the whole transaction once you have the event of each listed epoch.
`txn` is null for every other commit. A filtered watch can drop its part. Progress past that revision then shows that nothing more follows.

## Resume

With [managed group discovery](CONNECTIONS.md#managed-replication-groups), a resumable watch without a slot reconnects only to its original member while that member serves as leader. A member change raises `ChunkProtocolError` before the client transfers a cursor. Check the new source and open a new watch. A watch of a slot [follows the leader](SLOTS.md#follow-the-leader-of-a-group).

`start` reports the first attachment. Each connection checks event epochs against its own start and accepts an ordinary `resync` into the table's current epoch.

Use `client.watchResumable(table, { after: savedPosition })` or `pool.watchResumable(...)` to reconnect a plain watch from the most recent delivered change, chunks, schema, progress or resync position. Process each event before asking for the next one, as in a `for await` loop. Start without `after` to watch from the current frontier. When you restart your application, pass the position you saved with its output.

The first attach returns connection and server errors directly. After a transport loss, a slot ACK timeout or an `INTERNAL` reply from an established watch, each `next()` that needs to reconnect tries up to `maxReconnectAttempts` times (default 8, zero disables reconnects). The delay starts at `initialReconnectDelayMs` (default 50) and doubles up to `maxReconnectDelayMs` (default 2000). `BUSY`, `DISK_FULL`, `RATE_LIMITED` and `SLOT_BUSY` during reattachment use the same attempt budget. When the server sends `retry_after_ms`, the next delay is at least that long. A hint above the ceiling or an exhausted budget surfaces the last error. A delivered event gives the next read a fresh budget. `close()` and breaking out of `for await` stop the iterator. Closing cancels its pending delay or connection attempt.

Pass `{ slot: "consumer" }` to resume the slot from the server's saved position. Call `watch.ack(event.position)` after persisting the applied position with your output. [Durable slots](SLOTS.md#acknowledgments)

A plain watch can exhaust its retained history between connections. The iterator delivers `resync` events so you can rebuild the watched state and apply later changes above the versions you read. [Server resume guide](https://github.com/chunkdb/chunkdb/blob/main/docs/FEED_RESUME.md)

## Replace watched areas

Both watch iterators accept `replaceAreas({ area })`, `replaceAreas({ area3D })`, `replaceAreas({ areas })` or `replaceAreas({ areas3D })` on an ordinary watch when the server advertises `watch_area_replace`. Keep consuming while the replacement is pending so earlier pushes can drain. The promise returns the cut `{ epoch, revision }` between the old and new filters. Earlier pushes may still be in the iterator's queue. Read newly watched areas after the reply and apply pushes above the chunk versions you read. [WATCH AREA reference](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/feed/watch-and-slot-statements.md)

If the connection drops before confirming a replacement, `watchResumable` reattaches with the previous confirmed areas. After confirmation it drains the queued old-filter pushes and reattaches with the new areas. The cut reply can arrive before a server `resync`. If the connection drops before delivered pushes establish progress through the cut, the iterator emits `resync` at the cut so the application can rebuild state.

## Watch the catalog

`client.watchCatalogResumable({ after: savedPosition })` and `pool.watchCatalogResumable(...)` open a dedicated catalog stream with the [reconnect options above](#resume). Omit `after` to start with a snapshot. You need MONITOR or ADMIN on `*`. User and grant records require MANAGES USERS.

A `catalog` event contains table, user and slot entries, each with an action, name and the server's RESP3 `data` map (null for drops). A table rename or drop can include changes to the user records whose grants move or disappear. `whole: true` marks a snapshot that includes every table identity. Older servers can omit `whole`.

On reconnect the iterator requests a fresh snapshot. A catalog position carries no information about which records the previous login could see. If the application already has a catalog view, the iterator emits `resync` before the new snapshot.

Replace the view only with a complete snapshot (`marker: "snapshot"` or a legacy `whole: true`). Apply `delta` events to that view in order. If the marker is `"incomplete"` or a requested snapshot has `whole: false`, stop without replacing the view, forwarding the frame or saving its position. Close the watch and reopen without `after` to request a complete snapshot.

An explicit `after` applies to the first attachment. Supply it only when you can verify that the saved view and the current watch use the same login identity and MANAGES USERS setting. When that visibility is uncertain, omit `after` and rebuild from a snapshot. The same rule applies when reopening `client.watchCatalog(...)` or `pool.watchCatalog(...)` yourself. With the directory feature `catalog_revision`, the exact current position can resume across a server restart if the view is still valid.

Table catalog events expose `indexes` when the table has secondary indexes. `CREATE INDEX` and `DROP INDEX` arrive as table alterations. See [secondary indexes](INDEXES.md).

## Apply the catalog

Use `applyCatalog(wire)` with the exact `wire` bytes from each `catalog` or catalog `progress` event. The receiver needs REPLICATION on `*` and an exclusive writer with `catalog_revision` and `catalog_apply`. Start with a `marker: "snapshot"` event, then forward `delta` and progress frames in order. After a resync, wait for another complete snapshot. If the marker is `"incomplete"`, reopen the watch for a complete snapshot.

Use a separate receiver data directory for each primary. Applying a complete snapshot drops follower tables in that directory whose table epochs are absent from the snapshot, including any followers seeded from another primary.

`applyCatalog` resolves the saved `{ epoch, revision }`. If it fails, stop forwarding and read `showAppliedCatalog()` before resuming. That position also appears as `showStatus().appliedCatalog`. A position can be null before the first apply or on a read-only or shared server. Catalog records also expose `tableSchema`, `user` or `slot` when the corresponding descriptor is present. Table records can carry the original `blockSchema` and `chunkSchema` history bytes.

Use [`applyReplicationGroup`](#apply-replication) for the data of the tables.

## Watch replication

`client.watchReplication(table, { after: savedPosition })` and `pool.watchReplication(...)` open a dedicated single-table replication stream. The server needs to advertise `replication_watch`, and the login needs REPLICATION on `*`. Omit `after` to start at the server's current position.

For manual primary discovery, both `watchReplication` and `watchReplicationResumable` also require MONITOR or ADMIN on `*` for the `SHOW STATUS` probe. A direct single-address connection supports a login with REPLICATION alone.

Pass `dims: 2` or `dims: 3` with either watch method if the login has REPLICATION alone and the stream may begin with a `collect` event. Use the dimension count of the table at the saved epoch. The client otherwise learns the dimensions from a schema or commit event. If a nonempty `collect` arrives first, the client uses DESCRIBE on a separate connection, which requires READ on the table.

| Event | Data |
|---|---|
| `replication` | A commit's position, time, user, schema version, changed chunks, `tag` and `txn`. A chunk has a complete form or exact parameter bytes for its rows in schema order. A null form means the chunk became empty. A null block row means deletion. |
| `schema` | Block and chunk columns with their IDs, current checks and ordered `step` metadata. Step defaults use parameter bytes. |
| `collect`, `compact` | Collected empty chunks with their original versions and times, or the exclusive tombstone bound. |
| `progress`, `resync` | A newer position, or a request to rebuild the mirror from a fresh copy. |

### Apply replication

For a follower seeded at the appropriate cut and schema, pass the received `wire` of each event to `followerClient.applyReplication(event.wire)` in stream order. This sends `APPLY $1` and returns `"applied"` or `"skipped"`. It takes `replication` and `progress` events, and also `schema`, `collect` and `compact` events when the follower's server advertises `replication_apply_maintenance`. Stop at a `resync`.

If an event has `txnTables`, the commit changed several tables. Hold that stream until you have the event with the same `txn` from each listed table, then send their frames together:

```js
await followerClient.applyReplicationGroup([terrainEvent.wire, entitiesEvent.wire]);
```

All of the followers take the commit or none does. Leave a table out only if it has no follower on that server. `applyReplicationGroup` needs `replication_apply_group`, and `replication_apply_tables` for more than one table. [Server APPLY reference](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/feed/apply.md)

Use `client.watchReplicationResumable(table, { after: savedPosition })` or the pool method to reconnect as you consume the replication stream. It resumes from the latest delivered position and forwards any server `resync`. It accepts the same reconnect limits as `watchResumable` and discovers the new primary when [several addresses are configured](CONNECTIONS.md#find-a-primary).

Close the stream explicitly or break out of `for await`. For a plain `watchReplication`, reconnect by opening a new stream with your saved position. See the [server feed reference](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/feed/watch-replication.md) for capture, restore and resume rules.

## Fill an area and watch a change

Use the same installation and `CHUNKDB_URI` as in [First write and read](../README.md#first-write-and-read). Save [the world example](../examples/world.ts) as `world.mts` and run `npx tsx world.mts`. It fills a 4 × 4 patch of blocks, reads the containing chunk with `getArea()` and uses `watch()` to observe one update.

```output
area chunks 1 block 3 3 { id: 1, light: 6 }
change { id: 2, light: 9 }
```

On a second run, the server skips the recorded migration and the program prints the same output.
