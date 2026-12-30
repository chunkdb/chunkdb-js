import { withinClause } from "./area-page.js";
import { blockBounds } from "./block-lookup.js";
import { ChunkProtocolError } from "./errors.js";
import type { ChunkReply } from "./protocol.js";
import { epochOf, identityOf, int64Of, mapOf, textOf, uint64Of } from "./schema.js";
import type {
  ChunkAggregateFunction,
  ChunkAggregateResult,
  ChunkAggregateRow,
  ChunkAggregateSelector,
  ChunkAggregateValue,
  ChunkAxis,
  ChunkBackupResult,
  ChunkCheckTableResult,
  ChunkDamage,
  ChunkMigrationRecord,
  ChunkPromotionResult,
  ChunkRestoreResult,
  ChunkRight,
  ChunkUser,
  ChunkTableStats,
  ChunkUserLimits,
} from "./types.js";
import { checkInt64Coordinate, checkName, formatLiteral, requestError } from "./values.js";

const AGGREGATE = "AGGREGATE";
const AGGREGATE_FUNCTIONS = new Set(["count", "sum", "min", "max", "avg"]);

export const RAW_SESSION_STATEMENT = /^[ \t]*(?:BEGIN|COMMIT|ROLLBACK|WATCH|UNWATCH|ACK|HELLO|AUTH)\b/i;
export const RAW_PEER_STATEMENT = /^[ \t]*REPLICATION\b/i;
export const RAW_BACKUP_STREAM = /^[ \t]*BACKUP[ \t]+STREAM\b/i;

export function unsupportedBackupStream(): ChunkProtocolError {
  return requestError("BACKUP STREAM is unsupported by execute(). Use backup(destination) for server-side backup", "BACKUP STREAM");
}

export function unsupportedPeerStatement(): ChunkProtocolError {
  return requestError("statements between group members are not available in this client", "REPLICATION");
}

const TABLE_STATEMENT = /^[ \t]*(?:CREATE[ \t]+TABLE[ \t]+(?:IF[ \t]+NOT[ \t]+EXISTS[ \t]+)?|ALTER[ \t]+TABLE[ \t]+|DROP[ \t]+TABLE[ \t]+(?:IF[ \t]+EXISTS[ \t]+)?|(?:PROMOTE|RECOVER)[ \t]+TABLE[ \t]+)([a-z_][a-z0-9_]*)/i;
const INDEX_STATEMENT = /^[ \t]*(?:CREATE[ \t]+INDEX[ \t]+(?:IF[ \t]+NOT[ \t]+EXISTS[ \t]+)?|DROP[ \t]+INDEX[ \t]+(?:IF[ \t]+EXISTS[ \t]+)?)[a-z_][a-z0-9_]*[ \t]+ON[ \t]+([a-z_][a-z0-9_]*)/i;
const MULTI_TABLE_DDL = /^[ \t]*(?:RESTORE[ \t]+TABLE|SWAP[ \t]+TABLES|MIGRATE|APPLY[ \t]+CATALOG|ALTER[ \t]+TABLE[ \t]+[a-z_][a-z0-9_]*[ \t]+RENAME[ \t]+TO)\b/i;

/** The cache entry a raw statement can change, "*" for all tables, or null for none. */
export function schemaChanges(statement: string): string | null {
  if (MULTI_TABLE_DDL.test(statement)) return "*";
  return (TABLE_STATEMENT.exec(statement) ?? INDEX_STATEMENT.exec(statement))?.[1].toLowerCase() ?? null;
}

function malformed(message: string, command: string): never {
  throw new ChunkProtocolError(`malformed ${command} reply: ${message}`, { phase: "protocol", command });
}

function point(values: readonly ChunkAxis[], names: readonly string[]): string {
  return values.map((value, index) => checkInt64Coordinate(value, names[index]).toString()).join(" ");
}

