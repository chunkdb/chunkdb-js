# Subscribe to an area

`client.subscribeArea(table, options)` loads the chunks of an area and then reports the changes to them.
The subscription keeps the chunks in a cache that follows the server. The area can move.
You need READ on the table. The pool has the same method.

Run this inside the [first write and read](../README.md#first-write-and-read) example's `try` block, after creating `world_js`:

```ts docs-check
await client.setBlock(0, 0, { id: 1, light: 3 });
const world = await client.subscribeArea("world_js", { area: { cx0: 0, cy0: 0, cx1: 3, cy1: 3 } });
try {
  console.log("chunks:", world.size);
  await client.setBlock(0, 0, { id: 7, light: 9 });
  for await (const event of world) {
    if (event.kind !== "change") continue;
    console.log("id:", event.chunks[0].chunk?.decode().columns.id[0]);
    break;
  }
} finally {
  await world.close();
}
```

```output
chunks: 1
id: 7
```

The promise resolves when the area is loaded. `chunks()` then iterates over the present chunks, and `get(cx, cy)` or `get(cx, cy, cz)` returns one of them. No change is missing or repeated between the loaded chunks and the first event. Changes that happen during a load are part of the loaded chunks: a chunk that changes several times has its newest state.

Give the area as `area` or `areas` for two axes, and as `area3D` or `areas3D` for three. Bounds are inclusive chunk coordinates, with up to 64 areas. `columns` limits the block columns. An `AbortSignal` in `signal` ends the call while the area is loading.

## Read the events

Read events in a `for await` loop or with `next()`. The cache has the state after the last event that you received. The subscription works while `next()` waits, so keep reading.

| Event | Meaning |
| --- | --- |
| `change` | Commits changed the listed chunks. `chunk` is null when the chunk has no data any more. `commitTimeMs`, `user`, `tag` and `txn` describe the commit. |
| `move` | The subscription covers `areas` now. The `released` chunks left the cache. |
| `load` | These chunks came into the area. `complete` is true when no chunk remains to be loaded. |
| `reset` | The cache is empty and loads again, for the given `reason`. `load` events follow. |
| `progress` | The feed passed this position without a change to a cached chunk. |

Each chunk has its `version`, its encoded `form` and `decode()`, which returns a [`ChunkState`](VALUES.md) with the blocks and chunk columns. An earlier chunk object keeps its version after a change.
A reader that falls behind can receive several commits as one `change` with the newest state of each chunk. A commit with a tag, and one that wrote several tables, has its own event.
Messages from `publish` are not part of a subscription. Use a [watch](CHANGE_FEED.md) for them.

`position` is the table epoch and the last revision that the feed passed. `consistent` is true when the cached chunks equal the area on the server at `position`. After a load it can be false until the feed passes the loaded chunks, about a second at the default server settings.

## Move the area

`world.move({ area })` returns at once. A `move` event reports the chunks that left, and `load` events bring the new ones. Chunks inside both areas stay and are not read again. Only the last of several quick calls counts. You can call `move` at any time, also while chunks are loading. A move to the current areas changes nothing.

The last move always gives a `move` event. The events come in the order in which the cache changes. If a reconnect applies the move and has to load the area again, `move` comes first and `reset` second. A `resync` or `schema` reset that the server sent before it switched the areas comes before the `move`.

## Follow a moving player

Use the same installation and `CHUNKDB_URI` as in [First write and read](../README.md#first-write-and-read). Save [the example](../examples/moving-player.ts) as `player.mts` and run `npx tsx player.mts`. The player sees the chunks around its own, another player changes one of them, and the first player walks on.

```output
player at 24 0 sees 3 chunks
chunk 2 0 changed: tile 9
chunk 0 0 left
chunk 3 0 loaded
player at 40 0 sees 3 chunks
```

## Resets and lost connections

After a lost connection the subscription continues from its last position if the server still has the changes. Otherwise it loads the area again and reports a `reset`.

| `reason` | Cause |
| --- | --- |
| `resync` | The server cannot send the missed changes: its history expired, or this reader was too slow. |
| `epoch` | The name now belongs to another table, for example after a restore or a swap. |
| `schema` | The columns of the table changed. |
| `server` | The connection reached another server or another member of a group. |

`maxReconnectAttempts` (default 8), `initialReconnectDelayMs` (default 50) and `maxReconnectDelayMs` (default 2000) work as for [`watchResumable`](CHANGE_FEED.md#resume). An error from `next()` is final. DROP TABLE and the loss of READ end the subscription this way.

## Memory

`maxCacheBytes` (default 256 MiB) bounds the encoded chunks in the cache, counted with 256 bytes more for each chunk. `cacheBytes` shows the current use. If the area does not fit, `subscribeArea` or `next()` fails with `ChunkAreaCacheError`. Choose the limit for the largest area that you move to. Changes that arrive during a load count too. If only they exceed the limit, the page is read again.

The limit does not count the page that is being read, up to 64 pushes that wait until you read the next event, and what `decode()` returns.

`pageSize` (default 256, at most 1024) is the number of chunks for each request while loading.

## Connections

A subscription holds one connection for the watch and opens a second one while it loads. Both must reach the same server, because positions of two servers do not compare. Connect to the server directly and not through a balancer that spreads connections. If the pages and the watch come from different servers, the subscription starts again and then fails with `ChunkProtocolError`.

With [managed groups](CONNECTIONS.md#managed-replication-groups) the subscription opens on the leader and reads its pages from that member only. After a change of the leader it loads the area from the new one and reports a `reset` with `server`.
The server must run with write access and advertise `scan_area`, `watch_area_replace` and `feed_progress`.
