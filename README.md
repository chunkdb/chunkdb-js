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

## Write many blocks at once

`setArea` updates the blocks of an area or a block box in one commit, `deleteArea` deletes them, and `setChunks` replaces whole chunks. `copyArea` copies blocks to another position or table, and `moveArea` moves them.

```js
const result = await client.setArea({ blocks: [[0, 0], [31, 31]] }, { light: 15 }, { where: { text: "EXISTS AND light < $1", args: [{ column: "light", value: 15 }] } });
console.log(result.blocks, "blocks in", result.chunks, "chunks");
```

[Area writes](https://github.com/chunkdb/chunkdb-js/blob/main/docs/VALUES.md#write-an-area) · [Copy or move an area](https://github.com/chunkdb/chunkdb-js/blob/main/docs/VALUES.md#copy-or-move-an-area)

## Repeat a write safely

A lost reply leaves you unsure whether a write applied. Give the write a new random `id` and set `idRetries`: the client sends the same request again, and the server applies it once.

```js
await client.setBlock(10, 4, { id: 23 }, { id: crypto.randomUUID(), idRetries: 5 });
```

The second object holds the write options, so its `id` is the request ID and not a column. The client never repeats a write without this option. [Request IDs](https://github.com/chunkdb/chunkdb-js/blob/main/docs/TRANSACTIONS.md#repeat-after-a-lost-reply) · [Example](https://github.com/chunkdb/chunkdb-js/blob/main/examples/request-id.ts)

## Managed replication groups

Pass `managedGroup: {}` to `connect`, `connectUri` or `connectPool` to use one to eight addresses as seeds for a whole group. Use a `chunks://` URI with a SCRAM login, trusted TLS certificates and MONITOR or ADMIN on `*`. The client discovers members with `SHOW REPLICATION GROUP` and routes writes to the serving leader.

Reads default to the leader. Use `managedGroup: { readPreference: "any" }` to read from a bootstrapped group without elections. Reads from another member can lag. Set `readOwnWrites: true` to [see your own writes there](https://github.com/chunkdb/chunkdb-js/blob/main/docs/CONNECTIONS.md#read-your-own-writes). A group can still fence table writes even when it has a leader. If a member refuses a single write because it does not lead, the client finds the leader and tries once more. It repeats a write whose outcome is unknown only if you give the write an [ID](#repeat-a-write-safely).

[Read preferences and reconnect behavior](https://github.com/chunkdb/chunkdb-js/blob/main/docs/CONNECTIONS.md#managed-replication-groups) · [Group example](https://github.com/chunkdb/chunkdb-js/blob/main/examples/managed-group.ts)

## Guides and reference

- [Connections and errors](https://github.com/chunkdb/chunkdb-js/blob/main/docs/CONNECTIONS.md) covers login, TLS, pools and [pipelining](https://github.com/chunkdb/chunkdb-js/blob/main/docs/CONNECTIONS.md#pipelining).
- [Tables](https://github.com/chunkdb/chunkdb-js/blob/main/docs/TABLES.md) and [migrations](https://github.com/chunkdb/chunkdb-js/blob/main/docs/MIGRATIONS.md).
- [Values, chunks and areas](https://github.com/chunkdb/chunkdb-js/blob/main/docs/VALUES.md), [typed rows](https://github.com/chunkdb/chunkdb-js/blob/main/docs/VALUES.md#typed-rows) and [aggregates](https://github.com/chunkdb/chunkdb-js/blob/main/docs/AGGREGATES.md).
- [Transactions](https://github.com/chunkdb/chunkdb-js/blob/main/docs/TRANSACTIONS.md) and [users](https://github.com/chunkdb/chunkdb-js/blob/main/docs/USERS.md).
- [Area subscriptions](https://github.com/chunkdb/chunkdb-js/blob/main/docs/AREA_SUBSCRIPTIONS.md) load an area and follow its changes, also while it [moves with a player](https://github.com/chunkdb/chunkdb-js/blob/main/examples/moving-player.ts).
- [Change feed](https://github.com/chunkdb/chunkdb-js/blob/main/docs/CHANGE_FEED.md), [durable slots](https://github.com/chunkdb/chunkdb-js/blob/main/docs/SLOTS.md) and [backup](https://github.com/chunkdb/chunkdb-js/blob/main/docs/BACKUP.md).
- [API reference](https://github.com/chunkdb/chunkdb-js/blob/main/docs/API.md) and [server compatibility](https://github.com/chunkdb/chunkdb/blob/main/docs/COMPATIBILITY.md).
