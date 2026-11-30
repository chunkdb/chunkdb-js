# Apply named setup steps

A migration is a named unit of schema or permissions changes that the server records once.
Run the same ordered list at application startup before serving requests.
Run these snippets inside the [first write and read](../README.md#first-write-and-read) example's `try` block:

```ts docs-check
const steps = [
  { name: "realm_table", statement: "CREATE TABLE realm (id u16) CHUNK 16 x 16" },
  { name: "realm_label", statement: "ALTER TABLE realm ADD COLUMN label text(64) NULL" },
];
console.log(JSON.stringify(await client.migrate(steps)));
console.log(JSON.stringify(await client.migrate(steps)));
```

```output
[{"name":"realm_table","status":"applied"},{"name":"realm_label","status":"applied"}]
[{"name":"realm_table","status":"skipped"},{"name":"realm_label","status":"skipped"}]
```

## Keep steps repeatable

- Keep applied names and statement text unchanged. Add new units for later changes.
- Names match `[a-z_][a-z0-9_]*` and contain at most 63 bytes.
- Statements are single lines without parameters.
- Supported statements are `CREATE TABLE`, `ALTER TABLE`, `DROP TABLE`, `GRANT`, `REVOKE`, `CREATE SLOT` and `DROP SLOT`.

Put up to 64 semicolon-separated steps in one entry's `statement` to apply them as one unit. The steps must use one table or, for grant-only units, one grant target. Each step sees the preceding changes in that unit.

The helper trims outer spaces and tabs.
Case and interior spaces remain part of statement identity.
The server records the exact statement, applying user and time, including concurrent application starts.

## If it fails

Import `ChunkMigrationError` alongside `connectUri` for this example:

```ts docs-check
try {
  await client.migrate([{ name: "realm_table", statement: "CREATE TABLE other (id u16) CHUNK 16 x 16" }]);
} catch (error) {
  if (!(error instanceof ChunkMigrationError)) throw error;
  console.log(error.migration.name, error.index, error.code);
}
console.log((await client.execute("SHOW MIGRATIONS")).type);
```

```output
realm_table 0 MIGRATION_MISMATCH
array
```

| Failure | What you do |
|---|---|
| `ChunkMigrationError` | Inspect `migration`, zero-based `index`, earlier `results` and `cause`. |
| Lost reply | Retry the same named list when the server is available. |
| Permission failure | Restore the inner statement's rights before retrying. |

Each entry is submitted separately and earlier units stay applied if a later unit fails. Run migrations outside a transaction.
Every retry needs the rights for every step, even when the unit would skip.
`listMigrations()` returns one record per visible unit, in application order. Its `statement` is the full recorded text, `outcome` is `"applied"`, and `steps` holds the individual statements in order. The server can send null when it cannot parse a recorded statement. Older servers omit `outcome` and `steps`.
The `user` field is null without `MANAGES USERS`.

The pool has no `migrate` method.
Use `pool.withClient((client) => client.migrate(steps), { schemaChanges: true })`. This lease drains earlier pool operations and invalidates the pool's cached schemas before other operations resume.
See the [server migrations reference](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/migrations/migrate.md) for limits and recovery.
