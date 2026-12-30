import { ChunkProtocolError } from "./errors.js";
import type { ChunkReply } from "./protocol.js";
import type { ChunkLeadershipTransfer, ChunkReplicationChange, ChunkReplicationCopy, ChunkReplicationGroup, ChunkReplicationGroupInfo, ChunkReplicationVoter, ChunkTableOptionValues } from "./types.js";
import type { ChunkIndexDefinition, ChunkColumn, ChunkServerInfo, ChunkSize, ChunkTableSchema, ChunkValue, ChunkSchemaVersion, ChunkFeatureStatus, ChunkStatus, ChunkTableStatus, ChunkPosition } from "./types.js";
import { formatColumnType, parseColumnType, valueFromReply } from "./values.js";

/** A table schema and what the chunk form needs beyond `DESCRIBE`'s public fields. */
export interface TableLayout {
  schema: ChunkTableSchema;
  /**
   * Per column, its id from `DESCRIBE`: the chunk form's `text` and `bytes`
   * entries name their column by it. Ids are never reused within a table.
   */
  ids: number[];
  chunkColumnIds?: number[];
}

function malformed(what: string, command: string): ChunkProtocolError {
  return new ChunkProtocolError(`malformed ${command} reply: ${what}`, { phase: "protocol", command });
}

/** The entries of a map reply by their string keys. */
export function mapOf(reply: ChunkReply, command: string): Map<string, ChunkReply> {
  if (reply.type !== "map") {
    throw malformed(`expected a map, got ${reply.type}`, command);
  }
  const entries = new Map<string, ChunkReply>();
  for (const [key, value] of reply.entries) {
    if (key.type === "bulk") {
      entries.set(key.value.toString("utf8"), value);
    } else if (key.type === "simple") {
      entries.set(key.value, value);
    } else {
      throw malformed(`a ${key.type} map key`, command);
    }
  }
  return entries;
}

export function field(entries: Map<string, ChunkReply>, key: string, command: string): ChunkReply {
  const value = entries.get(key);
  if (value === undefined) {
    throw malformed(`no ${key}`, command);
  }
  return value;
}

export function integerOf(reply: ChunkReply, what: string, command: string): number {
  if (reply.type !== "integer" || reply.value > BigInt(Number.MAX_SAFE_INTEGER) || reply.value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw malformed(`${what} is not an integer`, command);
  }
  return Number(reply.value);
}

export function textOf(reply: ChunkReply, what: string, command: string): string {
  if (reply.type === "bulk") {
    return reply.value.toString("utf8");
  }
  if (reply.type === "simple") {
    return reply.value;
  }
  throw malformed(`${what} is not a string`, command);
}

// A byte or time limit can exceed the safe integer range.
function limitOf(reply: ChunkReply, what: string, command: string): number {
  return what.startsWith("request_id_") && reply.type === "integer" && reply.value > BigInt(Number.MAX_SAFE_INTEGER)
    ? Number.MAX_SAFE_INTEGER : integerOf(reply, what, command);
}

export function booleanOf(reply: ChunkReply, what: string, command: string): boolean {
  if (reply.type !== "boolean") {
    throw malformed(`${what} is not a boolean`, command);
  }
  return reply.value;
}

function sizeOf(reply: ChunkReply, what: string, command: string, dims: number, maximum: number): ChunkSize {
  if (reply.type !== "array" || reply.items.length < dims) {
    throw malformed(`${what} does not contain ${dims} dimensions`, command);
  }
  const size = {
    width: integerOf(reply.items[0], what, command),
    height: integerOf(reply.items[1], what, command),
    ...(dims === 3 ? { depth: integerOf(reply.items[2], what, command) } : {}),
  };
  if (Object.values(size).some((side) => side <= 0 || side > maximum)) throw malformed(`${what} has invalid dimensions`, command);
  return size;
}

function groupFields(reply: ChunkReply, command: string): Map<string, ChunkReply> {
  const fields = mapOf(reply, command);
  if (reply.type === "map" && fields.size !== reply.entries.length) throw malformed("duplicate group field", command);
  return fields;
}

