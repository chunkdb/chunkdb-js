# Decode extensible replies

Use typed client methods for ordinary application reads and writes.
The low-level `execute` method returns a complete `ChunkReply` when you need a command without a typed helper.
See [API methods](API.md) and [error handling](CONNECTIONS.md#errors) first.

Known array prefixes accept trailing fields, including nested entries and rows. A `RETURNING *` row must match the full expected layout. A width mismatch can indicate a schema change. [Handling RETURNING results](VALUES.md)
Known map fields decode independently of unknown keys.
Unknown push kinds are fully consumed and ignored; they cannot take an ordinary request's reply or change ACK eligibility.
An error reply only answers a whole statement; one nested inside an array, map or push fails with `ChunkProtocolError`.
An ordinary error reply uses its request's place in the pipeline. A terminal reply is recognized by its code and structured closing reason. A successful self-kill carries `killed: true` and `reason: "self_kill"` in its reply map. When a socket closes without a recognized terminal reply, unanswered requests use normal transport-loss handling.
For permission errors, the `right` and `table` keys carry the grant and its scope. A closing login or slot error can report its specific cause in `login_reason` or `slot_reason` while using `reason` for the terminal condition.
See [pipelining](CONNECTIONS.md#pipelining) for the connection bounds and failure behavior.

An unknown column type returns raw bytes for that row column while known neighbors stay typed.
Raw chunk and area reads retain unknown-width forms, because their neighboring columns cannot be located safely.
Raw SET still requires known column widths for frame-size preflight; an unknown width fails before sending the form.
The error names the column and type; writing requires a client that knows that type.

Both RESP3 signed integers and big numbers decode as exact bigint values.
Typed narrow integer columns remain numbers; wide integer columns remain bigint.
Schema versions use number within JavaScript's safe range and bigint above it.
Chunk versions, revisions, connection IDs, commit timestamps and transaction IDs remain bigint.
Producer versions must fit uint64; malformed producer replies raise `ChunkProtocolError`.

The [statement and reply inventory](statement-coverage.md) lists wire fields and links to their decoders.

Compare chunk versions only within the same table epoch; revisions can have gaps.

## Watch controls

`replaceAreas` sends `WATCH AREA` on an ordinary watch when HELLO advertises `watch_area_replace`. The position map can arrive before a `resync` for dropped old-filter pushes. The resumable iterator keeps the accepted cut separate from its delivered position and reports `resync` if it loses the connection before delivery through that cut is established. [Replace watched areas](CHANGE_FEED.md#replace-watched-areas)

Slot WATCH reconnects omit `AFTER` and check the epoch and saved revision of each held partition before accepting the server position. ACK has no success frame. The iterator reports validation, rate-limit and admission-memory refusals of a written ACK. The resumable iterator uses the application's ACK calls to remember applied revisions during reattachment. In a managed group `INVALID_ARGUMENT reason=not_leader` ends a slot watch, and the iterator reattaches on the next leader. [Durable slots](SLOTS.md#acknowledgments)

`watchCatalogResumable` reconnects with `WATCH CATALOG` to request a snapshot under the current login's permissions. The start position contains the catalog epoch and revision. The iterator emits `resync` before the replacement snapshot when the application has a prior view. [Watch the catalog](CHANGE_FEED.md#watch-the-catalog)

Change and CHUNKS pushes carry the commit's tag as bulk bytes, including an empty tag, or null. When HELLO advertises `messages`, the optional field after the change or CHUNKS prefix holds the commit's published message. The reader checks the 16 KiB payload bound from the bulk header before decoding it.

`watchSlotMember` decodes the member WATCH start reply, which adds the opaque bulk `generation` and the sorted array of assigned `partitions` to `epoch` and `revision`. On the wire, ACK includes that generation. The terminal push `[rebalance, epoch, revision]` ends the old assignment before the server returns to ordinary statements. See the [server member protocol](https://github.com/chunkdb/chunkdb/blob/main/docs/protocol/slot-members.md).

Replication commits use the ten-field single-table WATCH envelope. The client retains its exact bytes and those of progress pushes for APPLY. See [watch replication](CHANGE_FEED.md#watch-replication).

## Parameters

Parameter frames follow numeric index order, independent of where their references occur in the statement.
The client counts `$digits` occurrences outside single-quoted literals and double-quoted identifiers before sending frames.
Doubled quotes escape a quote; an unterminated quote consumes the rest of the line for this count.
The occurrence count must match the number of supplied frames.

The server still validates repeated, zero, gapped and oversized indices semantically after draining their frames.
A successfully drained semantic error leaves the connection available for subsequent requests.
Framing errors close it.

## Explicit features

`showStatus()` returns directory and table feature snapshots, `activationPending`, the server `version`, `uptimeMs` and `readOnly`. Each readable table has a `state` of `"ok"`, `"fenced"` or `"frozen"`. A frozen table's slot frontier is stopped after a durability failure. The status includes its `reason`, a `fenced` list for tables whose features cannot be read, and [archive status](BACKUP.md#monitor-wal-archiving) when enabled.
Each snapshot includes `enabled` feature names and exact bigint `compat`, `roCompat` and `incompat` masks.
Unknown feature names and mask bits remain visible.
`enableFeature(name)` explicitly activates a feature and requires ADMIN on `*`.

Features are monotonic; dropping the last slot or migration does not disable them.
Existing directories can require `feature_activation` before another activation.
Inspect structured `reason` and `feature` diagnostics if an operation needs a disabled feature.
Feature activation can fail with OUTCOME_UNKNOWN; reconcile status after recovery instead of automatically replaying dependent writes.