/** A chunk, box or radius selector shared by AGGREGATE and CHECK TABLE. */
export function aggregateSelector(selector: ChunkAggregateSelector, command = AGGREGATE): string {
  if ("blocks" in selector) {
    const [first, last] = blockBounds(selector.blocks, selector.blocks[0].length, command);
    return `BLOCKS ${first.join(" ")} TO ${last.join(" ")}`;
  }
  if ("chunk" in selector) {
    const chunk = selector.chunk;
    if (chunk.length !== 2 && chunk.length !== 3) throw requestError("a chunk needs two or three coordinates", command);
    return `CHUNK ${point(chunk, ["cx", "cy", "cz"])}`;
  }
  if ("radius" in selector) {
    const radius = checkInt64Coordinate(selector.radius, "radius");
    if (radius < 0n) throw requestError("radius must be non-negative", command);
    const center = "cz" in selector ? [selector.cx, selector.cy, selector.cz] : [selector.cx, selector.cy];
    return `AREA AROUND ${point(center, ["cx", "cy", "cz"])} RADIUS ${radius}${withinClause(selector, center.length, command)}`;
  }
  const [from, to] = "cz0" in selector
    ? [[selector.cx0, selector.cy0, selector.cz0], [selector.cx1, selector.cy1, selector.cz1]]
    : [[selector.cx0, selector.cy0], [selector.cx1, selector.cy1]];
  return `AREA ${point(from, ["cx0", "cy0", "cz0"])} TO ${point(to, ["cx1", "cy1", "cz1"])}${withinClause(selector, from.length, command)}`;
}

/** The function list of an AGGREGATE statement. */
export function aggregateFunctions(functions: readonly ChunkAggregateFunction[]): string {
  if (functions.length === 0) throw requestError("AGGREGATE needs at least one function", AGGREGATE);
  return functions.map((item) => {
    if (!AGGREGATE_FUNCTIONS.has(item.fn)) throw requestError(`unknown aggregate function ${JSON.stringify(item.fn)}`, AGGREGATE);
    if (item.fn === "count") return "COUNT(*)";
    return `${item.fn.toUpperCase()}(${checkName(item.column, "a column name")})`;
  }).join(", ");
}

function aggregateValue(reply: ChunkReply, command: string): ChunkAggregateValue {
  switch (reply.type) {
    case "integer":
    case "double":
      return reply.value;
    case "null":
      return null;
    default:
      return malformed(`a ${reply.type} result`, command);
  }
}

export function parseAggregate(reply: ChunkReply, names: readonly string[]): ChunkAggregateResult {
  if (reply.type !== "map") return malformed("expected a map of results", AGGREGATE);
  const expected = new Set(names);
  const result: ChunkAggregateResult = {};
  for (const [key, value] of reply.entries) {
    const name = textOf(key, "function name", AGGREGATE);
    if (!expected.has(name)) continue;
    if (Object.hasOwn(result, name)) return malformed(`duplicate ${name}`, AGGREGATE);
    result[name] = aggregateValue(value, AGGREGATE);
  }
  if (Object.keys(result).length !== names.length) return malformed("missing requested function result", AGGREGATE);
  return result;
}

export function parseAggregateRows(reply: ChunkReply, count: number, dims: number): ChunkAggregateRow[] {
  if (reply.type !== "array") return malformed("expected an array of rows", AGGREGATE);
  return reply.items.map((item) => {
    if (item.type !== "array" || item.items.length < dims + count) return malformed("a row with the wrong length", AGGREGATE);
    const axes = item.items.slice(0, dims).map((axis) => int64Of(axis, "coordinate", AGGREGATE));
    const values = item.items.slice(dims, dims + count).map((value) => aggregateValue(value, AGGREGATE));
    return { cx: axes[0], cy: axes[1], ...(dims === 3 ? { cz: axes[2] } : {}), values };
  });
}

function fieldOf(fields: Map<string, ChunkReply>, key: string, command: string): ChunkReply {
  const value = fields.get(key);
  if (value === undefined) return malformed(`no ${key}`, command);
  return value;
}