export const MEMBER_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const GROUP_ROLES = new Set(["leader", "follower", "candidate", "learner", "joining", "removed", "fenced"]);

/** A group ID or member identity: 16 nonzero bytes in lowercase hex. */
export function identityOf(fields: Map<string, ChunkReply>, key: string, command: string): string {
  const id = textOf(field(fields, key, command), key, command);
  if (!/^[0-9a-f]{32}$/.test(id) || /^0+$/.test(id)) throw malformed(`invalid ${key}`, command);
  return id;
}

function groupInfo(fields: Map<string, ChunkReply>, command: string): ChunkReplicationGroupInfo {
  const text = (key: string) => textOf(field(fields, key, command), key, command);
  const state = text("state");
  if (state === "standalone") return { state };
  const optional = (key: string) => fields.has(key) ? text(key) : undefined;
  if (state === "waiting" || state === "joining") {
    const memberId = optional("member_id"), endpoint = optional("endpoint"), reason = optional("reason"), detail = optional("detail");
    return { state, ...(memberId !== undefined && { memberId }), ...(endpoint !== undefined && { endpoint }),
      ...(reason !== undefined && { reason }), ...(detail !== undefined && { detail }) };
  }
  if (state !== "bootstrapped") {
    // A server newer than this client.
    const reason = optional("reason");
    return { state: "other", reported: state, ...(reason !== undefined && { reason }) };
  }
  const writesFenced = booleanOf(field(fields, "writes_fenced", command), "writes_fenced", command);
  const groupId = identityOf(fields, "group_id", command), identity = identityOf(fields, "identity", command);
  const memberId = text("member_id"), genesis = text("genesis");
  if (!MEMBER_ID.test(memberId) || !/^[0-9a-f]{64}$/.test(genesis) || /^0+$/.test(genesis)) {
    throw malformed("invalid replication group identity", command);
  }
  const info: Extract<ChunkReplicationGroupInfo, { state: "bootstrapped" }> = { state, writesFenced, groupId, memberId, identity, genesis,
    configurationIndex: uint64Of(field(fields, "configuration_index", command), "configuration_index", command, false) };
  if (fields.has("term")) info.term = uint64Of(field(fields, "term", command), "term", command);
  if (fields.has("role")) {
    const role = text("role");
    const leaderId = text("leader_id");
    if (info.term === undefined || (leaderId !== "" && !MEMBER_ID.test(leaderId)) ||
        (role === "leader" && (leaderId !== memberId || info.term === 0n))) {
      throw malformed("invalid election fields", command);
    }
    Object.assign(info, { role, leaderId, leaderEndpoint: text("leader_endpoint") });
  }
  // No route takes a member with a role that this client does not know.
  if (!writesFenced && info.role !== "leader" && (info.role === undefined || GROUP_ROLES.has(info.role))) {
    throw malformed("invalid replication group write fence", command);
  }
  return info;
}

