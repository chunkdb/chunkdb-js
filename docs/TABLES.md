# Tables

A table defines the columns and chunk dimensions for its blocks.
A block is one grid cell; a chunk groups a fixed box of blocks.
A fresh server starts with no tables.
Create a table before reading or writing its blocks.

Run this inside the [first write and read](../README.md#first-write-and-read) example's `try` block.
Column names use lowercase letters, digits and underscores and start with a letter or underscore.
The server limits column names to 63 bytes and table names to 64 bytes.

Table names start with a lowercase letter.

Reserved Windows device names are forbidden: `con`, `prn`, `aux`, `nul`, `com0`–`com9` and `lpt0`–`lpt9`; so is `catalog`, which WATCH CATALOG reserves.
The `table` option on data methods overrides the default table selected at connection time.

```ts docs-check
await client.createTable("land", {
  columns: [{ name: "id", type: "u16" }],
  chunk: { width: 32, height: 32 },
  large: { width: 8, height: 8 },
  options: { durabilityMode: "fsync-wal" },
});
await client.alterTable("land", { kind: "addColumn", column: { name: "depth", type: "i8", nullable: true } });
await client.alterTable("land", { kind: "alterColumnType", column: "depth", type: "i4", using: "clamp" });
await client.alterTable("land", { kind: "renameColumn", column: "depth", to: "level" });
console.log((await client.describe("land")).columns.map(({ name }) => name));
await client.alterTable("land", { kind: "dropColumn", column: "level" });
await client.alterTable("land", { kind: "setOption", option: "checkpointUpdates", value: 64 });
await client.dropTable("land");
```

```output
[ 'id', 'level' ]
```

Columns support `nullable`, `required` and typed `default` values.
`chunk.depth` and `large.depth` select a three-axis geometry; both geometry domains must have matching arity.
`chunkColumns` declares a separate typed metadata row per chunk, with independent stable column IDs and names.
Use the `addChunkColumn`, `dropChunkColumn` and `renameChunkColumn` alteration kinds for that domain.
A type change without `using` refuses narrowing that loses existing values.
Use `clamp`, `default` or `truncate` where the server permits them.
`setDefault`, `dropDefault`, `setNullable` and `setRequired` change a column's attributes; `addCheck` and `dropCheck` add and drop CHECK constraints (the condition is CQL text: never build it from untrusted input), which `describe()` lists in `checks`, and a write that breaks one rejects with `ChunkCheckFailedError`; `renameTable` renames the table and moves its specific grants.
See [server tables reference](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/tables/alter-columns.md) for conversions and schema constraints.

| Option | Values |
|---|---|
| `durabilityMode` | `"relaxed"`, `"fsync-wal"`, `"fsync-checkpoint"` |
| `checkpointUpdates` | update count |
| `checkpointWalBytes` | WAL byte threshold |
| `walGroupCommitUpdates` | group size |
| `checkpointCompression` | `"none"`, `"zrle"` |
| `varMaxChunkBytes` | combined encoded block and chunk-metadata variable-value byte budget per chunk |
| `feedBufferBytes` | positive byte budget for the table's in-memory feed; server default 64 MiB |
| `slotMaxBytes` | positive uint64 byte budget for durable slots, default 1 GiB. Use a bigint above `Number.MAX_SAFE_INTEGER`. Above that limit, `describe` returns the budget in `slotMaxBytesExact`, and reading `slotMaxBytes` throws. |
| `maxDiskBytes` | file byte limit for the table, as a safe integer or bigint. Zero removes it. |
| `expireColumn` | name of the u64 block column holding expiry times in Unix milliseconds. An empty string disables expiry. |

`describe` reports effective feed and slot limits, plus `maxDiskBytes` as bigint and `expireColumn` when set.
Omitted options use the server's configured defaults.

Use `{ name: "updated", type: "u64", defaultCommitTime: true }` to stamp the last modifying commit time in a block column. For an existing column, use `{ kind: "setCommitTimeDefault", column: "updated" }` with `alterTable`. DESCRIBE and watch schemas mark these columns with `defaultCommitTime: true`.
On a primary table, the server sweeps blocks whose expiry column holds a positive time at or before now. The change feed attributes those deletes to `@expire`.

Use [secondary indexes](INDEXES.md) for reads by block value.

To create a follower, pass the primary's epoch as `follower` in the table definition. The login needs ADMIN on the destination table and REPLICATION on `*`. The destination server needs `feed_slots` enabled. `describe().options.follower` is true on followers. See [watch replication](CHANGE_FEED.md#watch-replication) for applying commits.

`listTables()` lists tables visible to you.
`swapTables(first, second)` exchanges two table names; `recoverTable(name)` serves a fenced table again.
Dropping a table removes its specific grants. SWAP TABLES, RENAME TO, RESTORE TABLE and PROMOTE TABLE can invalidate previously read chunk versions even when the statement fails. Read the chunk again before retrying a conditional write.
`tableStats(name)` returns the epoch, completed revision, dimensions, retained tombstones, retained-deletion floor and counts of chunks, loaded chunks, files, slots and watches. `cacheBytes`, `historyBytes` and `feedBytes` track memory. `openTransactions` counts transactions using the table. The disk listing reports `diskBytes`, `imageBytes`, `walBytes`, `archiveBytes` and `indexBytes`. `presentBlocks` counts occupied positions, including positions with zero or NULL values. `walArchiveBytes` counts sealed WALs at the continuous archive destination or in local command staging. It is null when disabled or unavailable, as indicated by `walArchiveState`. File listing cost grows with the number of files. Counts and bytes are bigint. See the [server table stats reference](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/chunks/table-stats.md).

## Guards and checks

Use `ifNotExists: true` on a table definition or on an `addColumn` or `addChunkColumn` change. Use `ifExists: true` with `dropTable` or with a drop-column or drop-check change. Leaving out `chunk` in a table definition uses the server's default geometry.

Set `checks: [{ name: "positive", condition: "height >= 0" }]` on a table definition, or set `checks` on a block column for inline CHECK clauses. Leave out a check's `name` to let the server name it. Set `options.expireColumn` to null or the empty string to clear an expiry column. When a table is fenced, `describe()` reports its `fenced` reason.

## Promote a follower

Fence the former primary against writes and stop incoming replication before promoting a follower. Open a connection directly to the follower using one address and run `promoteTable(table)` with table ADMIN. The server needs the `table_lineage` feature, exclusive writer access and space for a private copy of the table.

Try promotion on the fresh [quick-start server](../README.md#first-write-and-read) as `admin`. The example grants `admin` REPLICATION so it can create an empty follower with a sample source epoch.

```ts docs-check
await client.grant("REPLICATION", "*", "admin");
const sourceEpoch = "0123456789abcdef0123456789abcdef";
await client.createTable("world_follower", {
  columns: [{ name: "id", type: "u16" }],
  chunk: { width: 16, height: 16 },
  follower: sourceEpoch,
});
const { epoch, parentEpoch, forkRevision } = await client.promoteTable("world_follower");
console.log("source epoch recorded", parentEpoch === sourceEpoch);
console.log("new epoch assigned", epoch !== sourceEpoch);
console.log("fork revision", forkRevision);
await client.dropTable("world_follower");
```

```output
source epoch recorded true
new epoch assigned true
fork revision 0n
```

The reply also includes the unchanged table name. Read fresh conditional-write versions and establish new slot positions before consuming from the replacement. If promotion raises `OUTCOME_UNKNOWN` with `stage=table_promotion`, recover the table or restart the server, then inspect its role and epoch before retrying. See the [server promotion procedure](https://github.com/chunkdb/chunkdb/blob/main/docs/REPLICATION.md#promote-a-follower).
`compactTombstones(name, before)` forgets retained deletions below a revision and returns the new floor.
`describe(table?)` returns their schema, geometry and options.
Schema changes require `ADMIN`; [users](USERS.md) explains table rights.
For repeatable application startup, use [named migrations](MIGRATIONS.md) rather than swallowing `TABLE_EXISTS`.