export function parseTableStats(reply: ChunkReply): ChunkTableStats {
  const command = "SHOW TABLE STATS";
  const fields = mapOf(reply, command);
  const revision = fieldOf(fields, "revision", command);
  const dims = uint64Of(fieldOf(fields, "dims", command), "dims", command);
  const archiveSize = fields.get("wal_archive_bytes"), archiveState = fields.get("wal_archive_state");
  let archive: Pick<ChunkTableStats, "walArchiveState" | "walArchiveBytes"> = {};
  if (archiveState !== undefined || archiveSize !== undefined) {
    const state = textOf(fieldOf(fields, "wal_archive_state", command), "wal_archive_state", command);
    if (state !== "available" && state !== "unavailable" && state !== "disabled") return malformed("invalid wal_archive_state", command);
    if (archiveSize === undefined || (state === "available") === (archiveSize.type === "null")) {
      return malformed("wal_archive_bytes does not match wal_archive_state", command);
    }
    archive = { walArchiveState: state, walArchiveBytes: archiveSize.type === "null" ? null : uint64Of(archiveSize, "wal_archive_bytes", command) };
  }
  if (dims !== 2n && dims !== 3n) return malformed("dims is not 2 or 3", command);
  return {
    epoch: epochOf(fieldOf(fields, "epoch", command), command),
    revision: revision.type === "null" ? null : uint64Of(revision, "revision", command),
    dims: dims === 2n ? 2 : 3,
    tombstones: uint64Of(fieldOf(fields, "tombstones", command), "tombstones", command),
    retainedDeletionFloor: uint64Of(fieldOf(fields, "retained_deletion_floor", command), "retained_deletion_floor", command),
    ...archive,
    ...Object.fromEntries(([
      ["chunks", "chunks"], ["present_blocks", "presentBlocks"], ["loaded_chunks", "loadedChunks"], ["files", "files"], ["disk_bytes", "diskBytes"],
      ["slots", "slots"], ["watches", "watches"], ["cache_bytes", "cacheBytes"], ["history_bytes", "historyBytes"],
      ["open_transactions", "openTransactions"], ["image_bytes", "imageBytes"], ["wal_bytes", "walBytes"],
      ["archive_bytes", "archiveBytes"], ["index_bytes", "indexBytes"], ["feed_bytes", "feedBytes"],
    ] as const).filter(([key]) => fields.has(key)).map(([key, name]) => [name, uint64Of(fieldOf(fields, key, command), key, command)])),
  };
}

export function parseMigrations(reply: ChunkReply): ChunkMigrationRecord[] {
  const command = "SHOW MIGRATIONS";
  if (reply.type !== "array") return malformed("expected an array", command);
  return reply.items.map((item) => {
    const fields = mapOf(item, command);
    const user = fieldOf(fields, "user", command);
    const record: ChunkMigrationRecord = {
      name: textOf(fieldOf(fields, "name", command), "name", command),
      appliedMs: uint64Of(fieldOf(fields, "applied_ms", command), "applied_ms", command),
      user: user.type === "null" ? null : textOf(user, "user", command),
      statement: textOf(fieldOf(fields, "statement", command), "statement", command),
    };
    if (fields.has("outcome") || fields.has("steps")) {
      const outcome = textOf(fieldOf(fields, "outcome", command), "outcome", command);
      if (outcome !== "applied") return malformed("invalid migration outcome", command);
      const steps = fieldOf(fields, "steps", command);
      record.outcome = outcome;
      if (steps.type === "null") {
        record.steps = null;
      } else {
        const ordered = arrayOf(steps, "steps", command);
        if (ordered.length < 1 || ordered.length > 64) return malformed("invalid migration step count", command);
        record.steps = ordered.map((step) => textOf(step, "step", command));
      }
    }
    return record;
  });
}

function arrayOf(reply: ChunkReply, what: string, command: string): ChunkReply[] {
  if (reply.type !== "array") return malformed(`${what} is not an array`, command);
  return reply.items;
}