export function parseReplicationGroup(reply: ChunkReply): ChunkReplicationGroup {
  const command = "SHOW REPLICATION GROUP";
  const fields = groupFields(reply, command);
  const info = groupInfo(fields, command);
  if (info.state !== "bootstrapped") return info;
  const members = (key: string): ChunkReplicationVoter[] => {
    const list = field(fields, key, command);
    if (list.type !== "array" || list.items.length > 64) throw malformed(`invalid ${key}`, command);
    const seen = new Set<string>();
    return list.items.map((entry) => {
      const member = groupFields(entry, command);
      const text = (name: string) => textOf(field(member, name, command), name, command);
      const memberId = text("member_id"), identity = identityOf(member, "identity", command), endpoint = text("endpoint");
      // A member and the voter it replaces can share the ID, never the identity.
      if (!MEMBER_ID.test(memberId) || seen.has(identity)) throw malformed(`invalid member in ${key}`, command);
      seen.add(identity);
      return { memberId, identity, endpoint, ...(member.has("replaces") && { replaces: identityOf(member, "replaces", command) }),
        ...(member.has("wants_vote") && { wantsVote: booleanOf(field(member, "wants_vote", command), "wants_vote", command) }) };
    });
  };
  const voters = members("voters");
  // A joining member does not have the log of its group yet.
  if (voters.length === 0 && info.role !== "joining") throw malformed("invalid voters", command);
  const group: Extract<ChunkReplicationGroup, { state: "bootstrapped" }> = { ...info, voters };
  if (fields.has("incoming_voters")) group.incomingVoters = members("incoming_voters");
  if (fields.has("learners")) group.learners = members("learners");
  if (fields.has("joining")) group.joining = members("joining");
  if (fields.has("voted_for")) group.votedFor = textOf(field(fields, "voted_for", command), "voted_for", command);
  // A log position is a term and an index. One without the other is malformed.
  for (const [term, index, termName, indexName] of [["commit_term", "commit_index", "commitTerm", "commitIndex"],
    ["last_term", "last_index", "lastTerm", "lastIndex"]] as const) {
    if (!fields.has(term) && !fields.has(index)) continue;
    group[termName] = uint64Of(field(fields, term, command), term, command);
    group[indexName] = uint64Of(field(fields, index, command), index, command);
  }
  if (fields.has("applied_index")) group.appliedIndex = uint64Of(field(fields, "applied_index", command), "applied_index", command);
  for (const [name, key] of [["durable_index", "durableIndex"], ["applied_durable_index", "appliedDurableIndex"]] as const) {
    if (fields.has(name)) group[key] = uint64Of(field(fields, name, command), name, command);
  }
  if (fields.has("failures_tolerated")) {
    group.failuresTolerated = Number(uint64Of(field(fields, "failures_tolerated", command), "failures_tolerated", command));
  }
  for (const [name, key] of [["entry_version", "entryVersion"], ["known_features", "knownFeatures"],
    ["log_entry_version", "logEntryVersion"], ["log_features", "logFeatures"]] as const) {
    if (fields.has(name)) group[key] = uint64Of(field(fields, name, command), name, command);
  }
  if (fields.has("copy")) group.copy = copyOf(field(fields, "copy", command), command);
  if (fields.has("pending_changes")) {
    const list = field(fields, "pending_changes", command);
    if (list.type !== "array") throw malformed("invalid pending_changes", command);
    group.pendingChanges = list.items.map((item) => pendingChange(groupFields(item, command), command));
  }
  if (fields.has("peer_secret_digests")) {
    const list = field(fields, "peer_secret_digests", command);
    if (list.type !== "array") throw malformed("invalid peer_secret_digests", command);
    group.peerSecretDigests = list.items.map((digest) => textOf(digest, "peer_secret_digests", command));
  }
  if (fields.has("progress")) {
    const list = field(fields, "progress", command);
    if (list.type !== "array" || list.items.length > 64) throw malformed("invalid progress", command);
    group.progress = list.items.map((item) => {
      const member = groupFields(item, command);
      // NULL if the member has not told this leader.
      const version = (key: string) => nullable(field(member, key, command), key, command);
      return { memberId: textOf(field(member, "member_id", command), "member_id", command),
        identity: identityOf(member, "identity", command),
        connected: booleanOf(field(member, "connected", command), "connected", command),
        matchedIndex: uint64Of(field(member, "matched_index", command), "matched_index", command),
        appliedIndex: uint64Of(field(member, "applied_index", command), "applied_index", command),
        needsSnapshot: booleanOf(field(member, "needs_snapshot", command), "needs_snapshot", command),
        ...(member.has("entry_version") && { entryVersion: version("entry_version") }),
        ...(member.has("known_features") && { knownFeatures: version("known_features") }),
        ...(member.has("copy") && { copy: copyOf(field(member, "copy", command), command) }) };
    });
  }
  return group;
}

function nullable(reply: ChunkReply, what: string, command: string): bigint | null {
  return reply.type === "null" ? null : uint64Of(reply, what, command);
}

