import type { ChunkReply } from "./protocol.js";
import type { ChunkBits } from "./values.js";
import type { ChunkExpr } from "./conditions.js";
import type { ChunkAreaChunk } from "./area-subscription.js";

export type ChunkScheme = "chunk" | "chunks";

export interface ChunkAddress {
  host: string;
  /** Defaults to 4242. */
  port?: number;
}

export type ChunkReadPreference = "leader" | "follower" | "prefer_follower" | "any";

/** Opt in to directory-wide discovery using the connection addresses as seeds. */
export interface ChunkManagedGroupOptions {
  /** Expected 32-digit lowercase hex group ID. Otherwise pinned on first discovery. */
  groupId?: string;
  /** Default "leader". Other members may lag behind the leader. Set `readOwnWrites` to see the client's own writes there. */
  readPreference?: ChunkReadPreference;
  /** Additional discovery passes after the first, default 6. */
  maxReconnectAttempts?: number;
  /** First backoff, default 50 ms. */
  initialReconnectDelayMs?: number;
  /** Backoff ceiling, default 2000 ms. */
  maxReconnectDelayMs?: number;
}

export interface ParsedChunkUri {
  scheme: ChunkScheme;
  secure: boolean;
  host: string;
  port: number;
  /** The full ordered list for a URI with several addresses. */
  addresses?: readonly Required<ChunkAddress>[];
  /** The user, or `""` for none. */
  user: string;
  /** The password, or `""` for none. */
  password: string;
  path: string;
}

export interface ChunkClientOptions {
  host?: string;
  port?: number;
  /** Ordered addresses for one table or group seeds. Overrides URI addresses and cannot be combined with host or port. */
  addresses?: readonly ChunkAddress[];
  /** Discover members over verified TLS using SHOW REPLICATION GROUP. */
  managedGroup?: ChunkManagedGroupOptions;
  uri?: string;
  /**
   * The user to log in as (SCRAM-SHA-256); wins over the URI's. Without a
   * user the client sends `HELLO 3` alone, which only a server started with
   * `--auth none` accepts.
   */
  user?: string;
  /** The user's password; wins over the URI's. It never crosses the network. */
  password?: string;
  /**
   * PBKDF2 iterations of the verifiers `createUser` and `setPassword`
   * compute: at least 4096 (the default).
   */
  verifierIterations?: number;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
  tls?: boolean;
  tlsInsecure?: boolean;
  tlsServerName?: string;
  ca?: string | Buffer;
  cert?: string | Buffer;
  key?: string | Buffer;
  /**
   * Binding of the login to its TLS connection (SCRAM channel binding).
   * `"auto"` (default) binds every login over TLS: `tls-exporter` on TLS 1.3,
   * `tls-server-end-point` on TLS 1.2; plaintext logins are not bound.
   * `"off"` never binds, for TLS that ends at a proxy in front of the server.
   * `"require"` binds like `"auto"` and refuses a connection without TLS.
   */
  channelBinding?: ChunkChannelBinding;
  /** Max concurrent requests per connection. Default 8. Set to 1 to send one request at a time. */
  pipelineDepth?: number;
  /** Max total bytes of framed requests awaiting replies per connection. Default 256 MiB. */
  pipelineBytes?: number;
  /**
   * The table of calls that do not name one. Defaults to the URI path
   * (`chunk://host:4242/terrain`), with no fallback. Selecting a name
   * does not create its table; a fresh server has no tables.
   */
  table?: string;
  /**
   * Every read and transaction sees all writes that the client has confirmed
   * before, on any member of a replication group and after a change of the
   * leader. The client keeps the highest position of its replies and requires
   * it for each read. A pool keeps one position for all its clients. A server
   * without `read_positions` is refused.
   */
  readOwnWrites?: boolean;
  /**
   * The longest time a member can wait for the position that a read requires,
   * or for the quorum that `afterLatest` asks. Below `commandTimeoutMs` and at
   * most 60000. Default 1000, but at most half of `commandTimeoutMs`. With 0
   * the member does not wait.
   */
  positionWaitMs?: number;
  /** HELLO WITH options; unknown names are reported as not applied. */
  helloOptions?: Readonly<Record<string, ChunkValue>>;
  /** HELLO WITH options supplied as raw parameter frames. Keys must be distinct from helloOptions. */
  helloOptionParameters?: Readonly<Record<string, Uint8Array | null>>;
}

/** The `channelBinding` option: `"auto"`, `"off"` or `"require"`. */
export type ChunkChannelBinding = "auto" | "off" | "require";

/** A place in the log of one replication group. `afterPosition` takes its `text`. */
export interface ChunkReadPosition {
  /** Names the place for the server. Pass it on as it is. */
  readonly text: string;
  /** Orders positions with the same `groupId`. It says nothing about other groups. */
  readonly index: bigint;
  readonly groupId: string;
}

export interface ChunkPoolOptions extends ChunkClientOptions {
  maxConnections: number;
  minConnections?: number;
  acquireTimeoutMs?: number;
}

/** Progress of the active statement. */
export interface ChunkConnectionProgress {
  filesDone: bigint;
  filesTotal: bigint;
  bytesDone: bigint;
  bytesTotal: bigint;
  /** Reported while CREATE INDEX builds. */
  chunksDone?: bigint;
  chunksTotal?: bigint;
}

/** One live connection visible to the requesting user. */
export interface ChunkConnectionInfo {
  id: bigint;
  user: string | null;
  peer: string;
  state: string;
  statement: string | null;
  /** Null while idle or when the statement has no progress counters. */
  progress?: ChunkConnectionProgress | null;
}

/** Group identity and election state reported at login. */
export type ChunkReplicationGroupInfo =
  | { state: "standalone" }
  /** The server looks for its group, or a group admits it. It refuses every statement except `PING` and `SHOW REPLICATION GROUP`. */
  | { state: "waiting" | "joining"; memberId?: string; endpoint?: string;
      /** Why it still waits, for example `peer_unreachable` or `name_in_use`. */
      reason?: string;
      /** The same for people. Only `showReplicationGroup` has it. */
      detail?: string }
  /** A state that this client does not know. No statement goes there. */
  | { state: "other"; reported: string; reason?: string }
  /** A member of a group. */
  | { state: "bootstrapped";
      /** False only on a leader that takes writes now. */
      writesFenced: boolean;
      groupId: string; memberId: string;
      /** Names the data directory of this member for good. A member with a new disk has another one. */
      identity: string;
      genesis: string;
      /** Index of the last committed log entry that changed the members. Pass it as `atConfiguration`. */
      configurationIndex: bigint;
      /** Local persisted term. Can be ahead of the committed entry's `commitTerm`. */
      term?: bigint;
      /**
       * Reported with `leaderId` and `leaderEndpoint`.
       * A `learner` has no vote. A `joining` member still copies its first directory and serves no data.
       * `removed` means that this member's log or another member says that it left the group.
       * `fenced` means that this member has failed and needs a restart.
       * Later servers can report other roles.
       */
      role?: "leader" | "follower" | "candidate" | "learner" | "joining" | "removed" | "fenced" | (string & {});
      /** Advisory leader, empty while unknown. After a transfer it can name a member that is not elected yet. */
      leaderId?: string;
      leaderEndpoint?: string };

/** One member of a group. A member and the voter it replaces can share `memberId`, so tell them apart by `identity`. */
export interface ChunkReplicationVoter {
  memberId: string;
  identity: string;
  endpoint: string;
  /** Identity of the voter whose vote this member takes. */
  replaces?: string;
  /**
   * In `learners`: whether this member gets a vote by itself once it has caught up. Absent in the
   * other lists and on an earlier server.
   */
  wantsVote?: boolean;
}

/**
 * How far a member is with its copy of the leader's directory. The numbers are those of the present
 * try, or of the last one while none runs.
 */
export interface ChunkReplicationCopy {
  /**
   * `waiting`: no try runs. `preparing`: the leader makes its own copy first. `copying`: the tables
   * arrive. `installing`: the member switches to them. Later servers can report other states.
   */
  state: "waiting" | "preparing" | "copying" | "installing" | (string & {});
  bytes: bigint;
  /** Null until the leader has told it, as `totalFiles`. */
  totalBytes: bigint | null;
  files: bigint;
  totalFiles: bigint | null;
  /** The tries that failed since the member needs the copy. */
  failedTries: number;
  /** Milliseconds since the copy last got further than any try before, by the clock of the server. */
  idleMs: number;
}

/** On the leader: how far another member is. */
export interface ChunkReplicationProgress {
  memberId: string;
  identity: string;
  connected: boolean;
  matchedIndex: bigint;
  /** The last entry that the tables of the member had in its last answer. */
  appliedIndex: bigint;
  needsSnapshot: boolean;
  /**
   * Those of the member's program, as it last reported them to this leader. Null if it has not.
   * Absent on an earlier server.
   */
  entryVersion?: bigint | null;
  knownFeatures?: bigint | null;
  /**
   * How far the member is with its copy, as it last told this leader. Null if it takes none or has not
   * told. Absent on an earlier server.
   */
  copy?: ChunkReplicationCopy | null;
}

