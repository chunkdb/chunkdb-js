# Update blocks together

A transaction reads one snapshot and publishes all its writes together at commit.
Use it when two block updates must succeed together.
Run this inside the [first write and read](../README.md#first-write-and-read) example's `try` block, after creating `world_js`:

```ts docs-check
await client.setBlock(10, 4, { id: 23, light: 15 });
const committed = await client.transaction(async (tx) => {
  const row = await tx.getBlock(10, 4);
  await tx.setBlock(10, 4, { light: Number(row?.light ?? 0) - 1 });
  await tx.setBlock(20, 4, { id: 24, light: 1 });
}, { retries: 5 });
console.log(typeof committed);
console.log(await client.getBlock(10, 4));
```

```output
bigint
{ id: 23, light: 14 }
```

A chunk version identifies committed state and orders writes within the same table epoch.
The result is the version assigned to written chunks, or `null` when nothing was written.
`transactionWithResult(fn, options)` resolves the whole reply of COMMIT as `{ version, txn, versions }`, or `null`.

## Guarantees and limits

The transaction handle exposes `describe(table?)` at the snapshot revision. In a read-only transaction, use `tx.scanChunksWithOptions`, `tx.scanChunks2D` or `tx.scanChunks3D` without `since` to page through the snapshot. `tx.setBlockReturning`, `tx.deleteBlockReturning`, and their 3D variants observe the transaction's private values. A staged change has a null version until COMMIT.

- The first executable statement captures a snapshot of the tables you can read. Reads use that snapshot and see the transaction's own writes.
- A transaction can write [several tables](#write-several-tables).
- Methods accept `table`. With multiple addresses, use the configured table throughout the transaction. Transaction writes exclude `ifVersion` and `id`.
- You can use block, chunk and area methods, including raw forms, `setArea`, `deleteArea`, `copyArea`, `moveArea` and `setChunks`.
- Use a read-only transaction for snapshot scans. Run schema changes outside transactions.
- A commit with writes checks block and whole-chunk dependencies across participating tables. A concurrent change to a dependency can cause a conflict.

The connection stays reserved until the transaction ends.
Ordinary calls on that client wait.
Inside the callback, use `tx`; calls on the originating client are refused.
`pool.transaction` reserves one connection and leaves others available.

## If it fails

| Failure | What happens | What you do |
|---|---|---|
| `CONFLICT` | The attempt rolls back and the callback reruns. | Keep external side effects outside the callback. |
| Retry limit | The helper raises `ChunkConflictError`. | Inspect `reason` and retry when appropriate. |
| Callback throws | The attempt rolls back without retrying. | Handle the original error. |
| `COMMIT` refused before execution, e.g. `RATE_LIMITED` | The helper rolls back the open transaction. The error has `retryClass === "backoff"`. | Wait for `retryAfterMs` when provided, then retry the transaction if appropriate. |
| Reply lost after sending `COMMIT` | The transport error has `retryClass === "unknown_outcome"`. The write may have committed. | Read back the expected state before considering a retry, or use a [request ID](#repeat-after-a-lost-reply). |
| Server replies `OUTCOME_UNKNOWN` | `ChunkOutcomeUnknownError` identifies a commit whose durability or quorum is unconfirmed. | Inspect `table` and `stage`, wait for recovery and reconcile the stored result before retrying. |

`retries` allows 5 additional attempts by default.
`{ readOnly: true }` sends `BEGIN READ ONLY`. The transaction reads one snapshot without a read set, and the server refuses writes. Duration, history pressure or table changes can still cause `CONFLICT`. The helper reruns the callback within the configured retry limit.
See [server transaction limits](https://github.com/chunkdb/chunkdb/blob/main/docs/TRANSACTIONS.md#limits) and [transaction errors](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/transactions/errors.md).

## Write several tables

Pass `table` to the methods of `tx`. All the tables change together or none does.

```js
const commit = await client.transactionWithResult(async (tx) => {
  await tx.setBlock(10, 4, { id: 23 }, { table: "terrain" });
  await tx.deleteBlock(10, 4, { table: "entities" });
});
console.log(commit?.txn, commit?.versions);
```

`versions` holds the revision of each written table, with null for a table that did not change. `version` is null when several tables were written. `transaction()` resolves the highest of the revisions.
`txn` identifies the commit in the server's data directory and appears in the [change feed](CHANGE_FEED.md#transactions-over-several-tables). Do not use it as a version.
The directory needs the `commit_groups` feature and no WAL archiving. Otherwise COMMIT returns `INVALID_ARGUMENT` with `reason` `feature_disabled` or `archive_enabled`, and nothing is written.

## Repeat after a lost reply

A request ID makes a write or a transaction safe to repeat: the server applies it once. Use a new random `id` of 1 to 64 bytes for each one. The server must advertise `request_ids`.

```js
await client.setBlock(10, 4, { id: 23 }, { id: crypto.randomUUID(), idRetries: 5 });
await client.transaction(async (tx) => {
  const row = await tx.getBlock(10, 4);
  await tx.setBlock(10, 4, { light: Number(row?.light ?? 0) + 1 });
}, { id: crypto.randomUUID(), idRetries: 5 });
```

`idRetries` is 0 by default, so an `id` alone never makes the client repeat anything. With it, the client acts after a lost reply or `OUTCOME_UNKNOWN`, with pauses from 50 ms to 2 seconds:

- A block or chunk write is sent again unchanged. The answer is the version of the first commit. A repeat with RETURNING has no rows and `repeated: true`.
- A transaction is looked up with `showCommit(id)`. If the server knows no commit, the callback runs again on current data with the same ID.

Repeats stop within `serverInfo().limits.request_id_window_ms` of the first attempt, because the server then forgets the ID. If the outcome is still unknown, the call rejects with `retryClass === "unknown_outcome"`. You can also send the same write with the same `id` yourself, or call `showCommit(id)`. It resolves `{ txn, versions, durability }`, or null for an unknown ID.

`idRetries` needs a single address or a [managed group](CONNECTIONS.md#managed-replication-groups). A follower promoted by hand does not know the IDs of the former primary, so do not put both behind one address.
A commit with an ID is durable in every durability mode and costs several file syncs.

| `error.reason` | Meaning | What you do |
|---|---|---|
| `id_reused` | The ID belongs to an earlier commit of another request. | Use a new ID for a new request. |
| `id_transcript` | A statement of the transaction never ran, for example because of a rate limit. Nothing was written. | Run the transaction again with the same ID. |
| `id_result_too_large` | The result does not fit the server's bound. Nothing was written. | Write fewer tables. |
| `transaction_recovery` | An earlier commit has an unknown outcome. Nothing was written. | Retry after the server restarts. |

[Server guide to request IDs](https://github.com/chunkdb/chunkdb/blob/main/docs/protocol/request-ids.md)

## Tag a transaction

Pass `{ tag: Buffer.from("transfer") }` as the second argument to `transaction` to attach one tag to the commit. The tag can contain up to 256 bytes. Without an explicit tag, a read-write transaction captures the HELLO default at BEGIN. If you supply a tag on an individual write inside the transaction, it must match the transaction's tag byte for byte. A mismatch rejects that statement. Read-only transactions ignore the HELLO default and accept no explicit tag.