function damageOf(fields: Map<string, ChunkReply>, command: string): ChunkDamage {
  const chunk = arrayOf(fieldOf(fields, "chunk", command), "chunk", command);
  if (chunk.length !== 2 && chunk.length !== 3) return malformed("invalid chunk coordinates", command);
  const x = int64Of(chunk[0], "cx", command);
  const y = int64Of(chunk[1], "cy", command);
  return {
    chunk: chunk.length === 3 ? [x, y, int64Of(chunk[2], "cz", command)] : [x, y],
    file: textOf(fieldOf(fields, "file", command), "file", command),
    code: textOf(fieldOf(fields, "code", command), "code", command),
    detail: textOf(fieldOf(fields, "detail", command), "detail", command),
  };
}

export function parseCheckTable(reply: ChunkReply): ChunkCheckTableResult {
  const command = "CHECK TABLE";
  const fields = mapOf(reply, command);
  return {
    chunks: uint64Of(fieldOf(fields, "chunks", command), "chunks", command),
    damaged: arrayOf(fieldOf(fields, "damaged", command), "damaged", command)
      .map((item) => damageOf(mapOf(item, command), command)),
  };
}

export function parseBackup(reply: ChunkReply, expectSkipped = false): ChunkBackupResult {
  const command = "BACKUP";
  const fields = mapOf(reply, command);
  const cuts = fieldOf(fields, "cuts", command);
  if (cuts.type !== "array") return malformed("cuts is not an array", command);
  const result: ChunkBackupResult = {
    tables: uint64Of(fieldOf(fields, "tables", command), "tables", command),
    files: uint64Of(fieldOf(fields, "files", command), "files", command),
    bytes: uint64Of(fieldOf(fields, "bytes", command), "bytes", command),
    cuts: cuts.items.map((item) => {
      const cut = mapOf(item, command);
      return {
        table: textOf(fieldOf(cut, "table", command), "table", command),
        epoch: epochOf(fieldOf(cut, "epoch", command), command),
        revision: uint64Of(fieldOf(cut, "revision", command), "revision", command),
      };
    }),
  };
  if (expectSkipped || fields.has("skipped")) {
    result.skipped = arrayOf(fieldOf(fields, "skipped", command), "skipped", command).map((item) => {
      const fields = mapOf(item, command);
      return { table: textOf(fieldOf(fields, "table", command), "table", command), ...damageOf(fields, command) };
    });
  }
  if (fields.has("replication")) {
    const origin = mapOf(fieldOf(fields, "replication", command), command);
    result.replication = {
      groupId: identityOf(origin, "group_id", command),
      memberId: textOf(fieldOf(origin, "member_id", command), "member_id", command),
      term: uint64Of(fieldOf(origin, "term", command), "term", command),
      index: uint64Of(fieldOf(origin, "index", command), "index", command),
    };
  }
  return result;
}

export function parsePromotion(reply: ChunkReply, table: string): ChunkPromotionResult {
  const command = "PROMOTE TABLE";
  const fields = mapOf(reply, command);
  if (textOf(fieldOf(fields, "table", command), "table", command) !== table) return malformed("unexpected table name", command);
  return {
    table,
    epoch: epochOf(fieldOf(fields, "epoch", command), command),
    parentEpoch: epochOf(fieldOf(fields, "parent_epoch", command), command),
    forkRevision: uint64Of(fieldOf(fields, "fork_revision", command), "fork_revision", command),
  };
}

export function parseRestore(reply: ChunkReply): ChunkRestoreResult {
  const command = "RESTORE TABLE";
  const fields = mapOf(reply, command);
  return {
    table: textOf(fieldOf(fields, "table", command), "table", command),
    epoch: epochOf(fieldOf(fields, "epoch", command), command),
    parentEpoch: epochOf(fieldOf(fields, "parent_epoch", command), command),
    forkRevision: uint64Of(fieldOf(fields, "fork_revision", command), "fork_revision", command),
    files: uint64Of(fieldOf(fields, "files", command), "files", command),
    bytes: uint64Of(fieldOf(fields, "bytes", command), "bytes", command),
    ...(fields.has("split_transactions") ? { splitTransactions: arrayOf(fieldOf(fields, "split_transactions", command), "split_transactions", command)
      .map((item) => uint64Of(item, "split_transactions", command)) } : {}),
  };
}