/** A change of the members that is not complete. */
export interface ChunkReplicationChange {
  /**
   * `join`: a server becomes a learner. `add`: a learner gets a vote. `remove`: a member leaves.
   * `replace`: a vote moves to another member. Later servers can report other kinds.
   */
  kind: "join" | "add" | "remove" | "replace" | (string & {});
  /**
   * `proposed`: the first log entry of the change is not committed. `joint`: a write needs a majority
   * of `voters` and one of `incomingVoters`. `waiting`: the successor still catches up.
   * Later servers can report other states.
   */
  state: "proposed" | "joint" | "waiting" | (string & {});
  /**
   * The member that the change is about, for `replace` the one that loses its vote. Only a kind that
   * this client does not know can lack it.
   */
  memberId?: string;
  identity?: string;
  /** For `replace`: the member that gets the vote. */
  successorId?: string;
  successorIdentity?: string;
  /**
   * The `configurationIndex` before the change. Compare it with your `atConfiguration`. Null if the
   * leader does not know it any more.
   */
  fromConfiguration: bigint | null;
}

/** SHOW REPLICATION GROUP. Optional fields are absent if the server does not report them. */
export type ChunkReplicationGroup =
  | Exclude<ChunkReplicationGroupInfo, { state: "bootstrapped" }>
  | (Extract<ChunkReplicationGroupInfo, { state: "bootstrapped" }> & {
      voters: ChunkReplicationVoter[];
      /** The proposed voter set while a membership change is in progress. */
      incomingVoters?: ChunkReplicationVoter[];
      learners?: ChunkReplicationVoter[];
      /** On the leader: the servers that wait to replace the member with the same ID. */
      joining?: ChunkReplicationVoter[];
      commitTerm?: bigint;
      commitIndex?: bigint;
      lastTerm?: bigint;
      lastIndex?: bigint;
      appliedIndex?: bigint;
      /** The ends of the synced log and of the entries that the tables hold durably. */
      durableIndex?: bigint;
      appliedDurableIndex?: bigint;
      /** On the leader: how far each other member is. Empty elsewhere. */
      progress?: ChunkReplicationProgress[];
      /** On the leader: how many voters can fail now before writes stop. */
      failuresTolerated?: number;
      /** On the leader: the changes of the members that are not complete, an empty array if there is none. */
      pendingChanges?: ChunkReplicationChange[];
      /** The newest kind of log entry that the program of this member can store, and the feature bits that it can open. */
      entryVersion?: bigint;
      knownFeatures?: bigint;
      /**
       * What the log and the directory of this member need. A program can take over the directory if its
       * `entryVersion` is not below `logEntryVersion` and its `knownFeatures` have every bit of `logFeatures`.
       */
      logEntryVersion?: bigint;
      logFeatures?: bigint;
      /** How far this member is with a copy of the leader's directory. Null if it takes none, absent on an earlier server. */
      copy?: ChunkReplicationCopy | null;
      /**
       * A digest of each peer secret that this member accepts, first the one that it sends. Reported only
       * to a user with ADMIN on `*`. Empty if the member cannot read its file.
       */
      peerSecretDigests?: string[];
      /** Member ID, an empty string without a vote, or the identity of a member that has left the group. */
      votedFor?: string;
    });

export interface ChunkReplicationGroupOptions {
  /**
   * Ask the leader, which alone reports `progress`, `joining`, `failuresTolerated` and `pendingChanges`.
   * A managed client finds it whatever the read preference. A direct client rejects unless its server leads.
   */
  leader?: boolean;
}

export interface ChunkMemberChangeOptions {
  /**
   * Make the change only while this is the present `configurationIndex`. Otherwise the leader
   * refuses it with `configuration_changed`, so a repeat after an unknown outcome does nothing twice.
   */
  atConfiguration?: bigint;
}

export interface ChunkReplaceMemberOptions extends ChunkMemberChangeOptions {
  /** A learner that has caught up and takes the vote. By default the server that waits under the same member ID. */
  successor?: string;
}

/** The leader after a transfer and its term. */
export interface ChunkLeadershipTransfer {
  leaderId: string;
  leaderEndpoint: string;
  term: bigint;
}

/** The server's `HELLO 3` reply. */
export interface ChunkServerInfo {
  protocol: number;
  serverVersion: string;
  /** The longest statement line, terminator included. */
  maxLineBytes: number;
  /** The most lexical parameter occurrences in one statement. */
  maxParameters: number;
  /** The most chunks one `getArea` call covers. */
  maxAreaChunks: number;
  /** The largest `getArea` reply, in bytes. */
  maxResponseBytes: number;
  /** The largest `scanChunks` limit. */
  maxScanLimit: number;
  /**
   * The SCRAM server-final message (`v=<signature>`), which the client has
   * checked; null for a login without a user.
   */
  serverSignature: string | null;
  connectionId?: bigint;
  features?: string[];
  options?: Record<string, ChunkValue>;
  notApplied?: Record<string, { reason: string }>;
  idleTimeoutMs?: number;
  /** Limits by their server names. A limit above the safe integer range reads as `Number.MAX_SAFE_INTEGER`. */
  limits?: Record<string, number>;
  replication?: { role: "primary" | "follower" | "mixed" | "unknown"; readOnly: boolean; group?: ChunkReplicationGroupInfo };
}

/** A right on a table: `ADMIN` includes `WRITE`, which includes `READ`. */
/** READ, WRITE and ADMIN are table rights; MONITOR, BACKUP and REPLICATION are server rights, granted on `"*"` only. */
export type ChunkRight = "READ" | "WRITE" | "ADMIN" | "MONITOR" | "BACKUP" | "REPLICATION";

/** A named migration unit, applied once by the server. */
export interface ChunkMigration {
  name: string;
  statement: string;
}

/** The outcome of one successfully acknowledged migration unit. */
export interface ChunkMigrationResult {
  name: string;
  status: "applied" | "skipped";
}

/** A user as `listUsers` reports it. */
export interface ChunkUser {
  name: string;
  /** The user may create, alter and drop users and grant rights. */
  managesUsers: boolean;
  /** The user logs in only with a login bound to its TLS connection. */
  requiresChannelBinding: boolean;
  /** Rights by table name, prefix such as `"tenant1_*"`, or `"*"` for every table. */
  grants: Record<string, ChunkRight>;
  /** MONITOR, BACKUP and REPLICATION the user holds; empty from a server that does not show them. */
  serverRights: ChunkRight[];
  /** 2 between `addVerifier` and `dropOldVerifier`, else 1; undefined from a server that does not show it. */
  verifiers?: number;
}

export interface ChunkCreateUserOptions {
  ifNotExists?: boolean;
  /** The user may manage users and rights. Default false. */
  managesUsers?: boolean;
  /** The user logs in only with a login bound to its TLS connection. Default false. */
  requiresChannelBinding?: boolean;
}

export interface ChunkVerifierOptions {
  /** PBKDF2 iterations, at least 4096 (the default). */
  iterations?: number;
  /** The salt, 16 through 256 bytes; 16 random bytes by default. */
  salt?: Uint8Array;
}

/**
 * A column value:
 * - `uN`, `iN`: `number`, or `bigint` for columns wider than a safe integer
 *   (`u54`..`u64`, `i54`..`i64`); writes take either
 * - `bool`: `boolean`
 * - `f32`, `f64`: `number`
 * - `bits(N)`: `ChunkBits`
 * - `text(max)`: `string`
 * - `bytes(max)`: `Uint8Array` (reads return a `Buffer`)
 * - `null`: NULL
 */
export type ChunkValue = number | bigint | boolean | string | Uint8Array | ChunkBits | null;

/** Values by column name. */
export type ChunkRow = Record<string, ChunkValue>;

/** Exact schema version: number within the safe range, bigint above it. */
export type ChunkSchemaVersion = number | bigint;

export interface ChunkBlockMetadata {
  version: bigint | null;
  schemaVersion: bigint;
  row: ChunkRow | null;
}
/** Options for exact point reads. Point-list results preserve input order and duplicates. */
export interface ChunkBlockPointsOptions extends ChunkReadOptions {
  withVersion?: boolean;
  withSchema?: boolean;
}
export interface ChunkBlockReadResult {
  row: ChunkRow | null;
  version?: bigint | null;
  schemaVersion?: bigint;
}
export interface ChunkBlockPointsResult {
  schemaVersion?: bigint;
  entries: Array<Omit<ChunkBlockReadResult, "schemaVersion">>;
}
export interface ChunkAreaMetadata<T> { schemaVersion: bigint; entries: T[] }
export interface ChunkFeatureStatus { enabled: string[]; compat: bigint; roCompat: bigint; incompat: bigint }
/** A table in SHOW STATUS; fenced and frozen tables have a reason. */
export interface ChunkTableStatus extends ChunkFeatureStatus {
  name: string;
  state?: "ok" | "fenced" | "frozen";
  reason?: string | null;
  role?: "primary" | "follower";
  epoch?: string;
}
export interface ChunkArchiveStatus {
  mode: "dir" | "command";
  lastSealMs: bigint;
  /** The last transaction ID at the last seal, zero before the first. Every table in `tables` has all commits through it. */
  lastTxn: bigint;
  error: string | null;
  stagedBytes: bigint;
  tables: Array<{
    name: string;
    revision: bigint;
    /** Commit times strictly below this Unix millisecond are certified. Zero means revision only. */
    timeBoundMs?: bigint;
  }>;
}
export interface ChunkStatus {
  directory: ChunkFeatureStatus;
  tables: ChunkTableStatus[];
  activationPending: boolean;
  /** The server version, the time since it started and whether it runs with --read-only; absent on servers that do not report them. */
  version?: string;
  uptimeMs?: bigint;
  readOnly?: boolean;
  /** Fenced tables whose features cannot be read. */
  fenced?: Array<{ name: string; reason: string }>;
  /** Present while continuous WAL archiving is enabled. */
  archive?: ChunkArchiveStatus;
  /** Saved catalog replay position, null until the first apply. */
  appliedCatalog?: ChunkPosition | null;
}

