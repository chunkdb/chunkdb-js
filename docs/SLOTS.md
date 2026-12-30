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
`lostReason` is null for live slots; known loss reasons are `retention_limit` and `schema_filter`. A watch whose slot was dropped fails with `ChunkSlotLostError` and `slotReason` `slot_dropped`.
`owner` is shown to that user, to users with MANAGES USERS and to everyone on a server started with `--auth none`, and is null otherwise.

`acked` and `retainedBytes` are `bigint`.
`ChunkWatch.ack(revision)` accepts a uint64 revision through the starting position or last application-delivered change, chunks or progress event. `ChunkResumableWatch.ack(position)` also checks the epoch.
Fully parsed but queued events cannot advance this bound.
Schema, resync, catalog and unknown pushes do not advance it.
The promise resolves when the write to the socket completes. The server accepts and publishes ACKs asynchronously. A refused ACK, including `RATE_LIMITED` or `BUSY reason=user_admission_memory`, rejects a subsequent `next()` with command `ACK`. You can continue reading afterward and retry the acknowledgment after backoff.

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

On the first manual attachment, the client checks that the slot has not advanced beyond your explicit `after`. On reconnect, it checks the initial position and the last revision you marked as applied. A changed epoch or a jump past the known position raises `ChunkProtocolError` before delivery or ACK. Identify the intended table and slot, rebuild your state as needed, and open a new watch.

With partition support, the client uses a second connection to the same endpoint for `SHOW SLOTS` during attachment. Each held partition is checked against its own starting acknowledgment and your applied position. An unexplained advance on even one partition requires a rebuild.

## Follow the leader of a group

In a [managed replication group](CONNECTIONS.md#managed-replication-groups) every member keeps the slot, and the leader delivers it. `watchResumable` with a `slot` moves to the next leader by itself after a failover, a transfer of the leadership or a lost connection. It goes on after the last ACK that the group has saved, so changes can come again. No change is left out.

This consumer works with one server and with a group:

```ts docs-check
await client.createSlot("world_js", "group_consumer");
const groupWatch = await client.watchResumable("world_js", { slot: "group_consumer" });
await client.setBlock(3, 0, { id: 10, light: 12 });
for await (const event of groupWatch) {
  if (event.kind === "resumed") {
    console.log("changes after", event.position.revision, "can come again from", event.memberId);
  } else if (event.kind === "change") {
    // Apply the change so that a repeat has no second effect, then acknowledge it.
    console.log("apply", event.blocks[0].after);
    await groupWatch.ack(event.position);
    break;
  }
}
await client.dropSlot("world_js", "group_consumer");
```

```output
apply { id: 10, light: 12 }
```

- The `resumed` event has the saved position and the new leader. The iterator does not return a change again that you have acknowledged on it.
- An ACK on its way to the old leader can be lost. `ack()` keeps it and sends it to the new leader once that leader has delivered the changes up to it again. If the watch closes before that, `close()` rejects.
- Each `next()` looks for a leader up to `maxReconnectAttempts` times. A watch whose connections keep failing without a new change ends with the last error after as many moves.
- The watch keeps its partitions. It never takes the slot over from another consumer. If another consumer moved the slot ahead, or the table is another one now, `next()` rejects with `ChunkProtocolError`. Rebuild your state then.
- `createSlot` and `dropSlot` go to the leader. After `ChunkOutcomeUnknownError`, look at `listSlots` or repeat them with `ifNotExists` or `ifExists`.

`watch()` does not move. It opens on the leader and ends with `reason` `not_leader` when the leadership moves.

A member of a slot group gets a `rebalance` event instead, because the new leader assigns the partitions again. Call `rejoin()` as after any rebalance.

## Filters and deadlines

Set `channels: ["world.edit"]` to select commits publishing on that channel. On a slot watch, an omitted channel list inherits the persisted list, and an explicit list must match the slot's channels. The options also work with `watchSlotMember`.

Supply `ifEpoch` to `createSlot` or `dropSlot` to bind the operation to a specific table identity. A different epoch refuses the operation, including with `ifNotExists` or `ifExists`. Pass `ifExists: true` to `dropSlot` to tolerate an absent slot in the correct epoch.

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
Expiry closes the owning connection with TIMEOUT and `reason=ack_timeout`. Every slot watch then ends with `ChunkStatementTimeoutError`, also `watchResumable`, because a consumer that is too slow would be too slow again. Open a new watch to go on from the saved position.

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

This example joins with one worker and processes one change. Persist your application's output and position together before acknowledging each processed event.

```ts docs-check
await client.createSlot("world_js", "member_workers", { partitions: 4 });
const memberWatch = await client.watchSlotMember("world_js", "member_workers", "worker_a", { ackTimeoutMs: 30000 });
try {
  console.log("assigned", memberWatch.assignment?.partitions.join(", "));
  await client.setBlock(2, 0, { id: 9, light: 11 });
  for await (const event of memberWatch) {
    if (event.kind === "resync" || event.kind === "rebalance") throw new Error("slot assignment needs recovery");
    if (event.kind !== "change") continue;
    console.log(event.blocks[0].after);
    // Persist consumer output and event.position together before ACK.
    await memberWatch.ack(event.position.revision);
    break;
  }
} finally {
  await memberWatch.close();
  await client.dropSlot("world_js", "member_workers");
}
```

```output
assigned 0, 1, 2, 3
{ id: 9, light: 11 }
```

A `rebalance` event ends the old assignment and reports the lowest saved position of its partitions. A change can already be buffered when the rebalance arrives. An ACK fenced by the rebalance rejects with `ChunkSlotRebalancedError`, whose `position` gives the saved position. Continue reading to receive the terminal event. If that saved position is below a requested ACK, `close()` rejects with `ChunkSlotAckUnconfirmedError` even after you read the event. Its `requestedRevision` and `position` identify what may replay. Call `await memberWatch.rejoin()` for a new watch with the same member name and timeout and a fresh assignment. A server rejection of an already sent ACK can still surface through `next()`. A lost connection can reserve its assignment for the ACK timeout. In a managed group a lost connection or a new leader also ends the watch with a `rebalance` event, and `rejoin()` looks for the leader for up to 30 seconds and one `ackTimeoutMs`. Pass `{ signal }` to stop it. See [server member groups](https://github.com/chunkdb/chunkdb/blob/main/docs/reference/feed/member-groups.md).

## If it fails

| Error | What you do |
|---|---|
| `SLOT_BUSY` | Release the other watcher, or use authorized `takeover: true`. |
| `SLOT_LOST` | Rebuild consumer state, drop the lost slot and recreate it before consuming new changes. |
| Rejected acknowledgment | Handle `ChunkServerError` from `next()` with `command === "ACK"`, then call `next()` again. |

Rebuilding consumer state does not clear a slot's persistent lost flag.
Creating and dropping slots requires `ADMIN`; watching requires `READ`.
See the [server resume guide](https://github.com/chunkdb/chunkdb/blob/main/docs/FEED_RESUME.md) for rebuilding state.