/** A quoted backup path relative to the server's backup directory. */
export function backupPath(path: string, command: string): string {
  if (typeof path !== "string" || path === "" || /[\0-\x1f\x7f]/.test(path)) {
    throw requestError("a backup path must be a non-empty string without control characters", command);
  }
  return formatLiteral(path);
}

export function revisionOf(value: bigint, what: string, command: string): string {
  if (typeof value !== "bigint" || value < 0n || value > (1n << 64n) - 1n) throw requestError(`${what} must be a uint64 bigint`, command);
  return value.toString();
}

export function userLimitsClause(limits: ChunkUserLimits): string {
  const command = "ALTER USER";
  const parts: string[] = [];
  const add = (name: string, value: number | undefined, max: number): void => {
    if (value === undefined) return;
    if (!Number.isSafeInteger(value) || value < 0 || value > max) throw requestError(`${name} must be an integer from 0 through ${max}`, command);
    parts.push(`${name} = ${value}`);
  };
  if (limits.maxConnections !== undefined) {
    const value = limits.maxConnections;
    const count = typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : value;
    if (typeof count !== "bigint" || count < 0n || count >= (1n << 64n)) throw requestError("max_connections must be a uint64", command);
    parts.push(`max_connections = ${count}`);
  }
  add("statements_per_sec", limits.statementsPerSec, 65536);
  if (parts.length === 0) throw requestError("LIMIT needs maxConnections or statementsPerSec", command);
  return `LIMIT ${parts.join(", ")}`;
}
export const RIGHTS: readonly ChunkRight[] = ["READ", "WRITE", "ADMIN", "MONITOR", "BACKUP", "REPLICATION"];
export const SERVER_RIGHTS: readonly ChunkRight[] = ["MONITOR", "BACKUP", "REPLICATION"];

export function parseUser(reply: ChunkReply, command: string): ChunkUser {
  const entries = mapOf(reply, command);
  const name = entries.get("name");
  const managesUsers = entries.get("manages_users");
  // A server without channel binding has no such key: none of its users requires it.
  const requiresChannelBinding = entries.get("requires_channel_binding") ?? { type: "boolean", value: false };
  const grantsReply = entries.get("grants");
  if (name === undefined || managesUsers?.type !== "boolean" || requiresChannelBinding.type !== "boolean" || grantsReply === undefined) {
    throw new ChunkProtocolError(`malformed ${command} reply`, { phase: "protocol", command });
  }
  // fromEntries defines every table as its own key, `__proto__` included.
  const grants = Object.fromEntries(
    [...mapOf(grantsReply, command)].map(([table, right]): [string, ChunkRight] => {
      const text = textOf(right, `the right on ${table}`, command);
      const known = RIGHTS.find((candidate) => candidate === text);
      if (known === undefined) {
        throw new ChunkProtocolError(`malformed ${command} reply: unknown right ${text}`, { phase: "protocol", command });
      }
      return [table, known];
    }),
  );
  const serverRightsReply = entries.get("server_rights");
  const serverRights = serverRightsReply === undefined ? [] : arrayOf(serverRightsReply, "server_rights", command).map((item) => {
    const text = textOf(item, "a server right", command);
    const known = SERVER_RIGHTS.find((candidate) => candidate === text);
    if (known === undefined) throw new ChunkProtocolError(`malformed ${command} reply: unknown server right ${text}`, { phase: "protocol", command });
    return known;
  });
  const verifiersReply = entries.get("verifiers");
  let verifiers: number | undefined;
  if (verifiersReply !== undefined) {
    if (verifiersReply.type !== "integer" || (verifiersReply.value !== 1n && verifiersReply.value !== 2n)) throw new ChunkProtocolError(`malformed ${command} reply: verifiers is not 1 or 2`, { phase: "protocol", command });
    verifiers = Number(verifiersReply.value);
  }
  return {
    name: textOf(name, "a user name", command),
    managesUsers: managesUsers.value,
    requiresChannelBinding: requiresChannelBinding.value,
    grants,
    serverRights,
    ...(verifiers === undefined ? {} : { verifiers }),
  };
}