export interface ChunkPosition {
  epoch: string;
  revision: bigint;
}

export interface ChunkWatchPositionOptions {
  after?: ChunkPosition;
}

export interface ChunkReplicationWatchOptions extends ChunkWatchPositionOptions {
  /** Table dimensions, useful when the login cannot DESCRIBE the table. */
  dims?: 2 | 3;
}

/** An absolute block coordinate, or an exact chunk/offset address beyond int64. */
export type ChunkWatchCoordinate = bigint | { chunk: bigint; offset: number };

export interface ChunkWatchOptions extends ChunkWatchPositionOptions {
  /** Durable slot name; created separately with createSlot. */
  slot?: string;
  /** Slot partitions to hold, numbered 0 through 255. Omit to hold every partition. */
  partitions?: readonly number[];
  /** Inclusive chunk coordinates. */
  area?: { cx0: ChunkAxis; cy0: ChunkAxis; cx1: ChunkAxis; cy1: ChunkAxis };
  area3D?: ChunkBox3D;
  /** Several inclusive areas (`AREA ..., AREA ...`, at most 64) without a slot; a chunk inside any of them is kept. */
  areas?: ReadonlyArray<{ cx0: ChunkAxis; cy0: ChunkAxis; cx1: ChunkAxis; cy1: ChunkAxis }>;
  areas3D?: readonly ChunkBox3D[];
  /** Block columns in the requested order; chunk metadata remains complete. */
  columns?: readonly string[];
  noBefore?: boolean;
  chunks?: boolean;
  /** Select commits publishing on any of these channels. */
  channels?: readonly string[];
  ackTimeoutMs?: number;
  takeover?: boolean;
}

/** A member must supply the group's acknowledgment timeout in milliseconds. */
export interface ChunkSlotMemberOptions extends ChunkWatchAreas {
  columns?: readonly string[];
  noBefore?: boolean;
  chunks?: boolean;
  channels?: readonly string[];
  ackTimeoutMs: number;
}

/** The assignment for this WATCH only. Call `rejoin()` or open a new watch to obtain a new assignment. */
export interface ChunkSlotAssignment {
  readonly generation: string;
  readonly partitions: readonly number[];
}

/** The new inclusive chunk areas of an ordinary watch. Supply one field. */
export type ChunkWatchAreas = Pick<ChunkWatchOptions, "area" | "area3D" | "areas" | "areas3D">;

export interface ChunkResumableWatchPositionOptions extends ChunkWatchPositionOptions {
  /** Reconnect attempts between delivered events, default 8. Zero disables reconnects. */
  maxReconnectAttempts?: number;
  /** Delay before the first reconnect, default 50 ms. */
  initialReconnectDelayMs?: number;
  /** Delay ceiling, default 2000 ms. A larger server retry hint ends the retry. */
  maxReconnectDelayMs?: number;
}

export interface ChunkResumableWatchOptions extends ChunkWatchOptions, ChunkResumableWatchPositionOptions {}

/** The area of a subscription, in one of the four fields, and its limits. */
export interface ChunkAreaSubscriptionOptions extends ChunkWatchAreas, Omit<ChunkResumableWatchPositionOptions, "after"> {
  /** Block columns in the requested order; chunk metadata remains complete. */
  columns?: readonly string[];
  /** Encoded bytes of the cached chunks, plus 256 bytes for each. Default 256 MiB. */
  maxCacheBytes?: number;
  /** Chunks per page while loading, 1 to 1024. Default 256. */
  pageSize?: number;
  /** Ends the call while the area is loading. It has no effect on the open subscription. */
  signal?: AbortSignal;
}

/** Exact chunk coordinates; `cz` is present for three-dimensional tables. */
export interface ChunkAreaCoord { cx: bigint; cy: bigint; cz?: bigint }

/** Chunks that the area gained: after a move, or again after a reset. */
export interface ChunkAreaLoadEvent {
  kind: "load";
  position: ChunkPosition;
  chunks: ChunkAreaChunk[];
  /** True when no chunk of the area remains to be loaded. */
  complete: boolean;
}

/** A null chunk means that the server has no data for it any more. */
export interface ChunkAreaChange extends ChunkAreaCoord { version: bigint; chunk: ChunkAreaChunk | null }

/** One or more commits after the chunks were loaded. The fields of the commit are those of ChunkChunksEvent. */
export interface ChunkAreaChangeEvent {
  kind: "change";
  position: ChunkPosition;
  commitTimeMs: bigint;
  user: string | null;
  tag: Buffer | null;
  txn: bigint | null;
  chunks: ChunkAreaChange[];
}

/** The subscription now covers `areas`. It dropped the `released` chunks and loads the new ones next. */
export interface ChunkAreaMoveEvent {
  kind: "move";
  position: ChunkPosition;
  areas: ChunkWatchAreas;
  released: ChunkAreaCoord[];
}

/**
 * The cache is empty and loads again. `resync`: the server cannot send the
 * missed changes. `epoch`: the table was replaced. `schema`: its columns
 * changed. `server`: the connection reached another server or group member.
 */
export interface ChunkAreaResetEvent {
  kind: "reset";
  position: ChunkPosition;
  reason: "resync" | "epoch" | "schema" | "server";
}

/** The feed passed `position` without a change to a cached chunk. */
export interface ChunkAreaProgressEvent { kind: "progress"; position: ChunkPosition }

export type ChunkAreaEvent = ChunkAreaLoadEvent | ChunkAreaChangeEvent | ChunkAreaMoveEvent | ChunkAreaResetEvent | ChunkAreaProgressEvent;

export interface ChunkResumableReplicationWatchOptions extends ChunkReplicationWatchOptions, ChunkResumableWatchPositionOptions {}

/** Filters persisted when a durable slot is created. */
export interface ChunkSlotOptions extends ChunkWatchAreas {
  channels?: readonly string[];
  /** Refuse creation if the table has another epoch. */
  ifEpoch?: string;
  columns?: readonly string[];
  noBefore?: boolean;
  chunks?: boolean;
  ifNotExists?: boolean;
  /** `OWNER`: the user the slot belongs to; the server defaults it to the user running CREATE SLOT. */
  owner?: string;
  /** Number of partitions, from 1 through 256. Defaults to one. */
  partitions?: number;
}

export interface ChunkDropSlotOptions {
  ifExists?: boolean;
  /** Refuse the drop if the table has another epoch. */
  ifEpoch?: string;
}

/** A slot partition's written acknowledgment and active holder. */
export interface ChunkSlotPartition {
  partition: number;
  acked: bigint;
  attached: boolean;
  peer: string | null;
  lastAckMs: bigint | null;
}

/** A durable slot's written acknowledgement, retained history and filter identity. */
export interface ChunkSlot {
  table: string;
  name: string;
  epoch: string;
  acked: bigint;
  retainedBytes: bigint;
  lost: boolean;
  filters?: {
    area: bigint[] | null;
    /** All inclusive areas, null for the whole table, or absent if the server omits them. */
    areas?: bigint[][] | null;
    columns: Array<string | null> | null;
    columnIds: bigint[] | null;
    /** Persisted channel filter, null for all channels, or absent on servers that omit it. */
    channels?: string[] | null;
    noBefore: boolean;
    chunks: boolean;
  };
  lostReason?: string | null;
  /** Shown to the owner and to users with MANAGES USERS; null otherwise or when no owner is recorded. */
  owner?: string | null;
  /** The durable revision recorded for the table's slots; absent on servers that do not report it. */
  revision?: bigint;
  /** How far `acked` is below `revision`, in revision numbers. */
  lagRevisions?: bigint;
  /** True while a watch holds the slot. */
  attached?: boolean;
  /** The active watch's peer address, or null when inactive or hidden. */
  peer?: string | null;
  /** Milliseconds since the active watch's last accepted ACK, or null before any ACK or with no watch. */
  lastAckMs?: bigint | null;
  /** Includes partition 0 on unpartitioned slots. Absent on older servers. */
  partitions?: ChunkSlotPartition[];
}

/** An application message published with a commit. */
export interface ChunkWatchMessage {
  channel: string;
  payload: Buffer;
}

/** A table that a cross-table transaction changed, by its name at the commit. */
export interface ChunkTransactionTable {
  table: string;
  epoch: string;
}

export interface ChunkChangeEvent {
  kind: "change";
  position: ChunkPosition;
  commitTimeMs: bigint;
  user: string | null;
  schemaVersion: ChunkSchemaVersion;
  blocks: Array<{
    x: ChunkWatchCoordinate;
    y: ChunkWatchCoordinate;
    z?: ChunkWatchCoordinate;
    before: ChunkRow | null;
    after: ChunkRow | null;
  }>;
  tag?: Buffer | null;
  /** The commit ID of a transaction over several tables, null for any other commit. */
  txn?: bigint | null;
  /** Present with `txn`: every table the transaction changed. Each one sends its own event with the same `txn`. */
  txnTables?: ChunkTransactionTable[];
  chunkChanges?: Array<{ cx: bigint; cy: bigint; cz?: bigint; before: ChunkRow | null; after: ChunkRow | null }>;
  messages?: ChunkWatchMessage[];
}