function copyOf(reply: ChunkReply, command: string): ChunkReplicationCopy | null {
  if (reply.type === "null") return null;
  const fields = groupFields(reply, command);
  const number = (key: string) => uint64Of(field(fields, key, command), key, command);
  const total = (key: string) => nullable(field(fields, key, command), key, command);
  return { state: textOf(field(fields, "state", command), "state", command), bytes: number("bytes"), totalBytes: total("total_bytes"),
    files: number("files"), totalFiles: total("total_files"), failedTries: Number(number("failed_tries")), idleMs: Number(number("idle_ms")) };
}

function pendingChange(fields: Map<string, ChunkReply>, command: string): ChunkReplicationChange {
  const text = (key: string) => textOf(field(fields, key, command), key, command);
  const kind = text("kind"), state = text("state"), from = fields.get("from_configuration");
  if (kind !== "join" && kind !== "add" && kind !== "remove" && kind !== "replace") {
    // It can have other fields, or these ones with another meaning.
    const known = (key: string) => fields.get(key)?.type === "bulk" ? text(key) : undefined;
    const memberId = known("member_id"), identity = known("identity"), successorId = known("successor_id"), successorIdentity = known("successor_identity");
    return { kind, state, ...(memberId !== undefined && { memberId }), ...(identity !== undefined && { identity }),
      ...(successorId !== undefined && { successorId }), ...(successorIdentity !== undefined && { successorIdentity }),
      fromConfiguration: from?.type === "integer" && from.value >= 0n ? from.value : null };
  }
  const member = (key: string) => {
    const id = text(key);
    if (!MEMBER_ID.test(id)) throw malformed(`invalid ${key} in pending_changes`, command);
    return id;
  };
  return { kind, state, memberId: member("member_id"), identity: identityOf(fields, "identity", command),
    ...(kind === "replace" && { successorId: member("successor_id"), successorIdentity: identityOf(fields, "successor_identity", command) }),
    fromConfiguration: from === undefined ? null : nullable(from, "from_configuration", command) };
}

export function parseLeadershipTransfer(reply: ChunkReply, command: string): ChunkLeadershipTransfer {
  const fields = mapOf(reply, command);
  const leaderId = textOf(field(fields, "leader_id", command), "leader_id", command);
  if (!MEMBER_ID.test(leaderId)) throw malformed("invalid leader_id", command);
  return { leaderId, leaderEndpoint: textOf(field(fields, "leader_endpoint", command), "leader_endpoint", command),
    term: uint64Of(field(fields, "term", command), "term", command) };
}

