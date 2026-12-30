# API reference

The package exports `ChunkClient`, `connect`, `connectUri`, `ChunkPool`, `connectPool` and the types below from `@chunkdb/client`.
All methods return promises unless stated otherwise.
Start with the [first write and read](../README.md#first-write-and-read) example. The [statement and reply inventory](statement-coverage.md) maps CQL forms to their helpers.

A block is one grid cell; a chunk groups a fixed box of blocks.
A chunk version identifies committed state and orders writes within the same table epoch.

| Client method | Result / purpose |
|---|---|
| `getBlock(x, y, { table?, columns? }?)` | `ChunkRow | null` |
| `getBlockAt(point, { table?, columns?, withVersion?, withSchema? }?)` | A row with independently requested metadata and exact 2D or 3D input coordinates |
| `getBlocksAt(points, options?)` | [Point-list rows in input order](VALUES.md#read-several-blocks), with optional versions per entry and one schema version |
| `getBlocksByValue(where, options?)` | Matching block rows and an opaque cursor. `options.allowScan` permits a [table-wide scan](INDEXES.md#table-wide-lookups) |
| `getBlocksInRange(range, where?, options?)` | Block-range chunk forms and a chunk cursor. `options.allowScan` permits [scan fallback with `where`](INDEXES.md#rectangular-lookups) |
| `getBlocksInRangeUnpaged(range, where?, options?)` | All matching chunk forms in one bounded response with a schema version. Accepts the same [scan option](INDEXES.md#rectangular-lookups) |
| `explain.getBlocksByValue(where, options?)` and the same for other reads | `ChunkReadPlan`: [how the read finds its blocks](INDEXES.md#check-how-a-read-runs), without reading a chunk |
| `getBlockWithMetadata(x, y, readOptions?)` | `{ version: bigint | null, schemaVersion: bigint, row }` |
| `setBlock(x, y, values, { table?, ifVersion?, condition?, args? }?)` | written chunk version (`bigint`) |
| `deleteBlock(x, y, { table?, ifVersion?, condition?, args? }?)` | written chunk version |
| `setBlockReturning(...)`, `deleteBlockReturning(...)` and their 3D variants | [Applied flag, nullable version and returned rows](VALUES.md#conditions-and-computed-values) |
| `getChunk(cx, cy, readOptions?)` | `ChunkState` or `null` |
| `setChunk(cx, cy, state, writeOptions?)` | written chunk version |
| `setChunkColumns(cx, cy, columns, state, writeOptions?)` | replace selected block columns, preserve metadata |
| `setChunkBlocks(chunk, edits, batchWriteOptions?)` | [Apply several block edits in one chunk](VALUES.md#edit-several-blocks-in-one-chunk) |
| `setChunkMetadata(cx, cy, values, writeOptions?)` | update named chunk metadata |
| `setArea(selector, values, areaWriteOptions?)`, `deleteArea(selector, areaWriteOptions?)` | [Write an area in one commit](VALUES.md#write-an-area). Resolves `ChunkAreaWriteResult`: `{ chunks, blocks, versions, rows? }` |
| `copyArea(selector, at, { from?, into?, clearAbsent?, where?, returning?, tag? }?)`, `moveArea(selector, at, { table?, clearAbsent?, where?, returning?, tag? }?)` | [Copy or move an area in one commit](VALUES.md#copy-or-move-an-area). Resolves `ChunkAreaWriteResult` for the target table |
| `setChunks(chunks, { table?, tag? }?)` | [Replace whole chunks in one commit](VALUES.md#write-an-area), each with an optional `ifVersion` or `ifAbsent` |
| `getChunkRaw(cx, cy, readOptions?)` | `Buffer` or `null` |
| `setChunkRaw(cx, cy, form, writeOptions?)` | written chunk version |
| `getArea(area, readOptions?)` | `ChunkAreaEntry[]` |
| `getAreaRaw(area, readOptions?)` | `ChunkAreaRawEntry[]` |
| `getAreaWithSchema(area, readOptions?)`, `getAreaRawWithSchema(area, readOptions?)` | `{ schemaVersion: bigint, entries }` |
| `getAreaPage(area, pageOptions?)`, `getAreaRawPage(area, pageOptions?)` | `{ schemaVersion: bigint, chunks, more, after }` with exact bigint coordinates |
| `getAreaPage3D(area, pageOptions?)`, `getAreaRawPage3D(area, pageOptions?)` | The same page with a three-axis cursor |
| `aggregate(selector, functions, { table?, where? }?)` | results keyed by function name; see [aggregates](AGGREGATES.md) |
| `aggregateByChunk(selector, functions, { table?, where? }?)` | `ChunkAggregateRow[]`: `{ cx, cy, cz?, values }` per chunk |
| `scanChunks({ table?, area?, after?, limit?, epoch? }?)` | `ChunkScanPage`: `{ chunks: [{ cx, cy }], more }` |
| `scanAllChunks({ table?, limit? }?)` | async generator of `{ cx, cy }` |
| `scanChunksWithOptions(scanOptions?)` | retained versions, optional data and snapshot frontier |
| `scanChunks2D(scanOptions?)` | same scan page with exact bigint coordinates and continuation |
| `scanChunks3D(scanOptions?)`, `scanAllChunks3D(scanOptions?)` | three-axis page / populated-coordinate iterator |
| `createTable(name, definition)` | create schema/geometry/options |
| `alterTable(name, change)`, `dropTable(name, { ifExists? }?)` | change schema/options or drop table |
| `createIndex(table, name, column, { ifNotExists?, prefix? }?)`, `dropIndex(table, name, { ifExists? }?)` | Fixed-width keys can be at most 256 bytes. Text and bytes require `prefix` from 1 through 256 bytes. [Manage secondary indexes](INDEXES.md) |
| `listTables()`, `describe(table?)` | visible names / `ChunkTableSchema` |
| `rowMapper(table, description)` | `ChunkRowMapper`, checked against `DESCRIBE` |
| `swapTables(first, second)`, `recoverTable(name)` | exchange two table names / serve a fenced table again |
| `promoteTable(table)` | [Promote a follower and return its lineage](TABLES.md#promote-a-follower) |
| `tableStats(name)`, `checkTable(name, selector?)` | [Table statistics](TABLES.md) and [chunk file diagnostics](BACKUP.md#check-a-table) |
| `compactTombstones(name, before)` | retained-deletion floor (`bigint`) |
| `clearSchemaCache(table?)` | synchronous cache invalidation |
| `createUser(name, password, { ifNotExists?, managesUsers?, requiresChannelBinding? }?)` | create user |
| `setPassword(name, password)`, `addVerifier(name, verifier)`, `dropOldVerifier(name)`, `setManagesUsers(name, value)`, `setRequiresChannelBinding(name, value)` | change user; see [rotate a password](USERS.md#rotate-a-password) |
| `dropUser(name, { ifExists? }?)`, `grant(rightOrRights, table, user)`, `revoke(rightOrRights, table, user)` | manage users/rights |
| `setUserLimits(name, { maxConnections?, statementsPerSec? })` | connection and statement-rate limits; zero disables a limit |
| `listUsers()` | `ChunkUser[]` |
| `transaction(fn, { retries?, readOnly?, tag?, id?, idRetries? }?)` | commit version or null |
| `transactionWithResult(fn, options?)` | `ChunkCommitResult`: `{ version, txn, versions }` with [the revision of each table](TRANSACTIONS.md#write-several-tables), or null |
| `showCommit(id)` | [The commit of a request ID](TRANSACTIONS.md#repeat-after-a-lost-reply): `{ txn, versions, durability }`, or null |
| `migrate(units)` | ordered `ChunkMigrationResult[]` |
| `listMigrations()` | `{ name, appliedMs, user, statement, outcome?, steps? }[]` in applied order |
| `watch(table, watchOptions?)` | `ChunkWatch` async iterator |
| `subscribeArea(table, subscriptionOptions)` | `ChunkAreaSubscription` async iterator with the [chunks of an area and their changes](AREA_SUBSCRIPTIONS.md) |
| `watchSlotMember(table, slot, member, { ackTimeoutMs })` | [Dedicated slot member with its assigned partitions](SLOTS.md#join-a-slot-member-group) |
| `watchCatalog({ after? }?)`, `watchReplication(table, { after?, dims? }?)` | dedicated [catalog and replication streams](CHANGE_FEED.md#watch-the-catalog) |
| `applyReplication(wire)` | `"applied"` or `"skipped"` for the [frame of a replication event](CHANGE_FEED.md#apply-replication) |
| `applyReplicationGroup(wires)` | the same for one commit over [several tables](CHANGE_FEED.md#apply-replication) |
| `applyCatalog(wire)`, `showAppliedCatalog()` | [Replay a catalog frame or inspect the saved position](CHANGE_FEED.md#apply-the-catalog) |
| `watchResumable(table, watchOptions?)` | `ChunkResumableWatch` async iterator with bounded reconnects |
| `watchReplicationResumable(table, positionOptions?)` | `ChunkResumableWatch` async iterator that resumes the [replication feed](CHANGE_FEED.md#watch-replication) |
| `watchCatalogResumable({ after?, maxReconnectAttempts?, initialReconnectDelayMs?, maxReconnectDelayMs? }?)` | `ChunkResumableWatch` async iterator that rebuilds the [catalog view](CHANGE_FEED.md#watch-the-catalog) on reconnect |
| `createSlot(table, name, slotOptions?)`, `dropSlot(table, name, { ifExists?, ifEpoch? }?)`, `listSlots(table?, prefix?)` | slot administration / `ChunkSlot[]` |
| `enableFeature(name)`, `showStatus()` | feature activation with ADMIN on `*` / [server status](PROTOCOL.md#explicit-features) with MONITOR or ADMIN on `*` |
| `showReplicationGroup({ leader? }?)` | `ChunkReplicationGroup` with local membership and election state when available, or the view of the leader. Requires MONITOR or ADMIN on `*`. [Fields](CONNECTIONS.md#managed-replication) and [group discovery](CONNECTIONS.md#managed-replication-groups) |
| `readPosition()` | `{ text, index, groupId }` of the highest position seen, or `undefined`. `afterPosition(text, fn)` and `afterLatest(fn)` make the reads of `fn` require a state. [Read your own writes](CONNECTIONS.md#read-your-own-writes) |
| `addReplicationMember(id, { atConfiguration? }?)`, `removeReplicationMember(id, { atConfiguration? }?)`, `replaceReplicationMember(id, { successor?, atConfiguration? }?)` | [change the members of a group](CONNECTIONS.md#change-the-members) with ADMIN on `*` |
| `transferReplicationLeadership(id?)` | [move the leadership](CONNECTIONS.md#change-the-members), `{ leaderId, leaderEndpoint, term }` |
| `execute(statement, parameters?)` | `ChunkReply` |
| `ping()`, `flushWal()`, `metrics()` | `"PONG"` / durable prior WAL writes / Prometheus text |
| `backup(destination, { skipDamaged? }?)`, `restoreTable(table, backup, { as?, allowSplit? }?)` | [Backup summary or restored table identity](BACKUP.md) |
| `reloadTls()` | new connections use the reloaded certificate and key |
| `showConnections()` | `ChunkConnectionInfo[]` with exact bigint IDs |
| `cancel(id)`, `killConnection(id)` | boolean cancellation / termination acknowledgment on a single-address connection |
| `connect()`, `close()` | establish / permanently close client |
| `serverInfo()`, `defaultTable()`, `uri()` | synchronous connection information |

`readOptions` is `{ table?, columns? }`. Area reads also accept `where`, `scale` and `reduction`.
`writeOptions` is `{ table?, ifVersion?: bigint, ifVersionParameter?: bigint, ifAbsent?: boolean, condition?: string, args?: ChunkArg[] }`. `ifVersion`, `ifVersionParameter`, `ifAbsent` and `condition` exclude each other. `ifAbsent` applies only to chunk writes. `condition`, `ifVersionParameter` and `args` apply only to block writes.
Outside a transaction, block and chunk writes also accept a [request ID](TRANSACTIONS.md#repeat-after-a-lost-reply) as `id`, with `idRetries` to repeat after a lost reply.
`areaWriteOptions` is `{ table?, where?, args?, returning?: { old?, columns? }, tag? }`.
A block value may be `expr(text)`, a value the server computes from the block; see [conditional writes](VALUES.md#conditions-and-computed-values).
Batch writes take `table`, `ifVersion`, `ifAbsent`, `publish`, `tag`, `id` and `idRetries`. Use a single address for version checks. [Primary discovery](CONNECTIONS.md#find-a-primary) limits reads and writes to the configured table.
Block and chunk writes accept a binary [commit tag](VALUES.md#tag-a-write) through `tag`.
Block and chunk writes accept `publish: { channel, payload }` to attach an application message to the commit. See [change feed](CHANGE_FEED.md).
`watchOptions` accepts `slot`, `partitions`, `area`, `area3D`, `areas`, `areas3D`, `after`, `columns`, `noBefore`, `chunks`, `channels`, `ackTimeoutMs` and `takeover`.
`watchResumable` also accepts `maxReconnectAttempts`, `initialReconnectDelayMs` and `maxReconnectDelayMs`.
`subscriptionOptions` accepts `area`, `area3D`, `areas`, `areas3D`, `columns`, `maxCacheBytes`, `pageSize`, `signal` and the reconnect options of `watchResumable`. `ChunkAreaSubscription` has `move(areas)`, `get(cx, cy, cz?)`, `chunks()`, `size`, `cacheBytes`, `areas`, `position`, `complete`, `consistent` and `close()`.
Both watch iterators expose `start` and `close()`. An ordinary table watch also supports `replaceAreas(areas)`.
For a slot, `ChunkWatch.ack(revision)` takes a bigint and `ChunkResumableWatch.ack(position)` takes the event's epoch and revision.
`slotOptions` accepts `area`, `area3D`, `areas`, `areas3D`, `columns`, `noBefore`, `chunks`, `channels`, `ifNotExists`, `ifEpoch`, `partitions` and `owner`.

See [slots](SLOTS.md) for persisted filter identity.

Schema versions remain numbers within the safe integer range and become bigint above it.
Read metadata methods always return schema versions as bigint.
The transaction and pool expose these metadata methods too.

`ChunkRow` maps column names to `ChunkValue`.
`ChunkRowMapper` infers each value type and exposes `getBlock(point, columns?)`, `mapBlock(row, columns?)`, `decodeChunk(form, options?)` and `schemaVersion`. [Typed rows](VALUES.md#typed-rows)
`ChunkArea` is `{ cx0, cy0, cx1, cy1 }` or `{ cx, cy, radius, within? }`. `within` is a [box of chunks](VALUES.md#divide-a-round-area).
`createTable` accepts `{ columns, chunkColumns?, chunk?, large?, options?, ifNotExists?, checks?, follower? }`.
Geometry supports an optional `depth` axis.
Explicit three-axis block, chunk and area methods use the `3D` suffix and accept safe numbers or int64 bigint axes.
Read metadata methods use `getBlock3DWithMetadata`, `getArea3DWithSchema` and `getAreaRaw3DWithSchema`.
See [values](VALUES.md#three-dimensions) for dimensional methods and scan metadata.


[Tables](TABLES.md) lists changes and options.

`ChunkTransaction` exposes block, chunk, area and aggregate operations (including raw forms), with no `ifVersion`; block writes take `condition`, `args` and `expr` values.
A position identifies a committed change in a table.
`ChunkPosition` is `{ epoch: string, revision: bigint }`.
The [change feed](CHANGE_FEED.md) describes events.

[Durable slots](SLOTS.md) explains acknowledgments.

The pool exposes data, aggregate, table, user, transaction, watch, slot, backup, standalone execute, ping, flush, metrics and schema methods.
It also has `withClient(fn)` and `close()`.
Use a leased client for `serverInfo`, `uri` or `defaultTable`. For `migrate`, request an exclusive lease with `withClient(fn, { schemaChanges: true })`.
Use a dedicated client for `rotatePassword` so subsequent connections use the updated credentials.
[Connections](CONNECTIONS.md) documents `ChunkClientOptions`.


`ChunkPoolOptions` additionally requires `maxConnections` and accepts `minConnections` and `acquireTimeoutMs`.

## Low-level exports

`execute` takes one CQL line and `ChunkParameter[]` (`Uint8Array | null`) in numeric parameter order.
`countParameters(statement)` counts `$digits` occurrences outside quoted literals and identifiers.
The frame count must match that lexical count before a request is sent.
`encodeParameter(column, value)` encodes one typed value.
`encodeStatement(statement, parameters?)` builds its wire request.
`parseReply(buffer)` parses a reply.


`ChunkReply` is a discriminated union of simple, error, integer, double, boolean, null, bulk, array, map and push replies.

Integer replies, including RESP3 big numbers, preserve their exact value as bigint.
Bulk values are Buffers, array/push replies have `items`, and maps have ordered `[key, value]` pairs in `entries`.

`emptyChunk(schema)` creates an absent-block state for a schema.
`ChunkBits`, `formatColumnType` and `parseColumnType` represent or translate typed columns.
`parseChunkUri`, `formatChunkUri` and `tableFromUriPath` handle connection URIs.
`formatChunkUri` includes the supplied password.


Use `client.uri()` when logging an endpoint.

`scramVerifier(password, options?)` derives a verifier for raw user statements.
All public error classes derive from `ChunkError`; its `retryClass` is `"unknown_outcome"` for a request whose reply was lost after it was written.
See [connections and errors](CONNECTIONS.md).

See [protocol compatibility](PROTOCOL.md) for extensible decoding and exact feature masks.