export interface ChunkSchemaEvent {
  kind: "schema";
  position: ChunkPosition;
  version: ChunkSchemaVersion;
  columns: ChunkColumn[];
  dims?: number;
  chunkColumns?: ChunkColumn[];
  /** Present on a replication watch. */
  checks?: Array<{ name: string; expression: string }>;
  /** Omitted when the server reports no secondary indexes. */
  indexes?: ChunkIndexDefinition[];
  /** Present on a replication watch, in server history order. */
  step?: ChunkReplicationSchemaStep[];
  /** Column IDs in schema order, present on a replication watch. */
  columnIds?: number[];
  chunkColumnIds?: number[];
  /** Present on a replication watch. Can be passed to applyReplication. */
  wire?: Buffer;
}

export interface ChunkResyncEvent {
  kind: "resync";
  position: ChunkPosition;
  parentEpoch?: string | null;
  forkRevision?: bigint | null;
}

export interface ChunkProgressEvent {
  kind: "progress";
  position: ChunkPosition;
  /** Present on a replication watch. Can be passed to applyReplication. */
  wire?: Buffer;
}
export interface ChunkChunksEvent {
  kind: "chunks";
  position: ChunkPosition;
  commitTimeMs: bigint;
  user: string | null;
  schemaVersion: ChunkSchemaVersion;
  chunks: Array<{ cx: bigint; cy: bigint; cz?: bigint; version: bigint; form: Buffer | null }>;
  tag: Buffer | null;
  /** The commit ID of a transaction over several tables, null for any other commit. */
  txn: bigint | null;
  /** Present with `txn`: every table the transaction changed. */
  txnTables?: ChunkTransactionTable[];
  messages?: ChunkWatchMessage[];
}
export interface ChunkCatalogEvent {
  kind: "catalog";
  position: ChunkPosition;
  commitTimeMs: bigint;
  user: string | null;
  events: ChunkCatalogRecord[];
  txn: bigint | null;
  /** True if a snapshot includes every table identity. Absent on older servers. */
  whole?: boolean;
  /** Snapshot completeness or delta marker, when supplied by the server. */
  marker?: string;
  /** Complete original RESP3 frame, usable with applyCatalog. */
  wire?: Buffer;
}

export interface ChunkCatalogRecord {
  kind: string;
  action: string | null;
  name: string | null;
  table: string | null;
  data: ChunkReply | null;
  indexes?: ChunkIndexDefinition[];
  tableSchema?: ChunkTableSchema;
  blockSchema?: Buffer;
  chunkSchema?: Buffer;
  user?: ChunkUser;
  slot?: { owner: string | null; filters: NonNullable<ChunkSlot["filters"]> };
}

/** Full row in schema order, retaining parameter bytes and NULLs. */
export type ChunkReplicationRow = Array<Buffer | null>;

type ChunkReplicationColumnStep = "add" | "drop" | "rename" | "attributes";
export type ChunkReplicationSchemaStep =
  | { kind: "add_check" | "drop_check"; check: { name: string; expression: string } }
  | { kind: ChunkReplicationColumnStep | `chunk_${ChunkReplicationColumnStep}`; columnId: bigint; default: Buffer | null }
  | { kind: "retype" | "chunk_retype"; columnId: bigint; default: Buffer | null; conversion: "exact" | ChunkTypeConversion };

export type ChunkReplicationChunk = { cx: bigint; cy: bigint; cz?: bigint; version: bigint } & (
  | { kind: "form"; form: Buffer | null }
  | { kind: "rows"; blocks: Array<{ x: bigint; y: bigint; z?: bigint; after: ChunkReplicationRow | null }>; chunkRow: ChunkReplicationRow | null }
);

export interface ChunkReplicationEvent {
  kind: "replication";
  position: ChunkPosition;
  commitTimeMs: bigint;
  user: string | null;
  schemaVersion: ChunkSchemaVersion;
  chunks: ChunkReplicationChunk[];
  /** The commit's write tag, null without one. */
  tag?: Buffer | null;
  /** The commit ID of a transaction over several tables, null for any other commit. */
  txn?: bigint | null;
  /** Present with `txn`: apply the events of all these tables together with applyReplicationGroup. */
  txnTables?: ChunkTransactionTable[];
  /** Exact RESP3 frame bytes, ready to pass to applyReplication or applyReplicationGroup. */
  wire: Buffer;
}

export interface ChunkReplicationCollectEvent {
  kind: "collect";
  position: ChunkPosition;
  chunks: Array<{ cx: bigint; cy: bigint; cz?: bigint; version: bigint; commitTimeMs: bigint }>;
  /** Can be passed to applyReplication. */
  wire?: Buffer;
}

export interface ChunkReplicationCompactEvent {
  kind: "compact";
  position: ChunkPosition;
  before: bigint;
  /** Can be passed to applyReplication. */
  wire?: Buffer;
}

/**
 * Terminal event for a slot member. Its position is the lowest saved position in the old assignment.
 * In a managed group a member watch also ends with it when its leader changes or its connection is lost.
 * The position is then where the watch started. Call `rejoin()` for a new assignment.
 */
export interface ChunkRebalanceEvent {
  kind: "rebalance";
  position: ChunkPosition;
}

/**
 * A resumable slot watch in a managed group goes on over a new connection, on `memberId`.
 * Every change after `position`, the saved position of the slot, comes again, also one that the
 * iterator has returned already, except the changes that you have acknowledged. No change is left out.
 */
export interface ChunkResumedEvent {
  kind: "resumed";
  position: ChunkPosition;
  memberId: string;
}

export type ChunkWatchEvent = ChunkChangeEvent | ChunkSchemaEvent | ChunkResyncEvent | ChunkProgressEvent | ChunkChunksEvent | ChunkCatalogEvent
  | ChunkReplicationEvent | ChunkReplicationCollectEvent | ChunkReplicationCompactEvent | ChunkRebalanceEvent | ChunkResumedEvent;

export type ChunkColumnType =
  | { readonly kind: "u"; readonly bits: number }
  | { readonly kind: "i"; readonly bits: number }
  | { readonly kind: "bool" }
  | { readonly kind: "f32" }
  | { readonly kind: "f64" }
  | { readonly kind: "bits"; readonly length: number }
  | { readonly kind: "text"; readonly maxBytes: number }
  | { readonly kind: "bytes"; readonly maxBytes: number }
  | { readonly kind: "unknown"; readonly name: string };

/** A column as `describe` reports it. */
export interface ChunkColumn {
  name: string;
  type: ChunkColumnType;
  /** The type as CQL writes it, for example `"u10"` or `"text(16)"`. */
  typeName: string;
  nullable: boolean;
  required: boolean;
  /** The column's literal default, or null for an omitted or commit-time default. */
  default: ChunkValue;
  /** True for a u64 column with DEFAULT COMMIT_TIME. */
  defaultCommitTime?: true;
}

export interface ChunkSize {
  width: number;
  height: number;
  depth?: number;
}

export type ChunkDurabilityMode = "relaxed" | "fsync-wal" | "fsync-checkpoint";
export type ChunkCheckpointCompression = "none" | "zrle";

/** Table options; the server's CQL reference describes them. */
export interface ChunkTableOptions {
  durabilityMode?: ChunkDurabilityMode;
  checkpointUpdates?: number;
  checkpointWalBytes?: number;
  walGroupCommitUpdates?: number;
  checkpointCompression?: ChunkCheckpointCompression;
  /** Combined encoded variable-value budget for block and chunk columns. */
  varMaxChunkBytes?: number;
  /** In-memory change-feed byte budget for this table. */
  feedBufferBytes?: number;
  /** Durable-slot retained byte budget for this table. */
  slotMaxBytes?: number | bigint;
  /** Table file byte limit. Zero removes the limit. */
  maxDiskBytes?: number | bigint;
  /** Name of the u64 block column with expiry times. Null or an empty string disables expiry. */
  expireColumn?: string | null;
}

/** A table's options as `describe` reports them. */
export interface ChunkTableOptionValues {
  durabilityMode: string;
  checkpointUpdates: number;
  checkpointWalBytes: number;
  walGroupCommitUpdates: number;
  checkpointCompression: string;
  varMaxChunkBytes: number;
  feedBufferBytes: number;
  /** Reading it throws above Number.MAX_SAFE_INTEGER; read slotMaxBytesExact then. */
  slotMaxBytes: number;
  /** The exact budget, present only above Number.MAX_SAFE_INTEGER. */
  slotMaxBytesExact?: bigint;
  maxDiskBytes?: bigint;
  expireColumn?: string;
  follower?: true;
}

/** A secondary index reported by DESCRIBE or WATCH CATALOG. */
export interface ChunkIndexDefinition {
  name: string;
  column: string;
  prefix: bigint | null;
  state: string;
  chunksDone?: bigint;
  chunksTotal?: bigint;
}

/** The `DESCRIBE` reply. */
export interface ChunkTableSchema {
  table: string;
  /** The schema version; every column change writes a new one. */
  version: ChunkSchemaVersion;
  columns: ChunkColumn[];
  /** Blocks per chunk. */
  chunk: ChunkSize;
  /** Chunks per large chunk. */
  large: ChunkSize;
  options: ChunkTableOptionValues;
  epoch?: string;
  revision?: bigint | null;
  /** Reason the table is fenced, when DESCRIBE reports it. */
  fenced?: string;
  dims?: number;
  chunkColumns?: ChunkColumn[];
  /** CHECK constraints: a name and a condition no present block may make false; absent without any. */
  checks?: Array<{ name: string; expression: string }>;
  /** Omitted when the server reports no secondary indexes. */
  indexes?: ChunkIndexDefinition[];
}

