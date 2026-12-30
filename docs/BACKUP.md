# Copy server data

`backup` copies every table on the server, and `restoreTable` restores one table from a copy.
The copy stays on the server's machine.
The server must have `--backup-dir` configured, and the login needs `BACKUP` or `MANAGES USERS` when authentication is enabled.

Run this inside the [first write and read](../README.md#first-write-and-read) example's `try` block, with an administrator login:

```ts docs-check
const backup = await client.backup("world_snapshot");
const cut = backup.cuts.find(({ table }) => table === "world_js");
const copy = await client.restoreTable("world_js", "world_snapshot", { as: "world_js_copy" });
console.log(copy.table, copy.parentEpoch === cut?.epoch, copy.forkRevision === cut?.revision);
```

```output
world_js_copy true true
```

## Destinations

Choose a new destination name for each copy.
The destination must be absent or empty.
Use a relative name under `--backup-dir` with `/` separators, no absolute paths, backslashes or `..` components.
The result contains `tables`, `files`, `bytes` and `cuts`.
On a member of a [replication group](CONNECTIONS.md#managed-replication-groups) it also has `replication` with `groupId`, `memberId`, `term` and `index`: the last log entry that the backup holds.
Compare it with `commitIndex` of `showReplicationGroup()` on the leader to see how old the copy is.
With `managedGroup`, `backup` runs on the leader. Connect directly to a follower to back it up instead.

A revision orders committed changes; an epoch identifies the table across dropping and recreating it.
Each cut identifies a table's epoch and revision.
The copy holds a per-table revision cut, preserves migration history, and restores with new data-directory and table identities.
Concurrent backups return `BUSY`.

After a lost reply, check the destination before deciding whether the copy succeeded.

## Download a backup

Use a recent `chunk-cli` with a login that has BACKUP or MANAGES USERS to download and validate the backup.

```sh
chunk-cli --uri "$CHUNKDB_URI" backup --stream snapshot.ckstream
```

A raw protocol reader can also run the transfer on a dedicated TCP or TLS connection. Authenticate with HELLO 3 and AUTH if the server requires SCRAM. The login needs BACKUP or MANAGES USERS. Send the single line `BACKUP STREAM\r\n` and wait for the complete stream before sending another request. The usual `execute` method handles one reply per statement and rejects BACKUP STREAM.

An admission error arrives before the start marker. After `+BACKUP STREAM`, read bulk frames of up to 65,408 payload bytes. Append each nonempty payload to a private file in order. An empty bulk frame terminates the transfer. Discard an interrupted transfer. Validate the resulting file with the server's stream-container tools before using it as a backup. The offline restore tool validates a stream while restoring it to a new data directory.

```sh
chunkdb_restore snapshot.ckstream /path/to/new-data-directory
```

For framing, greeting and temporary disk-space requirements, see the [backup stream protocol](https://github.com/chunkdb/chunkdb/blob/main/docs/protocol/backup-stream.md), [server backup guide](https://github.com/chunkdb/chunkdb/blob/main/docs/BACKUP.md#download-a-backup), and [CLI backup guide](https://github.com/chunkdb/chunk-cli/blob/main/docs/BACKUP.md#save-a-remote-backup).

## Check a table

`checkTable(table, selector?)` checks the images and WAL files of a serving table. It requires ADMIN on the table or MONITOR. Omit the selector to check every chunk with files, or pass a chunk tuple, a box, or a radius with an optional `within`, in chunk coordinates.

```ts docs-check
await client.setBlock(0, 0, { id: 7 }, { table: "world_js" });
await client.flushWal();
const { chunks, damaged } = await client.checkTable("world_js", { chunk: [0, 0] });
console.log("checked", chunks.toString(), "damaged", damaged.length);
```

```output
checked 1 damaged 0
```

Each damaged entry includes exact bigint `chunk` coordinates, the file, diagnostic `code` and `detail`. Use `backup("world_salvage", { skipDamaged: true })` to make a copy with the damaged chunks omitted. The backup reports those chunks in `skipped` with their table names. Restoring that backup leaves those chunks absent.

## Monitor WAL archiving

When the server runs with `--archive-dir` or `--archive-command`, `showStatus()` includes `archive` with its mode (`"dir"` or `"command"`), `lastSealMs`, the latest pass's `error` (null after a successful pass), `stagedBytes` awaiting shipment and the last seal revision for each listed table. Each archived table also reports `timeBoundMs` when supplied by the server. A positive value certifies commit times strictly below that Unix millisecond. Zero means the seal certifies the revision only. `lastTxn` is the last transaction ID at that seal, or 0 before the first transaction. Every listed table has all commits through it. Timestamps, byte counts, revisions and transaction IDs are bigint.

Request IDs and transactions over several tables work while archiving is on. The server controls the seal interval with `--archive-interval-ms` and pruning with `--archive-retention-ms`.

## Restore

`restoreTable(table, backup, { as?, allowSplit? })` creates a new table from a completed copy and returns its `table`, `epoch`, `parentEpoch`, `forkRevision`, `files` and `bytes`.
A table that holds only its part of a [transaction over several tables](TRANSACTIONS.md#write-several-tables) is refused with `reason` `split_transactions`. Pass `allowSplit: true` to restore it anyway. The result then lists the transaction IDs as `splitTransactions`.
It never replaces a table; use `swapTables` to put the restored table under the live name.
It needs `MANAGES USERS`, ADMIN on `*`, or `BACKUP` and ADMIN on the new name.

Offline directory restore and verification run on the server host using `chunkdb_restore <backup> <destination>` and `chunkdb_verify --data-dir <backup>`. With a continuous WAL archive, the offline restore accepts `--until-revision` or `--until-time`. See the [server archive restore reference](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/server/archive-restore.md).
A restored slot keeps its name but starts at the restored cut in the new epoch, so consumers must resynchronize.
See the [server backup guide](https://github.com/chunkdb/chunkdb/blob/main/docs/BACKUP.md) for completeness guards, supported sources and restore steps.
