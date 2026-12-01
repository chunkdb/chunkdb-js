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

## Guarantees and limits

The transaction handle exposes `describe(table?)` at the snapshot revision. In a read-only transaction, use `tx.scanChunksWithOptions`, `tx.scanChunks2D` or `tx.scanChunks3D` without `since` to page through the snapshot. `tx.setBlockReturning`, `tx.deleteBlockReturning`, and their 3D variants observe the transaction's private values. A staged change has a null version until COMMIT.

- The first executable statement captures a snapshot of the tables you can read. Reads use that snapshot and see the transaction's own writes.
- The first staged write selects the write table. A write to another table returns `INVALID_ARGUMENT` and leaves earlier writes staged.
- Methods accept `table`, but never `ifVersion`.
- You can use block, chunk and area methods, including raw forms.
- Scans and schema changes run outside transactions.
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
| Disconnect | The attempt rolls back unless commit already reached the server. | Check application state before repeating a possibly committed write. |

`retries` allows 5 additional attempts by default.
`{ readOnly: true }` sends `BEGIN READ ONLY`. The transaction reads one snapshot without a read set, and the server refuses writes. Duration, history pressure or table changes can still cause `CONFLICT`. The helper reruns the callback within the configured retry limit.
A failure after sending `COMMIT` reports an unknown outcome: the error's `retryClass` is `"unknown_outcome"`.
See [server transaction limits](https://github.com/chunkdb/chunkdb/blob/main/docs/TRANSACTIONS.md#limits) and [transaction errors](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/transactions/errors.md).

## Tag a transaction

Pass `{ tag: Buffer.from("transfer") }` as the second argument to `transaction` to attach one tag to the commit. The tag can contain up to 256 bytes. Without an explicit tag, a read-write transaction captures the HELLO default at BEGIN. If you supply a tag on an individual write inside the transaction, it must match the transaction's tag byte for byte. A mismatch rejects that statement. Read-only transactions ignore the HELLO default and accept no explicit tag.