export interface ChunkCheckDefinition {
  name?: string;
  condition: string;
}

export interface ChunkColumnDefinition {
  name: string;
  /** `"u10"`, `"text(16)"`, ..., or a `ChunkColumnType`. */
  type: string | ChunkColumnType;
  nullable?: boolean;
  /** A new block must give the column. */
  required?: boolean;
  default?: ChunkValue;
  /** Use DEFAULT COMMIT_TIME on a non-null u64 block column. */
  defaultCommitTime?: boolean;
  /** Inline CHECK clauses for block columns in CREATE TABLE. */
  checks?: readonly ChunkCheckDefinition[];
}

export interface ChunkTableDefinition {
  columns: readonly ChunkColumnDefinition[];
  chunkColumns?: readonly ChunkColumnDefinition[];
  chunk: ChunkSize;
  large?: ChunkSize;
  ifNotExists?: boolean;
  checks?: readonly ChunkCheckDefinition[];
  options?: ChunkTableOptions;
  /** Create a follower with this primary table epoch. */
  follower?: string;
}

export type ChunkTypeConversion = "clamp" | "default" | "truncate";

export type ChunkSetOption = {
  [K in keyof ChunkTableOptions]-?: {
    kind: "setOption";
    option: K;
    value: Exclude<ChunkTableOptions[K], undefined>;
  };
}[keyof ChunkTableOptions];

/** One `ALTER TABLE` change. */
export type ChunkTableChange =
  | { kind: "addColumn"; column: ChunkColumnDefinition; ifNotExists?: boolean }
  | { kind: "dropColumn"; column: string; ifExists?: boolean }
  | { kind: "renameColumn"; column: string; to: string }
  | { kind: "addChunkColumn"; column: ChunkColumnDefinition; ifNotExists?: boolean }
  | { kind: "dropChunkColumn"; column: string; ifExists?: boolean }
  | { kind: "renameChunkColumn"; column: string; to: string }
  | {
      kind: "alterColumnType";
      column: string;
      type: string | ChunkColumnType;
      /** How values the new type cannot hold convert; without it they are refused. */
      using?: ChunkTypeConversion;
    }
  | { kind: "setDefault"; column: string; value: ChunkValue }
  | { kind: "setCommitTimeDefault"; column: string }
  | { kind: "dropDefault"; column: string }
  /** `SET NULL` when `nullable`, else `DROP NULL`. */
  | { kind: "setNullable"; column: string; nullable: boolean }
  /** `SET REQUIRED` when `required`, else `DROP REQUIRED`. */
  | { kind: "setRequired"; column: string; required: boolean }
  /** `ADD CHECK [name] (condition)`; a write that breaks it rejects with `ChunkCheckFailedError`. */
  | { kind: "addCheck"; name?: string; condition: string }
  | { kind: "dropCheck"; name: string; ifExists?: boolean }
  /** `RENAME TO`: the table's specific grants move to the new name. */
  | { kind: "renameTable"; to: string }
  | ChunkSetOption;

/**
 * A chunk's blocks, with x varying fastest, followed by y and z.
 * `present[i]` tells whether block `i` exists; `columns[name][i]` is its
 * value (null for an absent block).
 */
export interface ChunkStateInput {
  readonly present: readonly boolean[];
  readonly columns: Readonly<Record<string, readonly ChunkValue[]>>;
  readonly metadata?: Readonly<ChunkRow>;
  readonly unknownSections?: ReadonlyMap<number, Uint8Array>;
}

export interface ChunkState extends ChunkStateInput {
  /** The chunk version this state was read at. */
  version: bigint;
  /** The schema version (`describe(table).version`) the columns follow. */
  schemaVersion: ChunkSchemaVersion;
  /** Blocks per row. */
  width: number;
  height: number;
  depth?: number;
  /** The producing commit's server time in milliseconds; zero for transaction-private state. */
  commitTimeMs?: bigint;
  projected?: boolean;
  private?: boolean;
  /**
   * A downsampled form from an area page read with `scale`: each block is a
   * sample of `scale` blocks on each axis, so `width`, `height` and `depth`
   * count samples. `setChunk` refuses such a state.
   */
  scale?: number;
  reduction?: ChunkReduction;
  present: boolean[];
  columns: Record<string, ChunkValue[]>;
}

/** How `GET AREA ... SCALE k USING` picks a sample's values from its group of blocks. */
export type ChunkReduction = "MAX" | "MIN" | "MODE" | "FIRST" | "ANY";

/** Read each chunk downsampled: every `scale` blocks on each axis become one sample (needs the `area_scale` feature). */
export interface ChunkAreaScaleOptions { scale?: number; reduction?: ChunkReduction }

export interface ChunkCoord {
  cx: number;
  cy: number;
}

/** An exact int64 coordinate, supplied as bigint or a safe integer number. */
export type ChunkAxis = number | bigint;

export interface ChunkPoint3D { cx: ChunkAxis; cy: ChunkAxis; cz: ChunkAxis }
export interface ChunkCoord3D { cx: bigint; cy: bigint; cz: bigint }
export interface ChunkBox3D { cx0: ChunkAxis; cy0: ChunkAxis; cz0: ChunkAxis; cx1: ChunkAxis; cy1: ChunkAxis; cz1: ChunkAxis }

export interface ChunkBox2D { cx0: ChunkAxis; cy0: ChunkAxis; cx1: ChunkAxis; cy1: ChunkAxis }

/**
 * An inclusive box or ball of three-dimensional chunk coordinates. `within`
 * keeps only the chunks of the ball inside a box, corners included. It needs
 * the `area_within` feature.
 */
export type ChunkArea3D =
  | ChunkBox3D
  | { cx: ChunkAxis; cy: ChunkAxis; cz: ChunkAxis; radius: ChunkAxis; within?: ChunkBox3D };

export interface ChunkAreaEntry3D extends ChunkCoord3D { chunk: ChunkState }
export interface ChunkAreaRawEntry3D extends ChunkCoord3D { chunk: Buffer }

/** An exact two-dimensional coordinate returned by GET AREA paging. */
export interface ChunkCoordExact { cx: bigint; cy: bigint }
/** `ChunkArea3D` with two axes. */
export type ChunkArea2D =
  | ChunkBox2D
  | { cx: ChunkAxis; cy: ChunkAxis; radius: ChunkAxis; within?: ChunkBox2D };
export interface ChunkAreaReadOptions extends ChunkReadOptions, ChunkAreaScaleOptions { where?: ChunkCondition }
/**
 * `after` can lie outside the area on a server with the `area_within` feature.
 * The page then starts at the first chunk of the area after it, so one cursor
 * can continue several areas. An older server refuses such a cursor.
 */
export interface ChunkAreaPageOptions extends ChunkAreaReadOptions { limit?: number; after?: { cx: ChunkAxis; cy: ChunkAxis } }
export interface ChunkAreaPageOptions3D extends ChunkAreaReadOptions { limit?: number; after?: ChunkPoint3D }
export interface ChunkAreaPageEntry extends ChunkCoordExact { chunk: ChunkState }
export interface ChunkAreaRawPageEntry extends ChunkCoordExact { chunk: Buffer }
export interface ChunkPage<T, C> { chunks: T[]; more: boolean; after: C | null; schemaVersion: bigint }
export type ChunkAreaPage = ChunkPage<ChunkAreaPageEntry, ChunkCoordExact>;
export type ChunkAreaRawPage = ChunkPage<ChunkAreaRawPageEntry, ChunkCoordExact>;
export type ChunkAreaPage3D = ChunkPage<ChunkAreaEntry3D, ChunkCoord3D>;
export type ChunkAreaRawPage3D = ChunkPage<ChunkAreaRawEntry3D, ChunkCoord3D>;

/** A rectangle of chunks, corners included, or the chunks within `radius` of a chunk, `within` a rectangle. */
export type ChunkArea =
  | { cx0: number; cy0: number; cx1: number; cy1: number }
  | { cx: number; cy: number; radius: number; within?: ChunkBox2D };

export interface ChunkAreaEntry extends ChunkCoord {
  cz?: bigint;
  chunk: ChunkState;
}

export interface ChunkAreaRawEntry extends ChunkCoord {
  cz?: bigint;
  /** The chunk form (docs/CQL.md). */
  chunk: Buffer;
}

export interface ChunkScanPage {
  chunks: ChunkCoord[];
  /** More chunks follow the last one; pass it as `after` for the next page. */
  more: boolean;
}

export interface ChunkTableOption {
  /** Defaults to the client's table. */
  table?: string;
}

export interface ChunkReadOptions extends ChunkTableOption {
  /** Only these columns; all by default. */
  columns?: readonly string[];
}

/** A `$n` parameter, encoded with the type of `column`: the block column it meets, or a chunk column written as `chunk.name`. */
export interface ChunkArg {
  column: string;
  value: ChunkValue;
}

/** A CQL condition, such as `"height > $1"`, and its parameters: `args[0]` is `$1`. */
export interface ChunkCondition {
  text: string;
  args?: readonly ChunkArg[];
}

export interface ChunkBlockLookupOptions extends ChunkReadOptions {
  limit?: number;
  /** Opaque cursor from the preceding page, valid for the same table identity and block schema version. */
  after?: string;
  /** Permit a scan when the server cannot use an index. Required on each page of a scan. */
  allowScan?: boolean;
}

export type ChunkBlockPoint = readonly [ChunkAxis, ChunkAxis] | readonly [ChunkAxis, ChunkAxis, ChunkAxis];

