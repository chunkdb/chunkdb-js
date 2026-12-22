# @chunkdb/client

[![npm](https://img.shields.io/npm/v/%40chunkdb%2Fclient)](https://www.npmjs.com/package/@chunkdb/client)

Node.js and TypeScript client for [chunkdb](https://github.com/chunkdb/chunkdb), a database for grids of typed blocks.
Requires Node.js 20 or newer and a chunkdb server that speaks protocol 3.

## Install

Install the client and the TypeScript runner used in the example.

```sh
npm install @chunkdb/client
npm install --save-dev tsx
```

## First write and read

Start a fresh server with step 1 of the [server quick start](https://github.com/chunkdb/chunkdb/blob/main/docs/QUICK_START.md#1-start-the-server). Use its generated administrator password and set `world_js` as the table in `CHUNKDB_URI`.

```sh
export CHUNKDB_PASSWORD=$(docker logs chunkdb-quickstart 2>/dev/null | sed -n 's/^Generated password: //p')
export CHUNKDB_URI="chunk://admin:$CHUNKDB_PASSWORD@127.0.0.1:4242/world_js"
```

If you supply your own password, percent-encode reserved characters in the URI.
Save the example as `first.mts` and run `npx tsx first.mts`.

```ts docs-check
import { connectUri } from "@chunkdb/client";

const client = await connectUri(process.env.CHUNKDB_URI!);
try {
  await client.migrate([{
    name: "world_js_table",
    statement: "CREATE TABLE world_js (id u16, light u4 DEFAULT 15) CHUNK 16 x 16",
  }]);
  await client.setBlock(10, 4, { id: 23 });
  console.log(await client.getBlock(10, 4));
  console.log(await client.getBlock(11, 4));
} finally {
  await client.close();
}
```

```output
{ id: 23, light: 15 }
null
```

On a second run, the server skips the recorded migration and the example prints the same output.

## Blocks, chunks and tables

A block is one grid cell with named, typed columns. A chunk groups a fixed box of blocks. An area selects chunks.
A URI path such as `/world_js` supplies the default table. Set `table` in the connection options to choose another default. With a single address, you can also override it per call. With [primary discovery](https://github.com/chunkdb/chunkdb-js/blob/main/docs/CONNECTIONS.md#find-a-primary), use a separate client or pool for each table. A [managed group](#managed-replication-groups) serves every table through one client.

## Find blocks by value

Use `createIndex(table, name, column)` for a fixed-width block column with a key of at most 256 bytes. For text or bytes, pass `{ prefix: 16 }` as the fourth argument to index up to the first 16 bytes. Prefix lengths are integers from 1 through 256.

`getBlocksByValue` requires a usable index or `{ allowScan: true }`, which sends `ALLOW SCAN`. Keep it enabled on every page of a scan. An indexed cursor needs the same usable index plan. If a transactional lookup reaches its index candidate budget, `allowScan: true` lets it continue as a scan. If the table is replaced or its block schema changes, omit `after` to restart.

For `getBlocksInRange` and `getBlocksInRangeUnpaged` with a `where` filter, scan permission is required when `client.serverInfo()?.options?.block_value_lookup === true`, the rectangle spans more than 16 chunk cells, and no usable index plan can serve the page. Set `helloOptions: { block_value_lookup: true }` to request this behavior. Smaller rectangles and default connections can scan without the flag. [Index and lookup guide](https://github.com/chunkdb/chunkdb-js/blob/main/docs/INDEXES.md)

## Managed replication groups

Pass `managedGroup: {}` to `connect`, `connectUri` or `connectPool` to use one to eight addresses as seeds for a whole group. Use a `chunks://` URI with a SCRAM login, trusted TLS certificates and MONITOR or ADMIN on `*`. The client discovers members with `SHOW REPLICATION GROUP` and routes writes to the serving leader.

Reads default to the leader. Use `managedGroup: { readPreference: "any" }` to read from a bootstrapped group without elections. Reads from another member can lag. A group can still fence table writes even when it has a leader. If a member refuses a single write because it does not lead, the client finds the leader and tries once more. It never repeats a write whose outcome is unknown.

[Read preferences and reconnect behavior](https://github.com/chunkdb/chunkdb-js/blob/main/docs/CONNECTIONS.md#managed-replication-groups) · [Group example](https://github.com/chunkdb/chunkdb-js/blob/main/examples/managed-group.ts)

## Guides and reference

- [Connections and errors](https://github.com/chunkdb/chunkdb-js/blob/main/docs/CONNECTIONS.md) covers login, TLS, pools and [pipelining](https://github.com/chunkdb/chunkdb-js/blob/main/docs/CONNECTIONS.md#pipelining).
- [Tables](https://github.com/chunkdb/chunkdb-js/blob/main/docs/TABLES.md) and [migrations](https://github.com/chunkdb/chunkdb-js/blob/main/docs/MIGRATIONS.md).
- [Values, chunks and areas](https://github.com/chunkdb/chunkdb-js/blob/main/docs/VALUES.md), [typed rows](https://github.com/chunkdb/chunkdb-js/blob/main/docs/VALUES.md#typed-rows) and [aggregates](https://github.com/chunkdb/chunkdb-js/blob/main/docs/AGGREGATES.md).
- [Transactions](https://github.com/chunkdb/chunkdb-js/blob/main/docs/TRANSACTIONS.md) and [users](https://github.com/chunkdb/chunkdb-js/blob/main/docs/USERS.md).
- [Change feed](https://github.com/chunkdb/chunkdb-js/blob/main/docs/CHANGE_FEED.md), [durable slots](https://github.com/chunkdb/chunkdb-js/blob/main/docs/SLOTS.md) and [backup](https://github.com/chunkdb/chunkdb-js/blob/main/docs/BACKUP.md).
- [API reference](https://github.com/chunkdb/chunkdb-js/blob/main/docs/API.md) and [server compatibility](https://github.com/chunkdb/chunkdb/blob/main/docs/COMPATIBILITY.md).
