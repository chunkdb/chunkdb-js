# Connect and handle errors

`connect(options)` and `connectUri(uri, overrides?)` return an authenticated `ChunkClient`.
With `new ChunkClient(options)`, call `connect()` or let the first operation connect.
Use `user`, `password`, `host`, `port`, `table` and `tls` options to override URI settings.
`connectUri` refuses a missing or empty URI, and a user without a password fails with `ChunkConnectionError` before connecting.

A URI host can be an IPv6 address in brackets, such as `chunk://[::1]:4242/`.
`uri()` omits the password; `defaultTable()` returns the chosen table, or an empty string when none was selected.
A table operation needs a URI path, connection `table` option or method `table` option.
Without one it fails locally; the client does not select an implicit table.
`serverInfo()` is null until login completes.

`helloOptions` sends HELLO WITH options such as `{ client_name: "renderer", statement_timeout_ms: 500 }`.
`serverInfo()` exposes `connectionId`, `features`, applied `options`, `notApplied`, `idleTimeoutMs`, `limits` and `replication` when the server provides them.

`client_name` and `statement_timeout_ms` are applied. With `write_tags` enabled, HELLO accepts `default_tag` as up to 256 bytes and reports the applied value as a Buffer in `serverInfo().options.default_tag`. Without the feature, `notApplied.default_tag.reason` is `feature_disabled`. Reconnect after activation to apply it.
When `client.serverInfo()?.options?.block_value_lookup === true`, filtered rectangles covering more than 16 chunk cells require a usable index or explicit scan permission. Request the option with `helloOptions: { block_value_lookup: true }` or `helloOptionParameters: { block_value_lookup: Buffer.from([1]) }`. Table-wide lookups require a usable index or explicit scan permission with either connection setting. [Block lookups](INDEXES.md)
Inspect `notApplied` before relying on an option, including an unknown option's `unknown_option` reason.
`commandTimeoutMs` remains the client's independent reply timeout.

## Find a primary

For a manually promoted table, put two to eight comma-separated addresses in the URI authority. The addresses share the scheme, login and table. Each address takes its own optional port, defaulting to 4242. Enclose IPv6 hosts in brackets.

```text
chunks://bot:PASSWORD@db-a.example:4242,[2001:db8::2]:4242/world
```

The same target can be supplied to `ChunkClient`, `connect` or `connectPool` with options. Use unbracketed IPv6 addresses in `addresses`. The following example configures the target and prints its URI without opening a connection.

```ts docs-check
import { ChunkClient } from "@chunkdb/client";

const client = new ChunkClient({
  addresses: [{ host: "db-a.example" }, { host: "2001:db8::2", port: 4242 }],
  table: "world",
  tls: true,
  user: "bot",
  password: process.env.CHUNKDB_PASSWORD,
});
console.log(client.uri());
```

```output
chunks://bot@db-a.example:4242,[2001:db8::2]:4242/world
```

Call `await client.connect()` to open the configured target.

`addresses` replaces URI addresses and cannot be combined with the `host` or `port` options. With one address, the client uses its usual single-server connection behavior. With several addresses, set the table in the URI path or `table` option. Data operations, including transaction calls and raw reads and writes, must target that table. Use a separate client or pool for each table. Table and replication watch methods resolve the table passed to the watch. Catalog watches resolve the connection's table to choose a source directory.

Use a single address for `IF VERSION` (including `ifVersion` and `ifVersionParameter`), `cancel` and `killConnection`. A version belongs to one table epoch and a connection ID belongs to one running server. After a failover, read the current version or list the target server's connections again before using these operations.

Discovery visits the addresses in order, with a separate authenticated HELLO and TLS identity check for each. TLS uses the hostname or IP of each address unless `tlsServerName` supplies a shared override. HELLO must advertise `failover` and report a writable access mode. The client skips follower-only servers. It uses `SHOW STATUS` to confirm that the named table is an unfenced primary with a reported epoch. Discovery requires MONITOR or ADMIN on `*` in addition to the grants needed by the application's statements. `serverInfo().replication` reports the HELLO directory role and `readOnly`. `showStatus().tables` entries expose the reported table `role` and `epoch`.