/** An edit of one global block position in SET CHUNK BLOCKS. */
export type ChunkBlockEdit =
  | { kind: "set"; point: ChunkBlockPoint; values: Readonly<ChunkRow> }
  | { kind: "delete"; point: ChunkBlockPoint };

/** Opposite corners in block coordinates, including both endpoints. */
export type ChunkBlockRange = readonly [
  from: readonly [ChunkAxis, ChunkAxis],
  to: readonly [ChunkAxis, ChunkAxis],
] | readonly [
  from: readonly [ChunkAxis, ChunkAxis, ChunkAxis],
  to: readonly [ChunkAxis, ChunkAxis, ChunkAxis],
];

export interface ChunkBlockRangeOptions extends ChunkReadOptions, ChunkAreaScaleOptions {
  /** Maximum chunk cells to examine. */
  limit?: number;
  /** Chunk cursor from the preceding page, even when that page returned no chunks. */
  after?: { cx: ChunkAxis; cy: ChunkAxis; cz?: ChunkAxis };
  /** Permit scan fallback for a filtered rectangle when an index cannot serve the page. */
  allowScan?: boolean;
}

export interface ChunkBlockLookupPage {
  rows: Array<{ x: bigint; y: bigint; z?: bigint; values: ChunkRow }>;
  more: boolean;
  after: string | null;
}

/** Commit metadata for a block or chunk write. */
export interface ChunkPublishOptions extends ChunkTableOption {
  /** Commit tag as up to 256 bytes. An empty tag overrides the HELLO default. */
  tag?: Uint8Array;
  publish?: { channel: string; payload: string | Uint8Array };
}

export interface ChunkConditionOptions extends ChunkPublishOptions {
  /**
   * Block writes only: write only when this condition holds for the block as it
   * is when the write applies; otherwise reject with
   * `ChunkConditionFailedError`, whose `current` is the chunk version.
   * Excludes `ifVersion`.
   */
  condition?: string;
  /**
   * The `$n` parameters of `condition` and of `expr` values: `args[0]` is
   * `$1`, and plain values are numbered after them. Each `$n` appears once.
   */
  args?: readonly ChunkArg[];
}

export interface ChunkWriteOptions extends ChunkConditionOptions {
  /**
   * Write only while the chunk is at this version; otherwise the write
   * changes nothing and rejects with `ChunkVersionMismatchError`.
   */
  ifVersion?: bigint;
  /** Block writes only. Send the version as a uint64 parameter in IF VERSION. */
  ifVersionParameter?: bigint;
  /** Chunk writes only; tombstones count as absent and metadata-only chunks remain present. */
  ifAbsent?: boolean;
  /**
   * A request ID of 1 to 64 bytes, new and random for each write. The server
   * applies the write once and answers every repeat with the first version.
   */
  id?: string | Uint8Array;
  /**
   * How often to send the same request again, with the same `id`, after its
   * reply was lost or the server answered `OUTCOME_UNKNOWN`. 0 by default.
   * Needs `id`, and one address or a managed group.
   */
  idRetries?: number;
}

/** Selects whole chunks by box or radius, or blocks by box. */
export type ChunkAreaWriteSelector = ChunkArea2D | ChunkArea3D | { blocks: ChunkBlockRange };

/** Options of `setArea` and `deleteArea`. */
export interface ChunkAreaWriteOptions extends ChunkTableOption {
  /**
   * The blocks to write. Without it, a SET updates the present blocks. With
   * it, a SET also creates a block where the condition is true at an absent
   * position: use `EXISTS AND ...` to update only.
   */
  where?: ChunkCondition;
  /** The `$n` parameters of `where.text` and of `expr` values. Excludes `where.args`. */
  args?: readonly ChunkArg[];
  /** Return the changed blocks: after the write, or before it with `old` (a delete requires it). */
  returning?: { old?: boolean; columns?: readonly string[] };
  /** Commit tag as up to 256 bytes. */
  tag?: Uint8Array;
}

interface AreaPlacementOptions {
  /**
   * Delete the target block of each absent block of the selection. Without
   * it, an absent block leaves its target position alone.
   */
  clearAbsent?: boolean;
  /**
   * The present blocks to take. `where.args` have the column types of the
   * source table. `clearAbsent` keeps the target of a block that this refuses.
   */
  where?: ChunkCondition;
  /** Return the changed blocks at their target positions: after the write, or before it with `old`. */
  returning?: { old?: boolean; columns?: readonly string[] };
  /** Commit tag as up to 256 bytes. */
  tag?: Uint8Array;
}

/** Options of `copyArea`. `from` and `into` name the tables. Each defaults to the client's table. */
export interface ChunkAreaCopyOptions extends AreaPlacementOptions {
  from?: string;
  into?: string;
}

/** Options of `moveArea`. */
export interface ChunkAreaMoveOptions extends AreaPlacementOptions, ChunkTableOption {}

/** One whole chunk for `setChunks`: a state, or a full chunk form. */
export type ChunkReplacement = { chunk: ChunkBlockPoint; ifVersion?: bigint; ifAbsent?: boolean } & (
  | { state: ChunkStateInput; form?: undefined }
  | { form: Uint8Array; state?: undefined }
);

export interface ChunkReplaceOptions extends ChunkTableOption {
  /** Commit tag as up to 256 bytes. */
  tag?: Uint8Array;
}

export interface ChunkReturnedRow { x: bigint; y: bigint; z?: bigint; values: ChunkRow }

/** What an area write or `setChunks` changed. */
export interface ChunkAreaWriteResult {
  /** Chunks that took a new version. */
  chunks: bigint;
  /** Block positions created, changed or deleted. */
  blocks: bigint;
  /** The changed chunks in coordinate order, all at one version. Null inside a transaction: COMMIT gives the version. */
  versions: Array<{ cx: bigint; cy: bigint; cz?: bigint; version: bigint }> | null;
  /** Present with `returning`. */
  rows?: ChunkReturnedRow[];
}

/** Options for SET CHUNK BLOCKS. Its guard applies to the whole chunk. */
export interface ChunkBatchWriteOptions extends Omit<ChunkWriteOptions, "condition" | "args" | "ifVersionParameter"> {
  condition?: never;
  args?: never;
}

/** A block write with RETURNING. */
export interface ChunkReturningOptions extends ChunkWriteOptions {
  /**
   * `old` returns the block before the write (DELETE requires it), else the
   * block after it; `columns` returns those columns in order, every column
   * by default.
   */
  returning?: { old?: boolean; columns?: readonly string[] };
}

/**
 * The reply of a write with RETURNING. `applied` is false when `ifVersion` or
 * `condition` refused the write, which changed nothing and returned no rows;
 * `version` is the chunk version after the write or, when refused, now; null
 * for a never-written chunk.
 */
export interface ChunkWriteResult {
  applied: boolean;
  version: bigint | null;
  rows: ChunkReturnedRow[];
  /** True when the server answered a repeated `id`: the first write applied, and its rows are not kept. */
  repeated?: true;
}

export interface ChunkScanOptions extends ChunkTableOption {
  /** Refuse the page if the table has another epoch, such as one from a previous scanChunksWithOptions page. */
  epoch?: string;
  /** Restrict the scan to this box or radius in chunk coordinates. */
  area?: ChunkArea2D;
  /** Start after this chunk: the last one of the previous page. */
  after?: ChunkCoord;
  /** Chunks per page, 1 to `maxScanLimit`; the server's maximum by default. */
  limit?: number;
}

export interface ChunkScanDataOptions extends ChunkScanOptions {
  /** Clip to an inclusive block box. Excludes area. */
  blocks?: ChunkBlockRange;
  since?: bigint;
  /**
   * Keep only the blocks for which the condition is true. A page can hold
   * fewer chunks than `limit`, or none: continue after the page's `after`.
   * With `since`, it needs `withData`, and a changed chunk without a
   * matching block is reported as deleted.
   */
  where?: ChunkCondition;
  withData?: boolean;
  columns?: readonly string[];
}

export interface ChunkScanOptions2D extends Omit<ChunkScanDataOptions, "after"> {
  after?: { cx: ChunkAxis; cy: ChunkAxis };
}

export interface ChunkScanOptions3D extends Omit<ChunkScanDataOptions, "after" | "area"> {
  after?: ChunkPoint3D;
  /** Restrict the scan to this box or radius in chunk coordinates. */
  area?: ChunkArea3D;
}

export interface ChunkScanEntry extends ChunkCoord {
  version: bigint;
  /** Present only with WITH DATA; null represents a retained tombstone. */
  chunk?: ChunkState | null;
  deleted?: boolean;
}

export interface ChunkScanEntry2D extends Omit<ChunkScanEntry, "cx" | "cy">, ChunkCoordExact {}

export interface ChunkScanEntry3D extends ChunkCoord3D {
  version: bigint;
  chunk?: ChunkState | null;
  deleted?: boolean;
}

export interface ChunkScanDataPage {
  chunks: ChunkScanEntry[];
  more: boolean;
  /** With `where` or `blocks`, and `more`: the last chunk the page visited, kept or not; pass it as the next `after`. */
  after?: ChunkCoord;
  epoch: string;
  position: bigint | null;
  retainedDeletionFloor: bigint;
}

export interface ChunkScanPage2D extends Omit<ChunkScanDataPage, "chunks" | "after"> { chunks: ChunkScanEntry2D[]; after?: ChunkCoordExact }