export function parseServerInfo(reply: ChunkReply): ChunkServerInfo {
  const command = "HELLO";
  const entries = mapOf(reply, command);
  const integer = (key: string) => integerOf(field(entries, key, command), key, command);
  const signature = field(entries, "server_signature", command);
  const replication = entries.has("replication") ? groupFields(field(entries, "replication", command), command) : undefined;
  const group = replication?.has("group") ? groupInfo(groupFields(field(replication, "group", command), command), command) : undefined;
  if (group !== undefined && reply.type === "map" && entries.size !== reply.entries.length) throw malformed("duplicate HELLO field", command);
  const role = replication === undefined ? undefined : textOf(field(replication, "role", command), "role", command);
  if (role !== undefined && role !== "primary" && role !== "follower" && role !== "mixed" && role !== "unknown") {
    throw malformed("invalid replication role", command);
  }
  return {
    protocol: integer("protocol"),
    serverVersion: textOf(field(entries, "server_version", command), "server_version", command),
    maxLineBytes: integer("max_line_bytes"),
    maxParameters: integer("max_parameters"),
    maxAreaChunks: integer("max_area_chunks"),
    maxResponseBytes: integer("max_response_bytes"),
    maxScanLimit: integer("max_scan_limit"),
    serverSignature: signature.type === "null" ? null : textOf(signature, "server_signature", command),
    ...(replication === undefined || role === undefined ? {} : { replication: { role,
      readOnly: booleanOf(field(replication, "read_only", command), "read_only", command),
      ...(group && { group }) } }),
    ...(entries.has("connection_id") ? { connectionId: uint64Of(field(entries, "connection_id", command), "connection_id", command, false) } : {}),
    ...(entries.has("features") ? { features: stringArray(field(entries, "features", command), command) } : {}),
    ...(entries.has("options") ? { options: Object.fromEntries([...mapOf(field(entries, "options", command), command)].filter(([key]) => ["client_name", "statement_timeout_ms", "default_tag", "block_value_lookup"].includes(key)).map(([key, value]) => [key, optionValue(value, command, key)])) } : {}),
    ...(entries.has("not_applied") ? { notApplied: Object.fromEntries([...mapOf(field(entries, "not_applied", command), command)].map(([key, value]) => [key, { reason: textOf(field(mapOf(value, command), "reason", command), "reason", command) }])) } : {}),
    ...(entries.has("idle_timeout_ms") ? { idleTimeoutMs: integer("idle_timeout_ms") } : {}),
    ...(entries.has("limits") ? { limits: Object.fromEntries([...mapOf(field(entries, "limits", command), command)].filter(([key]) => ["max_area_chunks", "max_area_response_bytes", "txn_max_written_chunks", "txn_max_read_chunks", "max_watches", "max_returning_rows", "max_expression_nodes", "max_message_bytes", "request_id_window_ms", "request_id_max_bytes"].includes(key)).map(([key, value]) => [key, limitOf(value, key, command)])) } : {}),
  };
}

function parseColumn(reply: ChunkReply, command: string): { column: ChunkColumn; id: number } {
  const entries = mapOf(reply, command);
  const name = textOf(field(entries, "name", command), "a column name", command);
  const typeName = textOf(field(entries, "type", command), `the type of ${name}`, command);
  let type;
  try {
    type = parseColumnType(typeName);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    type = { kind: "unknown" as const, name: typeName };
  }
  const column: ChunkColumn = {
    name,
    type,
    typeName: formatColumnType(type),
    nullable: booleanOf(field(entries, "null", command), `null of ${name}`, command),
    required: booleanOf(field(entries, "required", command), `required of ${name}`, command),
    default: null,
  };
  const defaultValue = field(entries, "default", command);
  if (type.kind === "u" && type.bits === 64 && defaultValue.type === "bulk" && defaultValue.value.toString("utf8") === "COMMIT_TIME") {
    if (column.nullable) throw malformed("DEFAULT COMMIT_TIME requires a non-null column", command);
    column.defaultCommitTime = true;
  } else {
    column.default = valueFromReply(column, defaultValue);
  }
  return { column, id: integerOf(field(entries, "id", command), `the id of ${name}`, command) };
}

/** Column descriptions shared by DESCRIBE and WATCH schema events. */
export function parseColumns(reply: ChunkReply, command: string, allowEmpty = false): ChunkColumn[] {
  if (reply.type !== "array" || (reply.items.length === 0 && !allowEmpty)) {
    throw malformed("columns is not a nonempty array", command);
  }
  const names = new Set<string>();
  const ids = new Set<number>();
  return reply.items.map((item) => {
    const { column, id } = parseColumn(item, command);
    if (id <= 0 || id > 0xffff_ffff || names.has(column.name) || ids.has(id)) {
      throw malformed("invalid or duplicate column name/id", command);
    }
    names.add(column.name);
    ids.add(id);
    return column;
  });
}