Each pass closes its probe connections as it goes and rejects two qualifying addresses with `ChunkConnectionError`. If one qualifies, the client opens a fresh connection and rechecks that the table is still serving as a primary. Discovery makes at most two passes, with at most one revalidation per pass. Rate-limited probes leave the candidate's role unresolved while the client checks the remaining addresses. The second pass waits at least 50 ms and honors the largest `retry_after_ms` in the first pass. A hint above 2000 ms or rate limiting in the second pass surfaces the server error. `connectTimeoutMs` bounds each dial, login and status probe together, including revalidation. Authentication, certificate and malformed protocol errors abort discovery. Call `close()` to cancel discovery or its delay.

Use a single-address connection to [promote a follower](TABLES.md#promote-a-follower) after fencing the former primary. The role fields describe what each server sees locally, and ambiguity detection covers the endpoints that respond during discovery.

A follower refusal (`INVALID_ARGUMENT reason=follower`) is returned to the caller and retires the connection. After a refusal or connection loss, the next operation or explicit `connect()` rediscovers the primary and fetches schema again as needed. Sent requests without replies still report an unknown outcome. Refresh conditional-write versions and row mappers after an epoch change.

Use `watchResumable` or `watchReplicationResumable` to rediscover while consuming events. The [watch reconnect policy](CHANGE_FEED.md#resume) bounds these attempts. Process each event before requesting the next. For watches without a slot, the iterator sends `AFTER` with the last delivered position and returns any server `resync` event with its lineage fields. Rebuild state when the server reports a gap. A slot from the former primary may be missing on the replacement. `watchCatalogResumable` requests a fresh catalog snapshot after a disconnect.

## Managed replication groups

Set `managedGroup` on a client or pool to discover a directory-wide group. Supply one to eight seeds in `addresses` or a TLS URI such as `chunks://bot:PASSWORD@a.example:4242,b.example:4242/world`. A table is optional for discovery. Set `CHUNKDB_URI` to your group's URI to run the [group example](../examples/managed-group.ts).

Discovery requires a SCRAM login, verified TLS and MONITOR or ADMIN on `*` for `SHOW REPLICATION GROUP`. With address options TLS defaults to on. Use `ca` for a private certificate authority. Each authenticated HELLO must advertise `quorum_failover`. Discovery checks the group ID and genesis across members and reconnects. Set `managedGroup.groupId` to the expected 32-digit lowercase hexadecimal ID or let the first verified member establish it.

The client probes the seeds and learned voters, incoming voters and learners. A list with a higher `configurationIndex` replaces the learned members, and an older list changes nothing. The client then leaves the members that are no longer in it. The seeds stay. It checks the highest term observed, rejects conflicting leaders in one term and verifies the selected member on a fresh connection. `client.serverInfo()?.replication?.group` describes that login. `await client.showReplicationGroup()` and the pool method report the current local view, including the endpoint of each member. The election `term` and the committed entry's `commitTerm` are distinct bigint values.

| `managedGroup.readPreference` | Source for ordinary reads and read-only transactions |
| --- | --- |
| `"leader"` (default) | Serving leader |
| `"follower"` | Follower or learner only |
| `"prefer_follower"` | Follower or learner, falling back to the serving leader |
| `"any"` | First eligible member: leader, follower or learner |

Follower and learner reads can lag. To see your own writes there, [require their position](#read-your-own-writes). Writes, mixed transactions, `SHOW COMMIT` and unrecognized statements go to a leader that takes writes now, which is `writesFenced` false. So do all changes of tables, indexes, slots, users, features and members, and `migrate`. A leader can still refuse a specific operation with `INVALID_ARGUMENT reason=replication_fenced`, for example `promoteTable`. The client returns that error without a retry. Use a direct connection to inspect a standalone server or one that still waits for its group. Discovery skips such a server.

One client can use every table of the group, and `ifVersion` works because the members share table epochs and chunk versions. The client drains a pipeline before changing routes and refreshes cached schemas on the destination. A transaction stays on its original connection. `pool.withClient` pins the callback to one leader session, including its reads. If the session fails, end the callback and acquire another lease. Connection IDs belong to one member. Use a direct connection to that member for `cancel`, `killConnection` and `promoteTable`.

Dedicated watches use the leader. A resumable watch of a slot [follows the leader](SLOTS.md#follow-the-leader-of-a-group). Any other resumable watch stops with `ChunkProtocolError` if the replacement leader is a different member. A member that returns with a new disk counts as a different one, also under its old ID. Check the new source and open a new watch before continuing.

After a disconnect, the next operation rediscovers the group. The client handles the error of a write or a change by its meaning:

| Server error | Meaning | Client behavior |
| --- | --- | --- |
| `INVALID_ARGUMENT` with `reason=not_leader`, `stale_term` or `no_quorum` | Not applied | Rediscovers the group and sends an isolated statement once more. A second refusal is returned. |
| `OUTCOME_UNKNOWN`, for example after a quorum timeout | May have been or still become applied | Sends it again only with an [ID and `idRetries`](TRANSACTIONS.md#repeat-after-a-lost-reply). The next operation rediscovers the group. |
| Connection lost or `ChunkTimeoutError` after sending, with `retryClass` `"unknown_outcome"` | May have been applied | Sends it again only with an ID and `idRetries`. |

The retry excludes transactions, session commands, explicit leases and requests that overlapped in a pipeline. Each overlapped request keeps its own reply, and calls waiting behind it go to the next leader. A refusal can name the leader in `error.keys.leader_id` and `error.keys.leader_endpoint`. Treat them as hints: the client connects only to seeds and members that a verified member lists. After an unknown outcome of a write without an ID, read the affected state from the leader before you decide to write again. A read can still show the old state while the write is pending. A write with an ID is safe to repeat on the current leader, because the members share the IDs.

A member that joins with an empty directory knows no users yet and refuses the login with the `reason` `no_group_users`. Discovery asks the other members, and remembers the refusal for ten seconds, for all connections of a pool. It asks the server before that if the server leads the group meanwhile. If every server that it can reach refuses the login, the call fails at once with `ChunkAuthError`, and each server was asked once. A member that took the login before and refuses it now also ends the call with `ChunkAuthError`, because the password has changed. If such a member is only away, discovery goes on looking for it. If every server bans the address, the call fails with `ChunkRateLimitedError`. If the only servers that answer know no users yet, the error is a `ChunkConnectionError` with their answer.

Discovery makes one pass plus up to `managedGroup.maxReconnectAttempts` additional passes (default 6, which covers a usual election). Set it to 0 to disable additional passes and automatic statement retry. The wait before reconnecting starts at `initialReconnectDelayMs` (50 ms) and doubles up to `maxReconnectDelayMs` (2000 ms), both inside `managedGroup`. A rate-limit hint above that ceiling surfaces the server error. `connectTimeoutMs` bounds each dial, login and probe together. `client.close()` cancels discovery and backoff.

## Read your own writes

A read on a follower can be older than a write that the client has just confirmed. Set `readOwnWrites` to exclude that. Each reply then carries a position in the log of the group. The client keeps the highest one and requires it for every read, on any member and after a change of the leader. The server must report `read_positions`.

```ts docs-check
import { afterLatest, afterPosition, connectUri } from "@chunkdb/client";

const writer = await connectUri(process.env.CHUNKDB_URI!, { readOwnWrites: true });
const other = await connectUri(process.env.CHUNKDB_URI!);
try {
  await writer.createTable("positions_js", { columns: [{ name: "id", type: "u16" }], chunk: { width: 4, height: 4 } });
  const table = "positions_js";
  await writer.setBlock(0, 0, { id: 7 }, { table });
  console.log(await writer.getBlock(0, 0, { table }));

  // Give the position to another client or process.
  const position = writer.readPosition()?.text ?? "";
  console.log(await afterPosition(position, () => other.getBlock(0, 0, { table })));

  // Ask the leader for everything acknowledged so far.
  console.log(await afterLatest(() => other.getBlock(0, 0, { table })));
} finally {
  await writer.close();
  await other.close();
}
```

```output
{ id: 7 }
{ id: 7 }
{ id: 7 }
```

`afterPosition` and `afterLatest` apply to every read and transaction that their callback starts on a client or pool, also without `readOwnWrites`. Read a `scanAllChunks` iterator inside the callback. An explicit position replaces the one that the client keeps. To take over a position for all later reads, call `afterPosition(position, () => client.ping())` once on a client with `readOwnWrites`. To report positions without requiring them, set `helloOptions: { positions: true }` instead. With a pool for many users this lets you keep one position for each user. `execute` also takes an `AFTER` clause before the statement. Give it a `WITHIN` below `commandTimeoutMs`.

The member waits for up to `positionWaitMs`, 1000 by default. A change of a whole table, such as `ALTER TABLE`, holds up the reads of all tables on that member until it ends.

| Case | What the client does |
| --- | --- |
| Another member is behind (`reason` `position_timeout`), has too many waiting reads (`read_wait_budget`), is older or fenced | With `"prefer_follower"` and `"any"` it runs the read once more on the leader. After a timeout, reads stay on the leader for five seconds. With `"follower"` the call rejects. |
| The leader itself is behind | The call rejects. The read did not run and the connection stays open. |
| `afterLatest` | Always goes to the leader, whatever the read preference. If that member no longer leads, the client finds the leader and tries once more, unless `maxReconnectAttempts` is 0. |
| Pool | All clients of a pool share one position. A read sees the confirmed writes of every one of them. `withClient` stays on its session and rejects with the errors of that member. |
| Transaction | The requirement goes before `BEGIN`. Statements inside read the snapshot. A `BEGIN` that a follower refuses moves to the leader before the callback runs. |
| Scan of several pages | With `readOwnWrites` a page is never older than the one before it. With only `afterPosition` each page has at least that position, but a page from another member can be older than the page before. |
| Watch, slot, area subscription | They carry no position. A watch delivers every later change in order, so a write appears when that member applies it. |
| `ping`, `showStatus`, `showReplicationGroup` and `metrics` | They ask about one server and wait only for an explicit requirement. |
| Lost reply or `OUTCOME_UNKNOWN` of a write | The position of that write is unknown. The next read goes to the leader and asks for the latest state. It shows the write if it was applied by then. A pending write can still appear later. |
| Standalone server | It reports no position, and each read sees every write before it. An explicit position gets `position_group`. |
| Server without `read_positions` | Connecting with `readOwnWrites` refuses it. Discovery skips such a member. |
| Another group, for example after a restore | Reads fail with `position_group` or an identity error, because the restored data can lack your writes. Open a new client to go on with that group. |

Positions are for [members of a replication group](https://github.com/chunkdb/chunkdb/blob/main/docs/protocol/read-positions.md). They give no guarantee for the follower tables of a table-primary address list.

## Pipelining

One client sends concurrent calls on the same connection without a round trip between ordinary requests. Replies match requests in wire order, even when a socket read contains several replies.
`pipelineDepth` defaults to 8. Set it to 1 to send one request at a time.
`pipelineBytes` defaults to 256 MiB and caps the combined wire size of ordinary requests awaiting replies, including statement lines and parameter frames.
Both options take positive safe integers. A request above the byte limit fails locally. A request waiting for space stays in order, and its reply timeout starts when it is written.
Use `await` between calls when a later call depends on the success or result of an earlier one. A statement error that leaves the connection open affects only that request.
Send `cancel(id)` from a separate connection while the target statement is in flight. An accepted cancellation normally rejects only that statement with `ChunkCancelledError` and `keys.applied === "false"`. Later requests on the target connection still receive their own replies in order.

Schema-changing statements drain earlier calls before running and release later calls after invalidating the schema cache.
`transaction()` reserves the connection for its callback and sends its statements one at a time.
Raw `BEGIN`, `COMMIT` and `ROLLBACK` also run alone. While a raw transaction is open, its statements wait for each preceding reply.
If a raw transaction loses its connection before it sends `COMMIT` or `ROLLBACK`, call one of those commands to report the loss and release the client for new operations.
If a raw transaction-ending statement returns an error that leaves the session state uncertain, the client closes the connection.

`watch()` uses a dedicated connection. Use it to consume pushes and call `ChunkWatch.ack()` to acknowledge slot changes.
A raw WATCH waits for earlier replies on its connection. It returns the start reply and keeps that connection in watch mode until UNWATCH succeeds.

## Use a pool

A pool lends separate connections to independent calls.
Set `CHUNKDB_URI` as described in the [first write and read](../README.md#first-write-and-read).
Save this as `pool.mts` and run `npx tsx pool.mts`:

```ts docs-check
import { connectPool } from "@chunkdb/client";

const pool = await connectPool({
  uri: process.env.CHUNKDB_URI,
  table: "world_js",
  maxConnections: 4,
  minConnections: 1,
  acquireTimeoutMs: 5000,
});
try {
  await pool.withClient((client) => client.migrate([{
    name: "world_js_table",
    statement: "CREATE TABLE world_js (id u16, light u4 DEFAULT 15) CHUNK 16 x 16",
  }]), { schemaChanges: true });
  await Promise.all([pool.setBlock(2, 0, { id: 2 }), pool.setBlock(3, 0, { id: 3 })]);
  console.log((await pool.getBlock(2, 0))?.id);
} finally {
  await pool.close();
}
```

```output
2
```

`pool.withClient(fn)` lends one connection for several operations. Await the leased client's operations before returning from the callback.
The pool discards the connection if the callback returns or throws with an open transaction, an active raw WATCH or unfinished requests. To reuse the connection, wait for a successful `COMMIT`, `ROLLBACK` or `UNWATCH` as appropriate.
`pipelineDepth` and `pipelineBytes` apply to each leased connection.
`pool.transaction(fn)` keeps one connection throughout the callback.
`pool.execute()` accepts standalone statements. Use `pool.transaction()` and `pool.watch()` for those sessions, or open a dedicated client for raw session control.
Pool schema methods and schema changes through `pool.execute()` wait for earlier leases to finish and hold later leases until the caches are invalidated.
Use `pool.withClient(fn, { schemaChanges: true })` when a callback needs to change schemas or run migrations. It holds the pool exclusively until the callback finishes. Use the supplied client for all calls within that callback.
Both `client.execute()` and `pool.execute()` refuse `BACKUP STREAM`. Use `backup(destination)` for server-side backup.
Closing a client or pool is final. Create a new instance afterward.

## Managed replication

`showReplicationGroup()` on a client or pool with MONITOR or ADMIN on `*` works on any server:

```ts docs-check
import { connect } from "@chunkdb/client";

const member = await connect({ uri: process.env.CHUNKDB_URI });
try {
  const group = await member.showReplicationGroup();
  switch (group.state) {
    case "bootstrapped":
      console.log(group.memberId, group.role, "of", group.voters.length, "voters, leader", group.leaderId);
      break;
    case "standalone":
      console.log("this server is in no group");
      break;
    default:
      console.log("waiting for a group:", group.reason);
  }
} finally {
  await member.close();
}
```

```output
this server is in no group
```

| `state` | Server |
| --- | --- |
| `standalone` | It is in no group. |
| `waiting`, `joining` | It looks for its group, or a group admits it. `reason` and `detail` say what it waits for. It refuses other statements. |
| `bootstrapped` | It is a member. |
| `other` | A state that this client does not know. `reported` has its name. |

In a managed group the read preference selects the server. `showReplicationGroup({ leader: true })` always asks the leader, which alone reports `progress`, `joining`, `failuresTolerated` and `pendingChanges`.

- `pendingChanges` lists the changes of the members that are not complete, each with `kind`, `state`, `memberId` and `identity`. Stop no member while one of them has another state than `waiting`. The list is empty if there is none, and absent on another member or an earlier server. Later servers can report other kinds and states. `fromConfiguration` is the `configurationIndex` before the change, so you can recognize your own `atConfiguration`.
- `entryVersion` and `knownFeatures` say what the program of a member knows, `logEntryVersion` and `logFeatures` what its log and directory need. Compare them on every member before you go back to an old program. All four are absent on an earlier server. [Meaning of the numbers](https://github.com/chunkdb/chunkdb/blob/main/docs/protocol/replication-group.md#versions-of-the-members)
- `copy` is how far this member is with a copy of the leader's directory, and each entry of `progress` has it for that member. `state` is `waiting`, `preparing`, `copying` or `installing`, or another one on a later server. `bytes` and `files` are here already, and `totalBytes` and `totalFiles` are null until the leader has told them. `idleMs` is the time since the copy last got further than any try before, and `failedTries` counts the tries that failed. `copy` is null if the member takes no copy, and in `progress` also while the member has not told this leader. It is absent on an earlier server. [Meaning of the numbers](https://github.com/chunkdb/chunkdb/blob/main/docs/protocol/replication-group.md#progress-of-a-copy)
- `peerSecretDigests` has a digest of each peer secret that this member accepts, first the one that it sends. Members with the same secret show the same digest. Only a user with ADMIN on `*` gets it. An empty list means that the member cannot read its file.
- `voters`, `incomingVoters` and `learners` are the committed members. Each entry has `memberId`, `identity` and `endpoint`. A removed member leaves the three lists at once. `wantsVote` of a learner tells whether it gets a vote by itself once it has caught up. It is absent on an earlier server.
- `identity` names one data directory for good, so a member with a new disk has a new one. While a new member takes over the vote of another one, its entry has `replaces` with the identity of that voter, and both can have the same `memberId`. Use `identity` as the key.
- `role` is `leader`, `follower`, `candidate`, `learner`, `joining`, `removed` or `fenced`. A `joining` member still copies its first directory and serves no data. Later servers can report other roles.
- `joining` lists the servers that wait to replace the member with the same ID.
- `failuresTolerated` is the number of voters that can fail now before writes stop.
- Each entry of `progress` describes another member with `memberId`, `identity`, `connected`, `matchedIndex`, `appliedIndex` and `needsSnapshot`, and with `entryVersion` and `knownFeatures`, which are null if the member has not told this leader.
- `configurationIndex` rises with each committed change of the members. All indexes and terms are bigint values.
- `votedFor` is a member ID, an empty string without a vote, or the identity of a member that has left.

`client.serverInfo()?.replication?.group` has the state, write fence, identity, term, role and leader at login. To route by them, use [group discovery](#managed-replication-groups).

### Change the members

These calls need ADMIN on `*` and run on the leader.

```js
const group = await client.showReplicationGroup({ leader: true });
await client.transferReplicationLeadership("b");
// d is a learner that has caught up. It takes the vote of a.
await client.replaceReplicationMember("a", { successor: "d", atConfiguration: group.configurationIndex });
```

| Call | Effect |
| --- | --- |
| `addReplicationMember(id)` | Gives a learner a vote. |
| `removeReplicationMember(id)` | Takes a voter or a learner out for good. |
| `replaceReplicationMember(id, { successor })` | Moves the vote to a learner. Without `successor` the leader admits the server that waits under the same ID. |
| `transferReplicationLeadership(id?)` | Lets the named voter lead and resolves `{ leaderId, leaderEndpoint, term }`. Without an ID the leader chooses. |

The first three take `atConfiguration`. The leader then makes the change only while the members are the ones that you have read. Otherwise it refuses with `configuration_changed`.

| Error | What to do |
| --- | --- |
| `reason` `leader_removal` | Transfer the leadership, then repeat the change. |
| `would_lose_quorum`, `learner_behind`, `membership_pending` | Wait until the voters are connected, the learner has caught up or the present change is complete. |
| `member_alive`, `no_replacement`, `ambiguous_replacement` | For a replacement under the same ID, stop the old server, start the new one, and stop a wrong one. |
| `transfer_failed` | The members did not change, and the member that answered leads. The message says why. If the old leader had to win an election again, leases and transactions from before can end with `stale_term`. Start them again. |
| `ChunkOutcomeUnknownError` with `stage` `replication_membership` | Look at `showReplicationGroup({ leader: true })`. A change with `atConfiguration` can also be repeated: it does nothing twice. If the repeat answers `configuration_changed`, the first try or another change came through. Compare the `identity` of the members with the ones that you read before, because a voter and its replacement share a `memberId`. |
| `ChunkOutcomeUnknownError` with `stage` `replication_transfer`, or a lost reply | Repeat a transfer to a named member. It answers with the same result if that member leads already. Without a name each repeat moves the leadership again, so look first. |

A removed member cannot return. All [errors of the server](https://github.com/chunkdb/chunkdb/blob/main/docs/protocol/replication-group.md#membership-writes)

## HELLO parameters

Use `helloOptions` for literal greeting options. Use `helloOptionParameters` to send frames, for example `{ client_name: Buffer.from("workers"), default_tag: tagBytes }`. A framed `statement_timeout_ms` is an eight-byte little-endian integer, and a framed `block_value_lookup` is one Boolean byte. Option names are case-insensitive and must be unique across both objects. `serverInfo()` reports applied values and why the server skipped requested options.

## Timeouts and TLS

`connectTimeoutMs` bounds connection establishment and the login (HELLO and AUTH); `commandTimeoutMs` bounds each later reply.
Both default to 5000 milliseconds.
A timeout closes the connection; a later ordinary call reconnects.
Use a [resumable watch](CHANGE_FEED.md#resume) to reconnect a feed after transport loss.

The client does not replay operations after connection loss, except for a write or transaction with an [ID and `idRetries`](TRANSACTIONS.md#repeat-after-a-lost-reply).
A request whose connection is lost or times out after it was written fails with `ChunkConnectionError`, `ChunkTlsError` or `ChunkTimeoutError` whose `retryClass` is `"unknown_outcome"`: it may have applied, so check before you repeat it, or give it an ID.
Inside a transaction only `COMMIT` fails that way; the server rolls back the statements before it when the connection closes.
A request that was not written yet fails without a `retryClass`.
When a reply identifies that the server closed the connection, the matching request receives its server error. Later requests in that pipeline fail as unexecuted, with no `retryClass`, even if their bytes were already written. Their errors carry the triggering server error as `cause`. A later call can open a new connection.
A malformed wire reply closes the connection. Sent requests whose outcome is uncertain can also report `retryClass` `"unknown_outcome"` on a `ChunkProtocolError`.

Set `helloOptions.statement_timeout_ms` to an integer from 0 through 86400000 to bound server statement execution.
Omission inherits the server default; explicit zero disables that deadline.
This deadline is separate from `commandTimeoutMs`, which bounds the client transport.
The server advertises `statement_timeout` and reports effective milliseconds in `serverInfo().options`.

`showConnections()` returns visible IDs, nullable user and statement text, peer addresses and state.
When present, `progress` reports exact bigint counters `filesDone`, `filesTotal`, `bytesDone` and `bytesTotal`. During CHECK TABLE the file counters count chunks and both byte counters are zero. CREATE INDEX adds `chunksDone` and `chunksTotal` and sets the file and byte counters to zero. The server returns null when there is no active progress.
`cancel(id)` returns false for an idle target or a statement past its decision boundary.
`killConnection(id)` closes the target safely; a self-kill is acknowledged before the connection closes.
IDs are exact uint64 bigint values and are not reused during a server run.
The current user can control the same live user identity; ADMIN on `*` also permits other connections, and MONITOR lists every connection.
Check `serverInfo().features` for `connection_controls` before using these methods against a server without the capability.
The pool exposes the same methods; use `withClient` when actions must originate from one specific connection.
Control an in-flight request from a separate client connection; pooled controls require an available lease and follow the leased client's request ordering.
`CANCELLED` and `TIMEOUT` with `applied=false` report that the statement did not apply.
`RATE_LIMITED` names `max_connections`, `statements_per_sec` or `auth_ban` (repeated failed logins from the address) in `reason` and includes `retryAfterMs`.

`ChunkDiskFullError` exposes the server's `reason`. With `min_free_disk`, read `available` and `limit`. With `max_disk_bytes`, read `table`, `used` and `limit`. Byte counts are bigint. Both limits refuse the operation before it changes data. With `disk_full`, the filesystem reported ENOSPC. For a catalog statement, inspect the catalog before retrying because publication may already have happened.

A failed durability barrier can report `ChunkOutcomeUnknownError` with the affected `table` and `stage` set to `barrier_sync` or `wal_append_repair`. The table can remain fenced until recovery or restart.

Use `chunks://` or `tls: true` for TLS.
`ca`, `cert` and `key` accept PEM strings or Buffers.
`tlsServerName` overrides certificate hostname verification.
`tlsInsecure: true` disables certificate verification; use it only for local tests.

## Channel binding

`channelBinding` binds a login to its TLS connection, so the login fails when something between the client and the server ends TLS, even with a certificate the client accepted.
The default `"auto"` binds every login over `chunks://` (`tls-exporter` on TLS 1.3, `tls-server-end-point` on TLS 1.2) and logs in unbound over `chunk://`.
`"require"` binds like `"auto"` and refuses `chunk://`, or a client without a user, with a `ChunkConnectionError` before connecting.
`"off"` never binds: set it when a proxy or load balancer in front of the server ends TLS.
Through a proxy that opens its own TLS connection to the server a bound login fails with `ChunkAuthError` (`AUTH_FAILED`, `reason` `channel_binding`); through one that forwards plain TCP it fails with `ChunkInvalidArgumentError`; the client does not retry it unbound.
A server started with `--auth-channel-binding require` refuses an unbound login with `ChunkAuthError` (`AUTH_REQUIRED`, `reason` `channel_binding`).
On TLS 1.2 a server certificate signed with Ed25519 or Ed448 defines no binding, and a login fails with `ChunkTlsError`; use TLS 1.3 or `"off"`.

## Errors

| Error | Meaning and action |
|---|---|
| `ChunkAuthError` | Check the user and password. Inspect `loginReason` for the login cause, including when `reason` is `auth_failure_limit`. See [channel binding](#channel-binding). |
| `ChunkPermissionError` | Inspect `rights` and `rightsOn` for the required grants and their scope. |
| `ChunkVersionMismatchError` | Re-read the chunk; `currentVersion` identifies its current state. After `setChunks`, `chunk` holds the coordinates of the chunk that refused. |
| `ChunkSchemaMismatchError` | Re-read the schema; `currentSchemaVersion` identifies its current layout. |
| `ChunkConflictError` | The transaction helper reruns its callback; inspect `reason`. After a single `copyArea` or `moveArea` nothing changed, so run the call again. |
| `ChunkConditionFailedError` | Re-read state before deciding on another conditional write. |
| `ChunkReturningDecodeError` | Inspect `applied`, `version` and `rawRows` before deciding what to do. Repeating an applied write can duplicate its effect. |
| `ChunkBusyError`, `ChunkDiskFullError`, `ChunkRateLimitedError` | Back off before retrying; inspect `retryAfterMs` when present. |
| `ChunkOutcomeUnknownError` | Reconcile the write's outcome before deciding whether to retry; a transport error with `retryClass` `"unknown_outcome"` asks the same. A request with an [ID](TRANSACTIONS.md#repeat-after-a-lost-reply) can be repeated. |
| `ChunkMigrationMismatchError` | Keep the recorded migration name and statement unchanged. |
| `ChunkSlotBusyError` | Release the slot's owner or request an authorized takeover. |
| `ChunkCheckFailedError`, `ChunkCancelledError`, `ChunkStatementTimeoutError`, `ChunkKilledError` | Handle the failure explicitly; these are fatal retry classes. |
| `ChunkSyntaxError`, `ChunkInvalidArgumentError`, `ChunkOutOfRangeError` | Correct the statement, its values or its size; `reason` names the cause. |
| `ChunkNoTableError`, `ChunkTableExistsError` | Check the table name and rights; a table without rights is reported as missing. |
| `ChunkSlotLostError` | The slot was dropped, or its retained history or a projected column is gone. Inspect `slotReason` for the loss cause and rebuild state before recreating the slot. |
| `ChunkResyncRequiredError` | The `since` revision is below the retained deletion floor; rescan without `since`. `reason` and `floor` describe it. |
| `ChunkBadRequestError`, `ChunkServerProtocolError`, `ChunkInternalError` | The server refused the framing, the protocol negotiation, or failed; fatal retry classes. |
| `ChunkAreaCacheError` | The chunks of an [area subscription](AREA_SUBSCRIPTIONS.md#memory) exceed `maxCacheBytes`. `bytes` is what the area needs at least. |
| `ChunkUnknownCommandError` | Check command spelling and server capabilities. |
| `ChunkMigrationError` | Inspect the failed step, earlier results and cause. |
| `ChunkServerError` | Any other or future code: inspect `serverCode` and `serverMessage`. Every class above extends it. |
| `ChunkConnectionError` | Follow the step in the message: start the server, fix the URI form, add the password, or match `chunk://` (plaintext) and `chunks://` (TLS) to the server. |
| `ChunkTimeoutError` | Check the endpoint and timeout settings. |
| `ChunkTlsError` | Check certificates and TLS settings. |
| `ChunkProtocolError` | Check request values and server compatibility; for an unknown column, `DESCRIBE` the table. |

Server errors expose `retryClass`, decoded leading `keys`, free-text `detail` and typed diagnostic fields.
Classification depends on the code alone; unknown codes are fatal.
Unknown diagnostic keys remain available in `keys`; percent escapes decode whitespace, percent signs and equals signs.

The client retries schema reads once after SCHEMA_MISMATCH, and transactions after CONFLICT within the configured retry limit.
It does not replay writes after backoff errors, and after OUTCOME_UNKNOWN only with `idRetries`.

A scalar parameter carries no schema version; a width error remains INVALID_ARGUMENT rather than proving a stale schema.
After a known external schema change, call `clearSchemaCache(table)` before deciding whether to retry that operation.

All derive from `ChunkError`, with `phase` and optional `code`, `command` and `cause` fields.
A server signature mismatch raises `ChunkConnectionError`: the server cannot prove it knows the password.
See the [API reference](API.md) for connection options and helpers.