export interface ChunkScanPage3D extends Omit<ChunkScanDataPage, "chunks" | "after"> { chunks: ChunkScanEntry3D[]; after?: ChunkCoord3D }

export interface ChunkAggregateOptions extends ChunkTableOption {
  /** Aggregate only the present blocks for which the condition is true. */
  where?: ChunkCondition;
}

export interface ChunkTransactionOptions {
  /** Commit tag as up to 256 bytes. Applies to the entire read-write transaction. */
  tag?: Uint8Array;
  /** How many times a transaction that ends with `CONFLICT` runs again; 5 by default. */
  retries?: number;
  /** `BEGIN READ ONLY`: a snapshot without a read set. Writes are refused; duration, history pressure or table changes can still cause conflict. */
  readOnly?: boolean;
  /**
   * A request ID of 1 to 64 bytes, new and random for each transaction. The
   * server commits the transaction once for this ID.
   */
  id?: string | Uint8Array;
  /**
   * How often to look up the result, and run `fn` again if there is none,
   * after the reply of COMMIT was lost or the server answered
   * `OUTCOME_UNKNOWN`. 0 by default. Needs `id`, and one address or a
   * managed group.
   */
  idRetries?: number;
}

/** The reply of COMMIT for a transaction that wrote something. */
export interface ChunkCommitResult {
  /** The revision when one table was written. Null for several tables: see `versions`. */
  version: bigint | null;
  /** The commit ID in this data directory. Null for one table without an `id`. */
  txn: bigint | null;
  /** The revision of each written table, null for an unchanged one. Null for one table without an `id`. */
  versions: Record<string, bigint | null> | null;
}

/** `SHOW COMMIT`: the known commit of a request ID. */
export interface ChunkCommitRecord {
  txn: bigint;
  versions: Record<string, bigint | null>;
  /** `synced`: the commit and its ID survive a crash. */
  durability: string;
}

/**
 * The statements of one transaction (`transaction()`). Reads use one snapshot
 * of the tables the session can read and include the transaction's staged writes.
 * Writes can go to several tables when the directory has the `commit_groups` feature.
 * They resolve with no value and apply together at `COMMIT`, which checks block and
 * whole-chunk dependencies across participating tables when there are writes. Write
 * options exclude `ifVersion` and `id`.
 */
export interface ChunkTransaction {
  /** Plans of the transaction's reads. They do not add to what `COMMIT` checks. */
  readonly explain: ChunkExplain;
  setArea(selector: ChunkAreaWriteSelector, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options?: ChunkAreaWriteOptions): Promise<ChunkAreaWriteResult>;
  deleteArea(selector: ChunkAreaWriteSelector, options?: ChunkAreaWriteOptions): Promise<ChunkAreaWriteResult>;
  copyArea(selector: ChunkAreaWriteSelector, at: ChunkBlockPoint, options?: ChunkAreaCopyOptions): Promise<ChunkAreaWriteResult>;
  moveArea(selector: ChunkAreaWriteSelector, at: ChunkBlockPoint, options?: ChunkAreaMoveOptions): Promise<ChunkAreaWriteResult>;
  setChunks(chunks: readonly ChunkReplacement[], options?: ChunkReplaceOptions): Promise<ChunkAreaWriteResult>;
  setChunkBlocks(chunk: ChunkBlockPoint, edits: readonly ChunkBlockEdit[], options?: Omit<ChunkBatchWriteOptions, "ifVersion" | "ifAbsent" | "id" | "idRetries">): Promise<void>;
  getBlocksByValue(where: ChunkCondition, options?: ChunkBlockLookupOptions): Promise<ChunkBlockLookupPage>;
  getBlockAt(point: ChunkBlockPoint, options?: ChunkBlockPointsOptions): Promise<ChunkBlockReadResult>;
  getBlocksAt(points: readonly ChunkBlockPoint[], options?: ChunkBlockPointsOptions): Promise<ChunkBlockPointsResult>;
  getBlocksInRange(range: ChunkBlockRange, where?: ChunkCondition, options?: ChunkBlockRangeOptions): Promise<ChunkAreaPage | ChunkAreaPage3D>;
  getBlocksInRangeUnpaged(range: ChunkBlockRange, where?: ChunkCondition, options?: Omit<ChunkBlockRangeOptions, "limit" | "after">): Promise<ChunkAreaMetadata<ChunkAreaPageEntry | ChunkAreaEntry3D>>;
  getAreaPage(area: ChunkArea2D, options?: ChunkAreaPageOptions): Promise<ChunkAreaPage>;
  getAreaRawPage(area: ChunkArea2D, options?: ChunkAreaPageOptions): Promise<ChunkAreaRawPage>;
  getAreaPage3D(area: ChunkArea3D, options?: ChunkAreaPageOptions3D): Promise<ChunkAreaPage3D>;
  getAreaRawPage3D(area: ChunkArea3D, options?: ChunkAreaPageOptions3D): Promise<ChunkAreaRawPage3D>;
  getBlock(x: number, y: number, options?: ChunkReadOptions): Promise<ChunkRow | null>;
  getBlockWithMetadata(x: number, y: number, options?: ChunkReadOptions): Promise<ChunkBlockMetadata>;
  setBlock(x: number, y: number, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options?: ChunkConditionOptions): Promise<void>;
  deleteBlock(x: number, y: number, options?: ChunkConditionOptions): Promise<void>;
  getChunk(cx: number, cy: number, options?: ChunkReadOptions): Promise<ChunkState | null>;
  getChunkRaw(cx: number, cy: number, options?: ChunkReadOptions): Promise<Buffer | null>;
  setChunk(cx: number, cy: number, state: ChunkStateInput, options?: ChunkPublishOptions): Promise<void>;
  setChunkRaw(cx: number, cy: number, form: Uint8Array, options?: ChunkPublishOptions): Promise<void>;
  getArea(area: ChunkArea, options?: ChunkAreaReadOptions): Promise<ChunkAreaEntry[]>;
  aggregate(selector: ChunkAggregateSelector, functions: readonly ChunkAggregateFunction[], options?: ChunkAggregateOptions): Promise<ChunkAggregateResult>;
  aggregateByChunk(selector: ChunkAggregateSelector, functions: readonly ChunkAggregateFunction[], options?: ChunkAggregateOptions): Promise<ChunkAggregateRow[]>;
  getAreaRaw(area: ChunkArea, options?: ChunkAreaReadOptions): Promise<ChunkAreaRawEntry[]>;
  getAreaWithSchema(area: ChunkArea, options?: ChunkAreaReadOptions): Promise<ChunkAreaMetadata<ChunkAreaEntry>>;
  getAreaRawWithSchema(area: ChunkArea, options?: ChunkAreaReadOptions): Promise<ChunkAreaMetadata<ChunkAreaRawEntry>>;
  describe(table?: string): Promise<ChunkTableSchema>;
  scanChunksWithOptions(options?: ChunkScanDataOptions): Promise<ChunkScanDataPage>;
  scanChunks2D(options?: ChunkScanOptions2D): Promise<ChunkScanPage2D>;
  scanChunks3D(options?: ChunkScanOptions3D): Promise<ChunkScanPage3D>;
  setBlockReturning(x: number, y: number, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options?: Omit<ChunkReturningOptions, "ifVersion" | "ifVersionParameter" | "ifAbsent" | "id" | "idRetries">): Promise<ChunkWriteResult>;
  deleteBlockReturning(x: number, y: number, options?: Omit<ChunkReturningOptions, "ifVersion" | "ifVersionParameter" | "ifAbsent" | "id" | "idRetries">): Promise<ChunkWriteResult>;
  setBlock3DReturning(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options?: Omit<ChunkReturningOptions, "ifVersion" | "ifVersionParameter" | "ifAbsent" | "id" | "idRetries">): Promise<ChunkWriteResult>;
  deleteBlock3DReturning(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, options?: Omit<ChunkReturningOptions, "ifVersion" | "ifVersionParameter" | "ifAbsent" | "id" | "idRetries">): Promise<ChunkWriteResult>;
  getBlock3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, options?: ChunkReadOptions): Promise<ChunkRow | null>;
  getBlock3DWithMetadata(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, options?: ChunkReadOptions): Promise<ChunkBlockMetadata>;
  setBlock3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options?: ChunkConditionOptions): Promise<void>;
  deleteBlock3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, options?: ChunkConditionOptions): Promise<void>;
  getChunk3D(cx: ChunkAxis, cy: ChunkAxis, cz: ChunkAxis, options?: ChunkReadOptions): Promise<ChunkState | null>;
  getChunkRaw3D(cx: ChunkAxis, cy: ChunkAxis, cz: ChunkAxis, options?: ChunkReadOptions): Promise<Buffer | null>;
  setChunk3D(cx: ChunkAxis, cy: ChunkAxis, cz: ChunkAxis, state: ChunkStateInput, options?: ChunkPublishOptions): Promise<void>;
  setChunkRaw3D(cx: ChunkAxis, cy: ChunkAxis, cz: ChunkAxis, form: Uint8Array, options?: ChunkPublishOptions): Promise<void>;
  getArea3D(area: ChunkArea3D, options?: ChunkAreaReadOptions): Promise<ChunkAreaEntry3D[]>;
  getAreaRaw3D(area: ChunkArea3D, options?: ChunkAreaReadOptions): Promise<ChunkAreaRawEntry3D[]>;
  getArea3DWithSchema(area: ChunkArea3D, options?: ChunkAreaReadOptions): Promise<ChunkAreaMetadata<ChunkAreaEntry3D>>;
  getAreaRaw3DWithSchema(area: ChunkArea3D, options?: ChunkAreaReadOptions): Promise<ChunkAreaMetadata<ChunkAreaRawEntry3D>>;
  setChunkColumns(cx: number, cy: number, columns: readonly string[], state: ChunkStateInput, options?: ChunkPublishOptions): Promise<void>;
  setChunkColumns3D(cx: ChunkAxis, cy: ChunkAxis, cz: ChunkAxis, columns: readonly string[], state: ChunkStateInput, options?: ChunkPublishOptions): Promise<void>;
  setChunkMetadata(cx: number, cy: number, values: Readonly<ChunkRow>, options?: ChunkPublishOptions): Promise<void>;
  setChunkMetadata3D(cx: ChunkAxis, cy: ChunkAxis, cz: ChunkAxis, values: Readonly<ChunkRow>, options?: ChunkPublishOptions): Promise<void>;
}

