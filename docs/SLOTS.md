# Resume with a durable slot

A durable slot retains change history across disconnects and checkpoints.
Create one before producing changes and store each applied position with your consumer output.
Read the [change feed](CHANGE_FEED.md) first for positions and event types.

Run this inside the [first write and read](../README.md#first-write-and-read) example's `try` block, after creating `world_js`:

```ts docs-check
await client.createSlot("world_js", "consumer");
const watch = await client.watchResumable("world_js", { slot: "consumer" });
try {
  await client.setBlock(1, 0, { id: 8, light: 10 });
  while (true) {
    const next = await watch.next();
    if (next.done) throw new Error("watch ended before a change");
    if (next.value.kind !== "change" && next.value.kind !== "resync") continue;
    if (next.value.kind === "resync") throw new Error("rebuild state before continuing");
    console.log(next.value.blocks[0].after);
    // Persist consumer output and next.value.position together before ACK.
    await watch.ack(next.value.position);
    break;
  }
} finally {
  await watch.close();
}
console.log((await client.listSlots("world_js"))[0].lost);
await client.dropSlot("world_js", "consumer");
```

```output
{ id: 8, light: 10 }
false
```

## Acknowledgments

`listSlots(table?, prefix?)` returns `{ table, name, epoch, acked, revision, lagRevisions, retainedBytes, attached, peer, lastAckMs, lost, filters, lostReason, owner, partitions }`. `prefix` lists slots whose names start with it.
`revision` is the durable revision recorded for the table's slots, `lagRevisions` how far `acked` is below it, and `attached` is true while a watch holds the slot.
`peer` is the active watch's address and port, or null when hidden or inactive. `lastAckMs` is the bigint number of milliseconds since that watch's last accepted ACK, or null before its first ACK or while inactive.
`filters` contains `area`, `areas`, `columns`, aligned stable `columnIds`, `noBefore`, `chunks` and `channels`. `areas` lists every inclusive area and is null when the slot has no area filter. `area` contains the bounds only for a single-area slot. `channels` lists the persisted channel names and is null when the slot has no channel filter. Older servers can omit `areas`, `channels`, `peer` and `lastAckMs`.
Area coordinates and column IDs are bigint; a dropped column keeps its ID with a null display name.
`lostReason` is null for live slots; known loss reasons are `retention_limit` and `schema_filter`.
`owner` is shown to that user, to users with MANAGES USERS and to everyone on a server started with `--auth none`, and is null otherwise.

`acked` and `retainedBytes` are `bigint`.
`ChunkWatch.ack(revision)` accepts a uint64 revision through the starting position or last application-delivered change, chunks or progress event. `ChunkResumableWatch.ack(position)` also checks the epoch.
Fully parsed but queued events cannot advance this bound.
Schema, resync, catalog and unknown pushes do not advance it.
The promise resolves when the write to the socket completes. The server accepts and publishes ACKs asynchronously. A refused ACK, including `RATE_LIMITED`, rejects a subsequent `next()` with command `ACK`. You can continue reading afterward.

Persist consumer output and its position atomically before acknowledging.
After disconnects, resume from that stored position.
`after` does not acknowledge history.
Acknowledging alone cannot make external output atomic.

`close()` sends `UNWATCH`, waits for acknowledgment and persists accepted slot acknowledgments.
It discards queued acknowledgment rejections while closing.
If the connection drops after an ACK was requested and before UNWATCH confirms, `close()` rejects. A resumable watch can still reconnect from the saved slot position and reissue the ACK before closing.
If the server sends an indistinguishable ACK or UNWATCH rate-limit refusal and never confirms UNWATCH, `close()` fails at the command timeout.
Breaking out of `for await` also closes the watch.
After a crash, skip changes you already applied using your stored position.

`watchResumable(table, { slot })` inherits the slot's filters and uses its server position on every reattach. An explicit `after` or `takeover` applies to the first attach only. `ack(position)` marks the position as applied for that iterator and sends an ACK. If the server replays through that position before the ACK is saved, the iterator skips the covered mutations and resends the requested ACK once the replay makes it eligible. For a merged CHUNKS push it keeps the chunk versions above the applied position. Changes the application has yet to acknowledge can replay. Use the position saved with your output when starting a new iterator after a process restart.

If reattachment finds a different table epoch, `next()` rejects with `ChunkProtocolError` before changes or ACKs can reach the replacement stream. Identify the intended table and slot, rebuild your state as needed, and open a new watch.

## Filters and deadlines

Pass `area`, `columns`, `noBefore` and `chunks` when creating a slot to persist its filters. Choose one of `area`, `area3D`, `areas` or `areas3D` for inclusive chunk bounds.
A slot watch inherits omitted filters; explicit filters must match the persisted canonical identity.
`ifNotExists` checks that identity instead of silently replacing filters.
`owner` names the user the slot belongs to; it defaults to the user creating it, and the user need not exist yet.
Under `--auth none`, a slot created without `owner` records none.
`ifNotExists` with a different `owner` fails with `INVALID_ARGUMENT` and `reason=slot_filters`.
Watching a slot you do not own also requires ADMIN on `*`.
`takeover: true` closes the previous owner's connection.
Taking over your own connection requires READ; taking over another user's connection also requires ADMIN on `*`.

`ackTimeoutMs` requires a slot and positive milliseconds; omission disables the watch deadline.
The deadline starts after the first unacknowledged change or chunks frame finishes writing.
Later mutations do not reset it; progress does not start or extend it.
Acknowledging covered mutations leaves the oldest remaining mutation as the deadline basis.
Expiry closes the owning connection with TIMEOUT and `reason=ack_timeout`.

## Share a slot across consumers

```ts docs-check
await client.createSlot("world_js", "workers", { partitions: 4 });
const workerWatch = await client.watchResumable("world_js", { slot: "workers", partitions: [0, 2] });
try {
  const [slot] = await client.listSlots("world_js", "workers");
  console.log("attached", slot.partitions?.filter(({ attached }) => attached).map(({ partition }) => partition).join(", "));
} finally {
  await workerWatch.close();
  await client.dropSlot("world_js", "workers");
}
```

```output
attached 0, 2
```

Create a slot with 1 through 256 partitions, then select a distinct set of zero-based partition numbers on each watch. Omitting the list holds every partition. Each watch sees only its partitions' chunks, and ACK advances all partitions it holds. A commit can reach several watches at the same revision with different chunks.

`listSlots` returns one `{ partition, acked, attached, peer, lastAckMs }` entry per partition, including partition 0 on an unpartitioned slot. The slot-level `acked` is the lowest written position. A resumable watch keeps the same selected partitions on reconnect. A slow partition can keep the slot's retained history from advancing.

## Join a slot member group

Create a slot with at least two partitions. Each worker supplies a distinct member name and the same positive acknowledgment timeout on every join. The server selects the partitions. `watch.assignment` reports the sorted partition numbers and the opaque `generation` for that watch. Calls to `ack(revision)` send that generation automatically.

Use your application's `saveOutputAndPosition` to persist each eligible event's output and position before acknowledging it.

```ts
import { ChunkSlotAckUnconfirmedError, ChunkSlotRebalancedError } from "@chunkdb/client";

const watch = await client.watchSlotMember("world_js", "workers", "worker_a", { ackTimeoutMs: 30000 });
try {
  for await (const event of watch) {
    if (event.kind === "rebalance") {
      console.log("Saved position", event.position);
      continue;
    }
    if (event.kind !== "change" && event.kind !== "chunks" && event.kind !== "progress") continue;
    await saveOutputAndPosition(event);
    try {
      await watch.ack(event.position.revision);
    } catch (error) {
      if (!(error instanceof ChunkSlotRebalancedError)) throw error;
      // Continue reading so the iterator can deliver the rebalance.
    }
  }
} finally {
  try {
    await watch.close();
  } catch (error) {
    if (!(error instanceof ChunkSlotAckUnconfirmedError)) throw error;
    console.log("ACK may replay", error.requestedRevision, error.position);
  }
}
```

A `rebalance` event ends the old assignment and reports the lowest saved position of its partitions. A change can already be buffered when the rebalance arrives. An ACK fenced by the rebalance rejects with `ChunkSlotRebalancedError`, whose `position` gives the saved position. Continue reading to receive the terminal event. If that saved position is below a requested ACK, `close()` rejects with `ChunkSlotAckUnconfirmedError` even after you read the event. Its `requestedRevision` and `position` identify what may replay. Rejoin with the same member name and timeout for a fresh assignment. A server rejection of an already sent ACK can still surface through `next()`. A lost connection can reserve its assignment for the ACK timeout. See [server member groups](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/feed/member-groups.md).

## If it fails

| Error | What you do |
|---|---|
| `SLOT_BUSY` | Release the other watcher, or use authorized `takeover: true`. |
| `SLOT_LOST` | Rebuild consumer state, drop the lost slot and recreate it before consuming new changes. |
| Rejected acknowledgment | Handle `ChunkServerError` from `next()` with `command === "ACK"`, then call `next()` again. |

Rebuilding consumer state does not clear a slot's persistent lost flag.
Creating and dropping slots requires `ADMIN`; watching requires `READ`.
See the [server resume guide](https://github.com/chunkdb/chunkdb/blob/main/docs/FEED_RESUME.md) for rebuilding state.
