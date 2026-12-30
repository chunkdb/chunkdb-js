# Changelog

All notable changes to this project will be documented in this file.

This client uses CQL protocol 3 with chunkdb 2.x; see the server's [compatibility policy](https://github.com/chunkdb/chunkdb/blob/main/docs/COMPATIBILITY.md).

## 2.0.0 - 2026-12-23

Version 2 works with chunkdb 2.x servers only. The "Breaking" section lists what to change in an application that used 1.x, and [Upgrade to chunkdb 2.0](https://github.com/chunkdb/chunkdb/blob/main/docs/UPGRADING.md) describes the server side.

### Security
- Errors of a connection URI contain no part of the URI, also not in `cause`. `/`, `?` and `#` in a password must be percent-encoded, and the client refuses a URI where they are not. The table in the URI path is checked when the client is created.

### Changed
- Multi-address clients and pools restrict data operations to the configured table. Use a single address for `IF VERSION`, `CANCEL` and `KILL CONNECTION`. `execute` refuses the `REPLICATION` statements, which only the members of a group send to each other.
- `scanChunks` and `scanAllChunks` refuse three-axis tables. `scanAllChunks` checks the first page's epoch on subsequent pages.
- Ordinary calls pipeline by default, with up to eight requests and 256 MiB of framed requests awaiting replies per connection. Set `pipelineDepth: 1` for sequential operation or use `pipelineBytes` to change the wire-size limit. Transactions and WATCH transitions remain sequential. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Document the fixed-width index key limit, the prefix required for text and bytes indexes, when to restart a table-wide lookup, and when to pass `allowScan` for table-wide and rectangular queries. ([chunkdb#147](https://github.com/chunkdb/chunkdb/issues/147), [chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))

### Added
- `subscribeArea` on clients and pools loads the chunks of an area and returns the later changes, without a gap or a repeated change. The area can move, the cache has a memory bound, and the subscription loads the area again after a resync, a new epoch or schema, or a connection to another server. ([chunkdb#491](https://github.com/chunkdb/chunkdb/issues/491))
- See your own writes on any member of a replication group with `readOwnWrites`, also after a change of the leader. `readPosition()` returns the position to hand to another client, `afterPosition` and `afterLatest` require a state for single reads and transactions, and `positionWaitMs` bounds the wait. A read that a follower cannot serve in time runs on the leader if the read preference allows it. The server must report `read_positions`. ([chunkdb#486](https://github.com/chunkdb/chunkdb/issues/486))
- Keep only the chunks of a round area inside a box with `within` in every method that takes a radius: area reads and pages, scans, aggregates, area writes, copies, `checkTable` and `explain`. The server must advertise `area_within`. ([chunkdb#490](https://github.com/chunkdb/chunkdb/issues/490))
- Continue an area page or a block page after a cursor outside the area, so that one cursor can continue several areas. The client refused such a cursor before. The server must advertise `area_within`. ([chunkdb#490](https://github.com/chunkdb/chunkdb/issues/490))
- Report how a read by value, range or area, a scan or an aggregate will find its blocks with `explain` on clients, pools and transactions. The server must advertise `explain`. ([chunkdb#493](https://github.com/chunkdb/chunkdb/issues/493))
- Write several tables in one transaction. `transactionWithResult` resolves the commit ID and the revision of each table. Change, chunks and replication events report `txn` and `txnTables`.
- Give block writes, chunk writes and transactions a request `id`, so that the server applies them once. `idRetries` repeats them after a lost reply or an unknown outcome, and `showCommit` looks a result up.
- Write areas with `setArea` and `deleteArea`, and replace several chunks with `setChunks`, each in one commit with counts and versions. A refused batch names its chunk in `ChunkVersionMismatchError.chunk`.
- Copy the blocks of an area to another position or table with `copyArea`, and move them inside a table with `moveArea`, on clients, pools and transactions. The server must advertise `area_copy`. ([chunkdb#492](https://github.com/chunkdb/chunkdb/issues/492))
- Apply schema, collection and compaction events with `applyReplication`, and commits over several tables with `applyReplicationGroup`. Replication events carry the write `tag`.
- Change the members of a group with `addReplicationMember`, `removeReplicationMember` and `replaceReplicationMember`, and move the leadership with `transferReplicationLeadership`. `atConfiguration` makes a change only for the members that you have read, so it can be repeated after an unknown outcome. A transfer that names no member is never repeated on another leader. ([chunkdb#485](https://github.com/chunkdb/chunkdb/issues/485))
- Read the leader's view of a group with `showReplicationGroup({ leader: true })`: durable positions, the progress of each member, `failuresTolerated` and the servers in `joining`. A server that still looks for its group reports the state `waiting` or `joining` with a `reason`, discovery skips it, and unknown states, roles and fields are accepted. ([chunkdb#485](https://github.com/chunkdb/chunkdb/issues/485))
- `showReplicationGroup` reports the changes of a group that are not complete in `pendingChanges`, what the program, the log and the directory of each member need in `entryVersion`, `knownFeatures`, `logEntryVersion` and `logFeatures`, and the accepted peer secrets in `peerSecretDigests`. `wantsVote` of a learner tells whether it gets a vote by itself. A field that the server does not send is absent. Kinds and states of later servers are accepted. ([chunkdb#489](https://github.com/chunkdb/chunkdb/issues/489))
- `showReplicationGroup` reports in `copy`, also in each entry of `progress`, how far a member is with its copy of the leader's directory: the state, the bytes and files that are here and in all, the failed tries and the time without movement. It is null without a copy and absent on an earlier server. ([chunkdb#489](https://github.com/chunkdb/chunkdb/issues/489))
- Let `watchResumable` with a slot follow the leader of a managed group. It goes on from the saved position after a failover, a transfer or a lost connection, returns a `resumed` event because changes can come again, and sends an ACK again that was on its way. A member of a slot group gets a `rebalance` event, and `rejoin()` joins again on the next leader. ([chunkdb#483](https://github.com/chunkdb/chunkdb/issues/483))
- Follow the members of a replication group by group ID and genesis. Each member has an `identity`, and a list with a higher `configurationIndex` replaces the known members, so the client leaves a removed member. A watch counts a member with a new disk as a different one. `rosterDigest` and `peerUser` of earlier development builds are gone. ([chunkdb#485](https://github.com/chunkdb/chunkdb/issues/485))
- `backup` on a member of a replication group returns `replication` with the last log entry that the backup holds. ([chunkdb#484](https://github.com/chunkdb/chunkdb/issues/484))
- Read the last transaction that a WAL archive seal covers from `archive.lastTxn` of `showStatus()`. Request IDs and transactions over several tables work while archiving is on, so the client no longer knows the reason `archive_enabled`. ([chunkdb#488](https://github.com/chunkdb/chunkdb/issues/488))
- Restore one table of a cross-table transaction with `restoreTable(..., { allowSplit: true })`.
- Discover managed replication groups from seed addresses, inspect membership with `showReplicationGroup()` and select a read preference. Rediscover the leader after a refusal, retry an isolated refused statement once, leave a write with an unknown outcome alone unless it has `idRetries`, and keep leases and watches without a slot on their original member. ([chunkdb#155](https://github.com/chunkdb/chunkdb/issues/155))
- Inspect managed replication with `serverInfo()?.replication?.group` and `showReplicationGroup()`, including the election role, term, leader, learners and log positions when the server reports them. Set slot byte budgets above the safe integer limit with a bigint and read them from `slotMaxBytesExact`.
- `ChunkReturningDecodeError` preserves the applied flag, version and raw rows when a confirmed write's returned rows cannot be decoded.
- Add exact point and point-list reads with independent metadata, filtered area and block-range reads, block-box scans and aggregates, and transaction RETURNING and snapshot scans. `scanChunks2D` returns exact bigint coordinates and continuation cursors for two-axis scans. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Replay exact catalog push bytes and inspect saved catalog positions. Expose catalog markers and records, DESCRIBE fence reasons and index-build progress, slot epoch guards and channel filters, conditional DDL, index prefixes, atomic grant lists and framed HELLO and version options. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Add typed secondary-index management and paged block lookups with schema-safe projections. Rectangular block reads follow the server's scan admission rules. DESCRIBE and catalog events expose index definitions, and SHOW CONNECTIONS reports index build progress. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Join partitioned slots with `watchSlotMember`, inspect each assignment and receive a terminal rebalance event. The watch uses its current generation for ACK and reports fenced or unconfirmed acknowledgments with the saved position. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Attach binary commit tags to writes and transactions, and edit several blocks within one chunk with `setChunkBlocks`. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Promote a follower with `promoteTable` and read its new epoch and fork position. Report present blocks, continuous WAL archive file usage and archive seal time bounds. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Expose the underlying login and slot loss causes as `loginReason` and `slotReason`, and report persisted channel filters in slot listings. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Connect to a table's writable primary using several addresses in a URI or the `addresses` option. Multi-address discovery uses SHOW STATUS and requires MONITOR or ADMIN on `*`. Rediscover after connection loss or a follower refusal while preserving unknown write outcomes, and resume feeds from their delivered positions, including schema events. ([chunkdb#155](https://github.com/chunkdb/chunkdb/issues/155))
- `watchCatalogResumable` on clients and pools requests a fresh snapshot on reconnect and emits `resync` before replacing a prior view. This accounts for catalog visibility changes between connections. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Watch the catalog with its snapshot completeness flag. Watch single-table replication with typed schema, row, chunk and tombstone events. Forward exact commit and progress frames with `applyReplication`, and create follower tables by primary epoch. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Create slots with several areas or a partition count. Hold selected partitions in a watch, keep the same selection on reconnect and inspect per-partition acknowledgments in `listSlots`. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Show migration unit outcomes and ordered steps, WAL archive status, frozen slot frontiers and table byte counters. Add typed table file limits and `DISK_FULL` byte diagnostics. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Check live chunk files with `checkTable`, monitor statement progress and list omitted chunks from `backup(destination, { skipDamaged: true })`. Restrict scans by chunk area and define commit-time defaults and expiry columns. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Typed block and chunk writes can publish text or binary messages, including inside transactions. `serverInfo()` preserves the advertised message byte limit. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- WATCH change and CHUNKS events expose bounded binary PUBLISH messages when the server advertises them. Slot listings expose all filter areas, the active peer and the age of its last accepted ACK. ([chunkdb#353](https://github.com/chunkdb/chunkdb/issues/353))
- `watchResumable` with a slot ends with `ChunkStatementTimeoutError` when the server reports `ack_timeout`, because the consumer is too slow. It does not reconnect then.
- `watchResumable` reconnects dedicated watches with bounded backoff, resumes ordinary watches by position and resumes slots from their saved position. Ordinary watches can replace their areas with `replaceAreas`. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- `rowMapper` checks a TypeScript row description against DESCRIBE and maps block rows and full, projected and scaled chunk forms in two or three dimensions. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- `rotatePassword(newPassword)` adds a second password for the logged-in user with the salt of its current verifier and logs in with it from then on. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- `setBlockReturning` and `deleteBlockReturning` (and 3D forms) send RETURNING and decode `{ applied, version, rows }`; `transaction(fn, { readOnly: true })` runs BEGIN READ ONLY; `alterTable` takes `setDefault`, `dropDefault`, `setNullable`, `setRequired`, `addCheck`, `dropCheck` and `renameTable`, and `describe()` lists `checks`. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- `addVerifier` and `dropOldVerifier` rotate a password with two verifiers; `listUsers()` reports `serverRights` and `verifiers`; MONITOR, BACKUP and REPLICATION are server rights on `"*"`; `grant` and `revoke` take prefixes such as `tenant1_*`; `ChunkPermissionError` reports `rights` and `rightsOn`. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- `showStatus()` reports `version`, `uptimeMs`, `readOnly`, table `state` and `reason`, and `fenced`; `tableStats` reports `chunks`, `loadedChunks`, `files`, `diskBytes`, `slots` and `watches`; slots report `revision`, `lagRevisions` and `attached`, and `listSlots(table, prefix)` runs SHOW SLOTS ... PREFIX. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Downsampled area pages: `getAreaPage` and `getAreaPage3D` take `scale` and `reduction` (`GET AREA ... SCALE k USING`), and a chunk read from chunk form section 7 has `scale` and `reduction` set; `setChunk` refuses it. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Conditional block writes and WHERE filters: `setBlock` and `deleteBlock` take `condition` and `args`, `expr()` values compute a column from the block, and `aggregate`, `aggregateByChunk` and `scanChunksWithOptions` take `where`; filtered scan pages report `after`. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Typed helpers for the statements that had none: `aggregate` and `aggregateByChunk` (AGGREGATE maps and BY CHUNK rows, exact bigint sums), `tableStats`, `compactTombstones`, `swapTables`, `recoverTable`, `backup`, `restoreTable`, `reloadTls`, `setUserLimits` and `listMigrations`, on the client and the pool; transactions get `aggregate` and `aggregateByChunk`; `watch` takes several areas through `areas` and `areas3D`. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- A class for every server error code: `ChunkSyntaxError`, `ChunkInvalidArgumentError`, `ChunkOutOfRangeError`, `ChunkNoTableError`, `ChunkTableExistsError`, `ChunkSlotLostError`, `ChunkResyncRequiredError`, `ChunkBadRequestError`, `ChunkServerProtocolError` and `ChunkInternalError`, all extending `ChunkServerError`. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- The change feed guide links to a checked [world example](docs/CHANGE_FEED.md#fill-an-area-and-watch-a-change) that fills an area, reads it and watches a change. The world example and the README quick start use `world_js`, separate from the server quick start's `world`. ([chunkdb#152](https://github.com/chunkdb/chunkdb/issues/152))
- Add explicit bounded area pages with exact coordinate cursors and enforce negotiated area reply budgets before decoding. ([chunkdb#136](https://github.com/chunkdb/chunkdb/issues/136)).
- Add three-axis data methods, chunk metadata and selected-column writes, checked sectioned forms, and revision-aware scans with retained tombstones. ([chunkdb#133](https://github.com/chunkdb/chunkdb/issues/133)).
- Logins over TLS are bound to their connection (SCRAM channel binding: `tls-exporter` on TLS 1.3, `tls-server-end-point` on TLS 1.2), so a relay that ends TLS fails the login; the `channelBinding` option (`"auto"`, `"off"`, `"require"`) turns it off or requires TLS. `createUser` accepts `requiresChannelBinding`, `setRequiresChannelBinding` changes it and `listUsers` returns it. (chunkdb/chunkdb#162)
- `createSlot` accepts `owner`, sent as `OWNER`; `listSlots` returns each slot's `owner`, null when it is not shown to you.
- Add typed connection listing, cancellation and termination helpers, and checked server statement timeout negotiation. ([chunkdb#137](https://github.com/chunkdb/chunkdb/issues/137)).
- Add extensible RESP3 decoding, structured errors, read metadata, feed progress and CHUNKS acknowledgments, HELLO options, slot filters and explicit feature helpers. (#69).
- Rewrite user guides with checked examples and concise runtime reference. (#5).
- Pull requests run build, unit and plain/TLS integration tests on Linux and macOS
- Generic `BACKUP TO` integration coverage checks summaries and copied data over plain TCP and TLS

### Fixed
- Connect to a managed group while a member joins. That member knows no users yet and refuses the login, which ended the discovery. The client now asks the other members, and reports `ChunkAuthError` only if every server that it can reach refuses the login. `loginReason` is `no_group_users` for a server that knows no users yet. ([chunkdb#489](https://github.com/chunkdb/chunkdb/issues/489))
- A committed transaction over several tables or with a request ID no longer rejects with a protocol error.
- Replication watches no longer reject commits with a write tag or a cross-table transaction.
- Discard pool connections returned with open transactions, active raw watches or pending calls.
- Verify projected columns before watch delivery, stop on slot gaps across partitions, bound cached schema history and keep streams readable after an ACK admission refusal. Reject inconsistent catalog markers.
- Bound typed scan decoding by the whole page and charge scaled reads for their decoded sample counts. Unpaged block ranges reject pagination options before sending. Queued area queries and aggregate decoders retain the inputs from submission. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Require explicit `returning.old` for typed deletes and preserve projections beginning with `old` or `new`. Decode replication collection rows using the table dimensions and tolerate trailing fields. Replication watches accept an explicit `dims` for a collection-first stream. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Resumable watches honor `retry_after_ms` within their reconnect delay ceiling. A table watch keeps its saved cursor until a push confirms a new position, so a disconnect before a resync cannot skip the gap. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Resumable slot watches stop if the replacement connection reports a different table epoch. A disconnect after `WATCH AREA` emits `resync` if delivered pushes have yet to reach the accepted cut. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Rate-limited slot ACKs surface through the watch iterator without ending the stream. Closing a failed slot watch with an unconfirmed ACK reports failure. ([chunkdb#353](https://github.com/chunkdb/chunkdb/issues/353))
- Classify connection-closing replies and permission scopes from structured reply metadata. Unexecuted pipeline requests retain their own command when available and the triggering server error. ([chunkdb#353](https://github.com/chunkdb/chunkdb/issues/353), [chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- Pooled schema changes drain other leases and invalidate caches before releasing queued work. Use `withClient(fn, { schemaChanges: true })` for schema changes in a leased callback. Pool execution refuses raw session statements, and both client and pool execution refuse `BACKUP STREAM`. ([chunkdb#353](https://github.com/chunkdb/chunkdb/issues/353))
- A closing error reaches its matching request and fails the rest of the pipeline. Waiting calls stay off the failed connection and are never replayed. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- The guides follow the server: `statement_timeout_ms` is applied, `showStatus()` needs MONITOR or ADMIN on `*`, backups take `BACKUP` or `MANAGES USERS` and `restoreTable` its own rights, `SHOW MIGRATIONS` lists the records within your rights, MONITOR lists every connection, `RATE_LIMITED` also names `auth_ban`, and tables cannot be named `catalog`. ([chunkdb#151](https://github.com/chunkdb/chunkdb/issues/151))
- A request whose connection is lost or times out after it was written fails with an unknown outcome: the `ChunkConnectionError`, `ChunkTlsError` or `ChunkTimeoutError` has `retryClass` `"unknown_outcome"` and says the outcome is unknown, since the write may have applied. Inside a transaction only `COMMIT` does; the statements before it roll back. `ChunkError` gains the optional `retryClass`. (#47)
- Older-server detection reads the error code and keys only: `PROTOCOL` without a `reason` key, or `UNKNOWN_COMMAND`, to HELLO names an older server; a `PROTOCOL` reply of a protocol 3 server is a `ChunkServerProtocolError`, whatever its text. (#47)
- CONNECTIONS.md: a bound login through a proxy that forwards plain TCP fails with `ChunkInvalidArgumentError`, and through one that opens its own TLS connection with `AUTH_FAILED` reason `channel_binding`. (#47)
- An error reply nested inside an array, map or push is refused with `ChunkProtocolError` instead of being returned as data, as the Go client and the CLI do. (#47)
- A login no longer waits forever when the connection closes between `+SCRAM` and AUTH: the login fails, and calls waiting for the connection fail with it. HELLO and AUTH go on the login's own socket, no other statement is written before the login ends, and `connectTimeoutMs` covers the whole login. (#47)
- A login refuses a server-first message whose iteration count is outside 4096 to 1000000, the range a chunkdb server issues. (#47)
- An IPv6 URI host such as `chunk://[::1]:4242/` connects to the address without brackets and sends no TLS server name for it. (#47)
- `close()` clears its close timer instead of leaving it running for 200 ms. (#47)
- Errors on a first connection name the next step: URI errors show the expected form and schemes, `chunk://` against a TLS server points to `chunk://` versus `chunks://`, a user without a password fails before connecting, `connectUri` refuses a missing URI instead of connecting to 127.0.0.1:4242, and an unknown column fails as a request error with a `DESCRIBE` hint. ([chunkdb#152](https://github.com/chunkdb/chunkdb/issues/152))
- Decode projected WATCH rows in the requested order from the first change and retain the projection through column renames, while keeping complete chunk metadata.
- Server error `keys` keep diagnostic keys of any name, such as `Future-Key`, and the known fields after them, instead of stopping at the first key that is not lowercase snake_case.
- The package type declarations resolve under TypeScript `--module NodeNext`; relative imports in them now carry `.js` extensions.
- `execute` with `CREATE TABLE IF NOT EXISTS` or `DROP TABLE IF EXISTS` clears the cached schema of the named table, so typed reads and writes after a guarded re-creation use the new column types.
- `scramVerifier` refuses a salt over 256 bytes, which chunkdb does not accept in a verifier.
- Calls made on a client that has not connected yet wait for the first connection instead of failing with "connection closed" (#9).
- Return null for never-written typed and raw chunk reads, including pools and transactions; expose nullable result types and retain versioned empty forms. (#72).
- The README example uses an ESM filename that also runs outside an ESM package; feed guides link to the server's resync and ACK persistence rules
- Connection errors identify refused endpoints, TLS configuration checks and
  timeout settings while retaining the transport error code and cause
- Slot ACK bounds now follow returned changes rather than schema or resync
  events. The server validates ACK order, allowing a lower valid ACK after a
  rejection without a local refusal

### Breaking
- Protocol 3 (CQL) only. Connecting sends `HELLO 3`; a server of an earlier
  protocol fails `connect()` with a `ChunkProtocolError` that says so.
  `serverInfo()` returns the reply: server version, `maxLineBytes`,
  `maxParameters`, `maxAreaChunks`, `maxResponseBytes`, `maxScanLimit`,
  `serverSignature`
- Users replace the token: the client logs in with a user and password
  (SCRAM-SHA-256) from the URI (`chunk://user:password@host:4242/`,
  percent-decoded) or the `user` and `password` options, and checks the
  server's signature. The `token` option and `ParsedChunkUri.token` are
  removed; `ParsedChunkUri` has `user` and `password`, and `uri()` leaves the
  password out. A wrong password, an unknown user (`AUTH_FAILED`) or a missing
  login (`AUTH_REQUIRED`) fails `connect()` with `ChunkAuthError`
- Every call names its table (`table` option), defaulting to the client's
  table: the `table` client option, the URI path, or `default`
- Removed the 1.x and protocol 2 API: `get`, `set`, `unset`, `mget`, `mset`,
  `getChunk` / `getChunkState` / `putChunk` / `putChunkState` on bit
  payloads, `chunkExists`, `chunkVersion`, `chunkBatch`, `chunkScan`,
  `chunkRange`, `chunkRadius`, `info`, `walFlush`, `tables`, `tableInfo`,
  `use`, `table(name)`, `setTableOptions`, `currentTable`, zrle transfers
  (`zrleCompress`, `zrleDecompress`), bit-string block values,
  `serializeCommand`, `parseFrame`, `parseInfoPayload` and their types
- Conditional writes reject with `ChunkVersionMismatchError` (with
  `currentVersion`) instead of resolving `{ ok: false }`

### Added
- Set and describe per-table `feedBufferBytes` and `slotMaxBytes`; examples and table listings follow an initially empty server catalog. (#72).
- User documentation for chunkdb 2.0, with a short npm quick start and focused guides for the exported API, typed data, transactions, users, feed, slots, backup and migrations
- Runnable `examples/world.ts` and `npm run example:world` show typed blocks,
  area reads and a watched update, with an integration test for repeat runs
- `client.migrate` runs named schema and permissions steps in order, returning
  `applied`/`skipped`. `ChunkMigrationError` identifies the first failed step
  and preserves earlier results and the underlying error
- Durable slots on clients and pools: `createSlot`, `dropSlot`, typed
  `listSlots`, `watch(table, { slot })` and `watch.ack(revision)`. Slot watches
  resume archived history and preserve exact written positions; rejected ACKs
  can be read as recoverable iteration errors
- `ChunkClient.watch` and `ChunkPool.watch`: dedicated, authenticated WATCH
  streams with typed change, schema and resync events, exact positions,
  versioned schema decoding and acknowledged `UNWATCH` on close
- Transactions: `transaction(async (tx) => { ... }, { retries? })` on
  `ChunkClient` and `ChunkPool` runs the callback between `BEGIN` and
  `COMMIT` and resolves the commit version (null when nothing was written).
  `tx` has the block, chunk and area methods without `ifVersion`; its reads
  see one snapshot and its writes apply together. A `CONFLICT` runs the
  callback again, up to `retries` times (5 by default), then rejects with the
  new `ChunkConflictError` (`reason`); a callback that throws rolls back. The
  transaction holds the client's connection until it ends
- Users API on `ChunkClient` and `ChunkPool`: `createUser`, `setPassword`,
  `setManagesUsers`, `dropUser`, `grant`, `revoke`, `listUsers`; passwords
  are sent only as SCRAM verifiers (`verifierIterations`, at least 4096).
  `scramVerifier(password)` computes a verifier
- `ChunkPermissionError` for `PERMISSION_DENIED`
- Typed blocks: `getBlock`, `setBlock`, `deleteBlock`, with values by column
  type (`number` / `bigint`, `boolean`, `ChunkBits`, `string`, `Uint8Array`,
  `null`) sent as parameters and checked before sending; writes resolve the
  chunk version and take `ifVersion`
- Chunks: `getChunk` decodes the chunk form by the table's schema
  (version, schema version, presence, per-column values), `setChunk`
  encodes every column for the cached schema version and, on
  `SCHEMA_MISMATCH`, refreshes the schema and encodes again once;
  `getChunkRaw` / `setChunkRaw` move the form as bytes (`setChunkRaw` rejects
  a form of another schema version with `ChunkSchemaMismatchError`);
  `emptyChunk(schema)`
- Areas and scans: `getArea` / `getAreaRaw` (box or radius),
  `scanChunks` pages and the `scanAllChunks` iterator
- Tables: `createTable` (columns, chunk and large sizes, options),
  `alterTable` (add, drop, rename, change type, set option), `dropTable`,
  `listTables`, `describe`
- A per-client schema cache, refreshed by `describe`, cleared by table
  statements the client sends, and refreshed once (with one retry) when a
  reply shows the table changed
- `flushWal`, `metrics`, and `execute(statement, parameters)` with the RESP3
  reply types (`parseReply`, `encodeStatement`, `encodeParameter`,
  `parseColumnType`, `formatColumnType`)

### Fixed
- a connection whose `HELLO` failed during `connect` was left open behind a
  client the caller never received; it is closed now
- a command timeout closes the connection at once, so the next call
  reconnects instead of writing to the closed socket

## 1.2.0 - 2026-09-03

### Added
- `setChunkBin(cx, cy, payload)` and `setChunkBinState(cx, cy, state)`:
  binary chunk writes over the new `CHUNKSETBIN` command (chunkdb server
  1.3+), taking exactly the byte layouts `chunkbin` / `chunkbinState` return.
  Payload lengths are validated against the server geometry before sending.
  `ChunkPool` mirrors both

## 1.1.0 - 2026-07-18

### Added
- `chunkScan(limit, cursor?)`, `chunkRange(cx0, cy0, cx1, cy1)`, and
  `chunkRadius(cx, cy, radiusChunks)` for world streaming (paginated
  populated-chunk enumeration plus bounded rectangular and radius reads)
- `chunkVersion(cx, cy)`, `chunkCompareAndSet(...)`, and `chunkBatch(...)`
  for optimistic concurrency on a single chunk
- `walFlush()` explicit durability barrier
- `metrics()` Prometheus text-format runtime metrics
- `chunkbinCompressed(cx, cy)` / `chunkbinStateCompressed(cx, cy)` using the
  server's `zrle` codec, plus exported `zrleCompress`/`zrleDecompress`
- `ChunkPool` now mirrors every new `ChunkClient` operation (world reads,
  concurrency primitives, compressed reads, `walFlush`, `metrics`)

Requires a `chunkdb` server that implements these additive commands; all
existing methods keep working against older 1.x servers.

## 1.0.0

First stable release of `@chunkdb/client`, aligned with stable `chunkdb` 1.0.0.

### Added
- `mset(blocks)` / `mget(blocks)` — batch multi-block write/read in a single
  round-trip (protocol `MSET`/`MGET` with `*N` array reply)
- request pipelining: `pipelineDepth` client option allows multiple in-flight
  requests per connection (default `1`); `mset`/`mget` also exposed on the pool
- `ArrayFrame` protocol frame type and `*N` array parsing

### Changed
- internal pending-request model reworked from a single in-flight slot to a FIFO
  queue to support pipelining

### Fixed
- reject command parts containing CR/LF before serialization (request-injection
  guard)

## 0.1.0

- first publishable `@chunkdb/client` package
- TypeScript-first Node.js client using core `net` / `tls`
- URI parsing and formatting for `chunk://` and `chunks://`
- `connect`, `connectUri`, and `ChunkClient`
- `auth`, `ping`, `info`, `get`, `set`, `chunk`, `chunkbin`
- typed error classes
- dual ESM / CommonJS build output
- unit and integration tests