/**
 * The bound of an index range: an exact bigint for an integer column, a number
 * for a float column, a boolean, or the bytes for text, bytes and bits.
 */
export type ChunkIndexBound = bigint | number | boolean | Buffer;

/** One range of index keys. A null bound is open. */
export interface ChunkIndexRange {
  low: ChunkIndexBound | null;
  includeLow: boolean;
  high: ChunkIndexBound | null;
  includeHigh: boolean;
}

/** The index of a read plan. */
export interface ChunkReadPlanIndex {
  name: string;
  column: string;
  /**
   * The number of leading bytes in the index, or null for an index over whole
   * values. Bounds are cut to it, so a text bound can end inside a character.
   */
  prefix: number | null;
  /** The key bounds to read. An empty list means that no value can match. */
  ranges: ChunkIndexRange[];
}

/** How a read finds its blocks (`EXPLAIN`). A newer server can report other `access`, `reason` and `allowScan` values. */
export interface ChunkReadPlan {
  /** The read, such as `GET BLOCKS`. */
  statement: string;
  table: string;
  /** `scan` walks chunk coordinates. */
  access: "index" | "scan" | (string & {});
  /** The index that fits the condition. A scan also names it when the read cannot use it. */
  index: ChunkReadPlanIndex | null;
  /** The part of the condition that the index bounds do not decide. */
  residual: string | null;
  /** Why the read is a scan, such as `no_index`. */
  reason: string | null;
  /** `reason` in words. The text can change between server versions. */
  detail: string | null;
  /** Whether the read runs only with `allowScan`, or needs it only when the index has too many candidates. */
  allowScan: "needed" | "not_needed" | "on_index_limit" | (string & {});
  /** True if the read as written fails with `INVALID_ARGUMENT` and this `reason`. */
  refused: boolean;
}

/**
 * Reports how a read will find its blocks, without reading a chunk. Each
 * method takes the arguments of the read with the same name. It needs the
 * `explain` feature and the rights of the read, and rejects as the read would
 * for an unknown table or column, a wrong option or a wrong cursor.
 */
export interface ChunkExplain {
  getBlocksByValue(where: ChunkCondition, options?: ChunkBlockLookupOptions): Promise<ChunkReadPlan>;
  getBlocksInRange(range: ChunkBlockRange, where?: ChunkCondition, options?: ChunkBlockRangeOptions): Promise<ChunkReadPlan>;
  getBlocksInRangeUnpaged(range: ChunkBlockRange, where?: ChunkCondition, options?: Omit<ChunkBlockRangeOptions, "limit" | "after">): Promise<ChunkReadPlan>;
  getArea(area: ChunkArea, options?: ChunkAreaReadOptions): Promise<ChunkReadPlan>;
  getArea3D(area: ChunkArea3D, options?: ChunkAreaReadOptions): Promise<ChunkReadPlan>;
  getAreaPage(area: ChunkArea2D, options?: ChunkAreaPageOptions): Promise<ChunkReadPlan>;
  getAreaPage3D(area: ChunkArea3D, options?: ChunkAreaPageOptions3D): Promise<ChunkReadPlan>;
  /** Takes the options of `scanChunksWithOptions` too. */
  scanChunks(options?: ChunkScanDataOptions): Promise<ChunkReadPlan>;
  scanChunks2D(options?: ChunkScanOptions2D): Promise<ChunkReadPlan>;
  scanChunks3D(options?: ChunkScanOptions3D): Promise<ChunkReadPlan>;
  aggregate(selector: ChunkAggregateSelector, functions: readonly ChunkAggregateFunction[], options?: ChunkAggregateOptions): Promise<ChunkReadPlan>;
  aggregateByChunk(selector: ChunkAggregateSelector, functions: readonly ChunkAggregateFunction[], options?: ChunkAggregateOptions): Promise<ChunkReadPlan>;
}

export type ChunkErrorPhase =
  | "connect"
  | "auth"
  | "request"
  | "response"
  | "timeout"
  | "protocol"
  | "tls";

/** One AGGREGATE function: `COUNT(*)`, or SUM, MIN, MAX or AVG of an integer or float block column. */
export type ChunkAggregateFunction =
  | { fn: "count" }
  | { fn: "sum" | "min" | "max" | "avg"; column: string };

/** The chunks AGGREGATE reads: one chunk, a two- or three-dimensional box, or a ball. */
export type ChunkAggregateSelector = { blocks: ChunkBlockRange } | ChunkCheckTableSelector;

export type ChunkCheckTableSelector =
  | { chunk: readonly [ChunkAxis, ChunkAxis] | readonly [ChunkAxis, ChunkAxis, ChunkAxis] }
  | ChunkArea2D
  | ChunkArea3D;

/**
 * An AGGREGATE result: integers (COUNT, integer SUM, MIN and MAX) as exact
 * bigints, doubles as numbers, and null when no present block has a value.
 */
export type ChunkAggregateValue = bigint | number | null;

/** AGGREGATE without BY CHUNK: each function's lowercase name, such as `count(*)` or `sum(height)`, to its result, in request order. */
export type ChunkAggregateResult = Record<string, ChunkAggregateValue>;

/** One AGGREGATE ... BY CHUNK row: a chunk with a present block and its results in request order. */
export interface ChunkAggregateRow { cx: bigint; cy: bigint; cz?: bigint; values: ChunkAggregateValue[] }

/** `SHOW TABLE STATS`. */
export interface ChunkTableStats {
  epoch: string;
  /** The completed revision; null on a read-only server or a fenced table. */
  revision: bigint | null;
  dims: 2 | 3;
  tombstones: bigint;
  retainedDeletionFloor: bigint;
  /** Populated chunks, cached chunks, files and bytes under the table directory, durable slots and open watches; absent on servers that do not report them. */
  chunks?: bigint;
  presentBlocks?: bigint;
  loadedChunks?: bigint;
  files?: bigint;
  diskBytes?: bigint;
  cacheBytes?: bigint;
  historyBytes?: bigint;
  openTransactions?: bigint;
  imageBytes?: bigint;
  walBytes?: bigint;
  archiveBytes?: bigint;
  /** Null when continuous WAL archive usage is disabled or unavailable. */
  walArchiveBytes?: bigint | null;
  walArchiveState?: "disabled" | "available" | "unavailable";
  indexBytes?: bigint;
  feedBytes?: bigint;
  slots?: bigint;
  watches?: bigint;
}

/** One applied migration unit as `SHOW MIGRATIONS` lists it. */
export interface ChunkMigrationRecord {
  name: string;
  appliedMs: bigint;
  /** Null without MANAGES USERS. */
  user: string | null;
  statement: string;
  /** Absent on older servers. */
  outcome?: "applied";
  /** Steps in execution order, or null if the server cannot parse the recorded statement. */
  steps?: string[] | null;
}

export interface ChunkDamage {
  chunk: [bigint, bigint] | [bigint, bigint, bigint];
  file: string;
  code: string;
  detail: string;
}

/** The chunk, box or radius checked by CHECK TABLE. */

export interface ChunkCheckTableResult {
  chunks: bigint;
  damaged: ChunkDamage[];
}

export interface ChunkBackupOptions {
  /** Omit damaged chunks and return their diagnostics. */
  skipDamaged?: boolean;
}

/** `BACKUP TO`: the copied tables and each table's epoch and revision cut. */
export interface ChunkBackupResult {
  tables: bigint;
  files: bigint;
  bytes: bigint;
  cuts: Array<{ table: string; epoch: string; revision: bigint }>;
  /** On a member of a replication group: that member and the last log entry that the backup holds. */
  replication?: { groupId: string; memberId: string; term: bigint; index: bigint };
  /** Present for BACKUP TO ... SKIP DAMAGED, even when no chunks were skipped. */
  skipped?: Array<ChunkDamage & { table: string }>;
}

/** `PROMOTE TABLE`: the new primary and its fork from the follower epoch. */
export interface ChunkPromotionResult {
  table: string;
  epoch: string;
  parentEpoch: string;
  forkRevision: bigint;
}

/** `RESTORE TABLE`: the new table and the backed-up epoch and revision it forks from. */
export interface ChunkRestoreResult {
  table: string;
  epoch: string;
  parentEpoch: string;
  forkRevision: bigint;
  files: bigint;
  bytes: bigint;
  /** Present when `allowSplit` let the restore through: the transactions restored without their other tables. */
  splitTransactions?: bigint[];
}

/** `ALTER USER ... LIMIT`: zero disables a limit; an omitted limit stays as it is. */
export interface ChunkUserLimits {
  maxConnections?: number | bigint;
  statementsPerSec?: number;
}