export function parseDescribe(reply: ChunkReply, command = "DESCRIBE"): TableLayout {
  const entries = mapOf(reply, command);
  const columnsReply = field(entries, "columns", command);
  if (columnsReply.type !== "array") {
    throw malformed("columns is not an array", command);
  }
  const parsed = columnsReply.items.map((item) => parseColumn(item, command));
  parseColumns(columnsReply, command);
  const chunkColumnsReply = entries.get("chunk_columns");
  const chunkParsed = chunkColumnsReply?.type === "array" ? chunkColumnsReply.items.map((item) => parseColumn(item, command)) : [];
  if (chunkColumnsReply !== undefined) parseColumns(chunkColumnsReply, command, true);
  const dims = entries.has("dims") ? integerOf(field(entries, "dims", command), "dims", command) : 2;
  if (dims !== 2 && dims !== 3) throw malformed("dims is neither two nor three", command);
  const chunk = sizeOf(field(entries, "chunk", command), "chunk", command, dims, 4096);
  const large = sizeOf(field(entries, "large", command), "large", command, dims, 1_000_000);
  if (chunk.width * chunk.height * (chunk.depth ?? 1) > 1_048_576) throw malformed("chunk has too many blocks", command);
  const options = mapOf(field(entries, "options", command), command);
  const option = (key: string) => field(options, key, command);
  const follower = options.has("follower");
  if (follower && !booleanOf(option("follower"), "follower", command)) throw malformed("follower must be true when present", command);
  const version = schemaVersionOf(field(entries, "version", command), command);
  const slotMaxBytes = uint64Of(option("slot_max_bytes"), "slot_max_bytes", command);
  return {
    schema: {
      table: textOf(field(entries, "table", command), "table", command),
      ...(entries.has("epoch") ? { epoch: epochOf(field(entries, "epoch", command), command) } : {}),
      ...(entries.has("revision") ? { revision: field(entries, "revision", command).type === "null" ? null : uint64Of(field(entries, "revision", command), "revision", command) } : {}),
      ...(entries.has("dims") ? { dims } : {}),
      ...(entries.has("fenced") ? { fenced: textOf(field(entries, "fenced", command), "fenced", command) } : {}),
      ...(chunkColumnsReply !== undefined ? { chunkColumns: chunkParsed.map(({ column }) => column) } : {}),
      ...(entries.has("indexes") ? { indexes: indexesOf(field(entries, "indexes", command), command) } : {}),
      ...(entries.has("checks") ? { checks: checksOf(field(entries, "checks", command), command) } : {}),
      version,
      columns: parsed.map(({ column }) => column),
      chunk,
      large,
      options: withExactSlotBudget(slotMaxBytes, command, {
        durabilityMode: textOf(option("durability_mode"), "durability_mode", command),
        checkpointUpdates: integerOf(option("checkpoint_updates"), "checkpoint_updates", command),
        checkpointWalBytes: integerOf(option("checkpoint_wal_bytes"), "checkpoint_wal_bytes", command),
        walGroupCommitUpdates: integerOf(option("wal_group_commit_updates"), "wal_group_commit_updates", command),
        checkpointCompression: textOf(option("checkpoint_compression"), "checkpoint_compression", command),
        varMaxChunkBytes: integerOf(option("var_max_chunk_bytes"), "var_max_chunk_bytes", command),
        feedBufferBytes: integerOf(option("feed_buffer_bytes"), "feed_buffer_bytes", command),
        slotMaxBytes: Number(slotMaxBytes),
        ...(follower ? { follower: true as const } : {}),
        ...(options.has("expire_column") ? { expireColumn: textOf(option("expire_column"), "expire_column", command) } : {}),
        ...(options.has("max_disk_bytes") ? { maxDiskBytes: uint64Of(option("max_disk_bytes"), "max_disk_bytes", command, false) } : {}),
      }),
    },
    ids: parsed.map(({ id }) => id),
    ...(chunkColumnsReply !== undefined ? { chunkColumnIds: chunkParsed.map(({ id }) => id) } : {}),
  };
}

const MAX_UINT64 = (1n << 64n) - 1n;
const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;

export function uint64Of(reply: ChunkReply, what: string, command: string, zero = true): bigint {
  if (reply.type !== "integer" || reply.value < (zero ? 0n : 1n) || reply.value > MAX_UINT64) {
    throw malformed(`${what} is not uint64`, command);
  }
  return reply.value;
}

export function isInt64(value: bigint): boolean {
  return value >= MIN_INT64 && value <= MAX_INT64;
}

export function int64Of(reply: ChunkReply, what: string, command: string): bigint {
  if (reply.type !== "integer" || !isInt64(reply.value)) throw malformed(`${what} is not int64`, command);
  return reply.value;
}

export function epochOf(reply: ChunkReply, command: string): string {
  const epoch = textOf(reply, "epoch", command);
  if (!/^[0-9a-f]{32}$/i.test(epoch)) throw malformed("invalid epoch", command);
  return epoch.toLowerCase();
}

export function parsePosition(reply: ChunkReply, command: string): ChunkPosition {
  const fields = mapOf(reply, command);
  return { epoch: epochOf(field(fields, "epoch", command), command),
    revision: uint64Of(field(fields, "revision", command), "revision", command) };
}

function stringArray(reply: ChunkReply, command: string): string[] {
  if (reply.type !== "array") throw malformed("expected a string array", command);
  return reply.items.map((item) => textOf(item, "feature", command));
}

function optionValue(reply: ChunkReply, command: string, key: string): ChunkValue {
  if (key === "block_value_lookup") return booleanOf(reply, key, command);
  if (key === "statement_timeout_ms") {
    const value = uint64Of(reply, key, command);
    if (value > 86400000n) throw malformed("statement_timeout_ms exceeds 86400000", command);
    return Number(value);
  }
  if (reply.type === "bulk") return key === "client_name" ? reply.value.toString("utf8") : Buffer.from(reply.value);
  if (reply.type === "null") return null;
  if (["integer", "double", "boolean", "simple"].includes(reply.type) && "value" in reply) {
    if (typeof reply.value === "bigint" && reply.value >= BigInt(Number.MIN_SAFE_INTEGER) && reply.value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(reply.value);
    return reply.value as ChunkValue;
  }
  throw malformed("invalid session option value", command);
}

export function schemaVersionOf(reply: ChunkReply, command: string): ChunkSchemaVersion {
  const version = uint64Of(reply, "schema version", command);
  return version <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(version) : version;
}

export function parseStatus(reply: ChunkReply): ChunkStatus {
  const command = "SHOW STATUS";
  const entries = mapOf(reply, command);
  const feature = (reply: ChunkReply): ChunkFeatureStatus => {
    const values = mapOf(reply, command);
    return { enabled: stringArray(field(values, "enabled", command), command),
      compat: uint64Of(field(values, "compat", command), "compat", command),
      roCompat: uint64Of(field(values, "ro_compat", command), "ro_compat", command),
      incompat: uint64Of(field(values, "incompat", command), "incompat", command) };
  };
  const tables = field(entries, "tables", command);
  if (tables.type !== "array") throw malformed("tables is not an array", command);
  const status: ChunkStatus = { directory: feature(field(entries, "directory", command)), tables: tables.items.map((item) => {
    const values = mapOf(item, command);
    const table: ChunkTableStatus = { name: textOf(field(values, "name", command), "name", command), ...feature(item) };
    if (values.has("state")) {
      const state = textOf(field(values, "state", command), "state", command), reason = field(values, "reason", command);
      if (state !== "ok" && state !== "fenced" && state !== "frozen") throw malformed("invalid table state", command);
      table.state = state;
      table.reason = reason.type === "null" ? null : textOf(reason, "reason", command);
      if ((state !== "ok") !== (table.reason !== null)) throw malformed("table state and reason disagree", command);
    }
    if (values.has("role")) {
      const role = textOf(field(values, "role", command), "role", command);
      if (role !== "primary" && role !== "follower") throw malformed("invalid table role", command);
      table.role = role;
    }
    if (values.has("epoch")) table.epoch = epochOf(field(values, "epoch", command), command);
    return table;
  }), activationPending: booleanOf(field(entries, "activation_pending", command), "activation_pending", command) };
  if (entries.has("version")) status.version = textOf(field(entries, "version", command), "version", command);
  if (entries.has("uptime_ms")) status.uptimeMs = uint64Of(field(entries, "uptime_ms", command), "uptime_ms", command);
  if (entries.has("read_only")) status.readOnly = booleanOf(field(entries, "read_only", command), "read_only", command);
  if (entries.has("fenced")) {
    const fenced = field(entries, "fenced", command);
    if (fenced.type !== "array") throw malformed("fenced is not an array", command);
    status.fenced = fenced.items.map((item) => {
      const values = mapOf(item, command);
      return { name: textOf(field(values, "name", command), "name", command), reason: textOf(field(values, "reason", command), "reason", command) };
    });
  }
  if (entries.has("archive")) {
    const archive = mapOf(field(entries, "archive", command), command);
    const mode = textOf(field(archive, "mode", command), "archive mode", command);
    if (mode !== "dir" && mode !== "command") throw malformed("invalid archive mode", command);
    const error = field(archive, "error", command);
    const sealed = field(archive, "tables", command);
    if (sealed.type !== "array") throw malformed("archive tables is not an array", command);
    status.archive = {
      mode,
      lastSealMs: uint64Of(field(archive, "last_seal_ms", command), "last_seal_ms", command),
      lastTxn: uint64Of(field(archive, "last_txn", command), "last_txn", command),
      error: error.type === "null" ? null : textOf(error, "archive error", command),
      stagedBytes: uint64Of(field(archive, "staged_bytes", command), "staged_bytes", command),
      tables: sealed.items.map((item) => {
        const values = mapOf(item, command);
        return {
          name: textOf(field(values, "name", command), "archive table name", command),
          revision: uint64Of(field(values, "revision", command), "archive table revision", command),
          ...(values.has("time_bound_ms") ? { timeBoundMs: uint64Of(field(values, "time_bound_ms", command), "time_bound_ms", command) } : {}),
        };
      }),
    };
  }
  const catalog = entries.get("applied_catalog");
  if (catalog !== undefined) status.appliedCatalog = catalog.type === "null" ? null : parsePosition(catalog, command);
  return status;
}

export function indexesOf(reply: ChunkReply, command: string): ChunkIndexDefinition[] {
  if (reply.type !== "array") throw malformed("indexes is not an array", command);
  return reply.items.map((item) => {
    const values = mapOf(item, command);
    const prefix = field(values, "prefix", command);
    const progress = values.has("chunks_done") || values.has("chunks_total") ? {
      chunksDone: uint64Of(field(values, "chunks_done", command), "chunks_done", command),
      chunksTotal: uint64Of(field(values, "chunks_total", command), "chunks_total", command),
    } : undefined;
    if (progress !== undefined && progress.chunksDone > progress.chunksTotal) throw malformed("index progress exceeds its total", command);
    return {
      name: textOf(field(values, "name", command), "index name", command),
      column: textOf(field(values, "column", command), "indexed column", command),
      prefix: prefix.type === "null" ? null : uint64Of(prefix, "index prefix", command),
      state: textOf(field(values, "state", command), "index state", command),
      ...progress,
    };
  });
}

export function checksOf(reply: ChunkReply, command: string): Array<{ name: string; expression: string }> {
  if (reply.type !== "array") throw malformed("checks is not an array", command);
  return reply.items.map((item) => {
    const values = mapOf(item, command);
    return { name: textOf(field(values, "name", command), "check name", command), expression: textOf(field(values, "expression", command), "check expression", command) };
  });
}

/** Keeps the schema readable when the number field cannot hold the budget, without returning a rounded value. */
function withExactSlotBudget(exact: bigint, command: string, options: ChunkTableOptionValues): ChunkTableOptionValues {
  if (exact <= BigInt(Number.MAX_SAFE_INTEGER)) return options;
  // Not enumerable, so copying or printing the options does not throw.
  return Object.defineProperty({ ...options, slotMaxBytesExact: exact }, "slotMaxBytes", {
    enumerable: false,
    get(): number {
      throw new ChunkProtocolError("slotMaxBytes exceeds Number.MAX_SAFE_INTEGER; read slotMaxBytesExact", { phase: "protocol", command });
    },
  });
}
