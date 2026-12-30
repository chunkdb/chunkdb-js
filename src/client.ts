import { AsyncLocalStorage } from "node:async_hooks";
import net from "node:net";
import timers from "node:timers/promises";
import tls from "node:tls";

import {
  ChunkAuthError,
  ChunkConditionFailedError,
  ChunkBusyError,
  ChunkDiskFullError,
  ChunkRateLimitedError,
  ChunkOutcomeUnknownError,
  ChunkMigrationMismatchError,
  ChunkSlotBusyError,
  ChunkCheckFailedError,
  ChunkCancelledError,
  ChunkStatementTimeoutError,
  ChunkKilledError,
  ChunkUnknownCommandError,
  ChunkServerProtocolError,
  ChunkBadRequestError,
  ChunkSyntaxError,
  ChunkInvalidArgumentError,
  ChunkOutOfRangeError,
  ChunkNoTableError,
  ChunkTableExistsError,
  ChunkSlotLostError,
  ChunkResyncRequiredError,
  ChunkInternalError,
  closesConnection,
  isTransportError,
  parseErrorFields,
  ChunkConflictError,
  ChunkConnectionError,
  ChunkMigrationError,
  ChunkPermissionError,
  ChunkProtocolError,
  ChunkSchemaMismatchError,
  ChunkServerError,
  ChunkTimeoutError,
  ChunkTlsError,
  ChunkVersionMismatchError,
  ChunkError,
} from "./errors.js";
import { tlsChannelBinding, type ScramChannelBinding } from "./channel-binding.js";
import { chunkFormLimit, decodeChunkForm, encodeChunkForm } from "./chunk-form.js";
import { connectionId, controlAcknowledgment, parseConnections } from "./connection-controls.js";
import { ChunkDecodeLimitError, checkDecodedChunkCells, checkScale, decodeSectionedChunk, encodeSectionedChunk } from "./sectioned-chunk.js";
import { captureAreaPage, decodeAreaPage, rawAreaReplyOptions, withinClause, type AreaPageRequest } from "./area-page.js";
import { parseSectionedForm } from "./chunk-sections.js";
import { checkRoutedStatement, statusShowsPrimary, unavailableEndpoint } from "./primary-discovery.js";
import { LEADER_REFUSALS, managedGroup, refusedByLeader, SHOW_GROUP, type ManagedGroup } from "./managed-group.js";
import { decodeChunkScanPage, kScanForms, scanAllChunks, scanAllChunks3D, type ChunkScanFormEntry } from "./chunk-scan.js";
import { BLOCK_LOOKUP, blockLookupOptions, blockRangeRequest, blockBounds, blockPointClause, blockPointsClause, decodeBlockLookup, decodeBlockPoints, decodeBlockRead } from "./block-lookup.js";
import { ChunkExpr, encodeArgs, whereClause } from "./conditions.js";
import { EXPLAIN, ExplainedRead, parseReadPlan } from "./explain.js";
import { countParameters, encodeStatement, isWatchPushKind, MAX_WATCH_MESSAGE_BYTES, ReplyReader, type ChunkParameter, type ChunkReply, type ErrorReply, type PushReply, type ReplyLimits } from "./protocol.js";
import { filterClause, ChunkWatch, kWatchAck, kWatchArea, kWatchPause, kWatchPeer, kWatchRejoin, kWatchSibling, kWatchStream } from "./watch.js";
import { ChunkAreaSubscription } from "./area-subscription.js";
import { frameHead, replicationFrame } from "./replication.js";
import { afterClause, askedRequirement, cutAfter, isRead, positionOf, READ_POSITIONS, ReadPositions, readRefusal, resolvePositionWait, type ReadRequirement } from "./read-positions.js";
import { idRetriesOf, isUnknownOutcome, refusesNewId, repeatable, repeatPause, requestIdBytes, requestIdWindowMs } from "./request-id.js";
import { ChunkResumableWatch, untilMoved } from "./resumable-watch.js";
import { ChunkRowMapper, kRowLayout, type ChunkRowDescription } from "./row-mapper.js";
import { parseSlots, slotEpoch, slotName, slotOwner, slotPartitionCount } from "./slots.js";
import {
  aggregateFunctions,
  aggregateSelector,
  backupPath,
  parseAggregate,
  parseAggregateRows,
  parseBackup,
  parseCheckTable,
  parseMigrations,
  parsePromotion,
  parseRestore,
  parseTableStats,
  parseUser,
  RIGHTS,
  SERVER_RIGHTS,
  RAW_BACKUP_STREAM,
  RAW_PEER_STATEMENT,
  RAW_SESSION_STATEMENT,
  revisionOf,
  schemaChanges,
  unsupportedBackupStream,
  unsupportedPeerStatement,
  userLimitsClause,
} from "./statements.js";
import {
  MIN_SCRAM_ITERATIONS,
  finishScramLogin,
  scramSignatureMatches,
  scramVerifierAsync,
  startScramLogin,
  type ScramFinal,
  type ScramLogin,
} from "./scram.js";
import { MEMBER_ID, int64Of, integerOf, isInt64, mapOf, parseDescribe, parseLeadershipTransfer, parsePosition, parseReplicationGroup, parseServerInfo, parseStatus, uint64Of, textOf, type TableLayout } from "./schema.js";
import { commitResult, commitVersion, parseAreaWrite, parseCommit, parseCommitRecord, parseWriteResult } from "./write-replies.js";
import { DEFAULT_PORT, formatChunkUri, parseChunkUri, resolveAddresses, tableFromUriPath, type Endpoint } from "./uri.js";
import type {
  ChunkAggregateFunction,
  ChunkAggregateResult,
  ChunkAggregateRow,
  ChunkAggregateSelector,
  ChunkBackupOptions,
  ChunkBackupResult,
  ChunkCheckTableResult,
  ChunkCheckTableSelector,
  ChunkMigrationRecord,
  ChunkPromotionResult,
  ChunkRestoreResult,
  ChunkBlockLookupOptions,
  ChunkBlockLookupPage,
  ChunkBlockPointsOptions,
  ChunkBlockPointsResult,
  ChunkBlockReadResult,
  ChunkCheckDefinition,
  ChunkBatchWriteOptions,
  ChunkBlockEdit,
  ChunkBlockPoint,
  ChunkBlockRange,
  ChunkBlockRangeOptions,
  ChunkCondition,
  ChunkTableStats,
  ChunkUserLimits,
  ChunkConnectionInfo,
  ChunkExplain,
  ChunkReadPlan,
  ChunkAxis,
  ChunkArea3D,
  ChunkArea2D,
  ChunkAreaCopyOptions,
  ChunkAreaMoveOptions,
  ChunkAreaWriteOptions,
  ChunkAreaWriteResult,
  ChunkAreaWriteSelector,
  ChunkCommitRecord,
  ChunkCommitResult,
  ChunkReplacement,
  ChunkReplaceOptions,
  ChunkAreaPageOptions,
  ChunkAreaPageOptions3D,
  ChunkAreaPage,
  ChunkAreaPageEntry,
  ChunkAreaRawPage,
  ChunkAreaPage3D,
  ChunkAreaRawPage3D,
  ChunkAreaEntry3D,
  ChunkAreaRawEntry3D,
  ChunkCoord3D,
  ChunkScanDataOptions,
  ChunkScanOptions2D,
  ChunkScanOptions3D,
  ChunkScanEntry,
  ChunkScanEntry3D,
  ChunkScanDataPage,
  ChunkScanPage2D,
  ChunkScanPage3D,
  ChunkBlockMetadata,
  ChunkAreaMetadata,
  ChunkStatus,
  ChunkReplicationGroup,
  ChunkReplicationGroupOptions,
  ChunkMemberChangeOptions,
  ChunkReplaceMemberOptions,
  ChunkLeadershipTransfer,
  ChunkArea,
  ChunkAreaEntry,
  ChunkAreaRawEntry,
  ChunkChannelBinding,
  ChunkClientOptions,
  ChunkColumnDefinition,
  ChunkColumnType,
  ChunkCoord,
  ChunkCreateUserOptions,
  ChunkMigration,
  ChunkMigrationResult,
  ChunkReadOptions,
  ChunkReadPosition,
  ChunkReadPreference,
  ChunkRight,
  ChunkRow,
  ChunkScanOptions,
  ChunkScanPage,
  ChunkServerInfo,
  ChunkSlot,
  ChunkSlotOptions,
  ChunkDropSlotOptions,
  ChunkPosition,
  ChunkState,
  ChunkStateInput,
  ChunkTableChange,
  ChunkTableDefinition,
  ChunkAggregateOptions,
  ChunkAreaScaleOptions,
  ChunkAreaReadOptions,
  ChunkReturningOptions,
  ChunkWriteResult,
  ChunkTableOption,
  ChunkTableOptions,
  ChunkTableSchema,
  ChunkTransaction,
  ChunkTransactionOptions,
  ChunkUser,
  ChunkValue,
  ChunkWriteOptions,
  ChunkWatchOptions,
  ChunkSlotMemberOptions,
  ChunkWatchPositionOptions,
  ChunkReplicationWatchOptions,
  ChunkResumableReplicationWatchOptions,
  ChunkResumableWatchOptions,
  ChunkResumableWatchPositionOptions,
  ChunkAreaSubscriptionOptions,
  ParsedChunkUri,
} from "./types.js";
import {
  StaleSchemaError,
  checkChannel,
  checkCoordinate,
  checkInt64Coordinate as axis3D,
  checkName,
  checkVersion,
  encodeParameter,
  formatColumnType,
  formatLiteral,
  isName,
  parseColumnType,
  requestError,
  valueFromReply,
} from "./values.js";

type TransportSocket = net.Socket | tls.TLSSocket;
type Probe = (socket: TransportSocket, info: ChunkServerInfo) => Promise<boolean>;

interface ResolvedOptions {
  host: string;
  port: number;
  addresses?: readonly Endpoint[];
  managedGroup?: ManagedGroup;
  user: string;
  password: string;
  verifierIterations: number;
  secure: boolean;
  connectTimeoutMs: number;
  commandTimeoutMs: number;
  tlsInsecure: boolean;
  tlsServerName?: string;
  ca?: string | Buffer;
  cert?: string | Buffer;
  key?: string | Buffer;
  channelBinding: ChunkChannelBinding;
  uri: ParsedChunkUri;
  pipelineDepth: number;
  pipelineBytes: number;
  table: string;
  readOwnWrites: boolean;
  positionWaitMs: number;
  helloOptions: Readonly<Record<string, ChunkValue>>;
  helloOptionParameters: Readonly<Record<string, ChunkParameter>>;
}

// The place of one operation in the order statements are written: it
// writes only after the operation started before it wrote its statement (or
// ended).
interface SendTurn {
  previous: Promise<void>;
  release?: () => void;
  connection?: { failure?: Error };
  // The transaction attempt the operation belongs to.
  tx?: TransactionAttempt;
  // What the caller asked of the member that runs the reads.
  after?: ReadRequirement;
  // Whether a refused read runs again as a whole (ChunkClient.enqueue).
  repeats?: boolean;
  // The operation explains its read: see ChunkClient.explained.
  explain?: boolean;
}

// One run of a transaction's callback (ChunkClient.transaction).
//
// The server keeps a transaction per connection, so the attempt holds the
// client's whole connection: it starts once every operation in flight has
// ended, and plain operations called meanwhile wait until it ends. Its own
// statements, the DESCRIBE of a schema it has not cached included, run one
// at a time on that connection and never reconnect.
interface TransactionAttempt {
  readonly owner: ChunkClient;
  // False once the callback settled: the handle then refuses calls.
  open: boolean;
  // The connection BEGIN went out on; the attempt uses no other one.
  socket: TransportSocket | null;
  // The server holds the attempt's transaction, open or ended by CONFLICT,
  // until ROLLBACK or COMMIT.
  began: boolean;
  // Settles when the statements called so far have settled.
  chain: Promise<void>;
  // CONFLICT or a lost connection ended the transaction: every later
  // statement of the attempt fails with it without being sent.
  failure: Error | null;
  // How far the attempt got, to tell the error of COMMIT from the callback's.
  stage: "begin" | "callback" | "commit";
  // What BEGIN requires of the member.
  after?: ReadRequirement;
}

interface OperationWaiter {
  run: () => void;
  reject: (err: Error) => void;
  // A barrier that waits until no operation is in flight.
  exclusive?: boolean;
  route?: ChunkReadPreference;
}

interface PendingRequest {
  // None for HELLO and AUTH: the login's own timer bounds them.
  timer?: NodeJS.Timeout;
  command: string;
  bytes: number;
  endsRawTransaction: boolean;
  // Whether the request may apply when its reply is lost: false for the
  // login and for a transaction's statements before COMMIT, which the
  // server rolls back when the connection closes.
  mayApply: boolean;
  resolve: (reply: ChunkReply) => void;
  reject: (error: Error) => void;
  replyLimits?: ReplyLimits;
}

interface AreaResponse { reply: ChunkReply; socket: TransportSocket; expiresAt: number; command: string }

const PROTOCOL_VERSION = 3;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_TIMEOUT_MS = 5000;
const DISCOVERY_BACKOFF_MS = 50;
const MAX_DISCOVERY_BACKOFF_MS = 2000n;
const DEFAULT_TABLE = "";
const DEFAULT_TRANSACTION_RETRIES = 5;
const DEFAULT_PIPELINE_DEPTH = 8;
const DEFAULT_PIPELINE_BYTES = 256 * 1024 * 1024;

const RAW_TRANSACTION_END = /^[ \t]*(?:COMMIT|ROLLBACK)[ \t]*$/i;
const RAW_KILL = /^[ \t]*KILL\b/i;
const TRANSFER = /^[ \t]*ALTER[ \t]+REPLICATION[ \t]+GROUP[ \t]+TRANSFER[ \t]+LEADERSHIP\b/i;
// Each repeat of a transfer without a name moves the leadership again.
const LEAVES_LEADER = /^[ \t]*ALTER[ \t]+REPLICATION[ \t]+GROUP[ \t]+TRANSFER[ \t]+LEADERSHIP[ \t]*(?:;[ \t]*)?$/i;
// Covers the handover of a server with the default limits.
const TRANSFER_TIMEOUT_MS = 15_000;

function memberLiteral(memberId: string, command: string): string {
  if (typeof memberId !== "string" || !MEMBER_ID.test(memberId)) throw requestError("a member ID takes 1 through 64 lowercase letters, digits, _ or -", command);
  return `'${memberId}'`;
}
// SHOW COMMIT resolves a write's outcome, which a lagging member may not know yet.
const RAW_GROUP_READ = /^[ \t]*(?:GET|SHOW(?![ \t]+COMMIT\b)|SCAN|AGGREGATE|EXPLAIN|DESCRIBE|PING|BEGIN[ \t]+READ[ \t]+ONLY)\b/i;
export const kPoolSchemaChanges = Symbol("poolSchemaChanges");
export const kGroupLease = Symbol("groupLease");
export const kPoolReusable = Symbol("poolReusable");
export const kReadPositions = Symbol("readPositions");
const CHANNEL_BINDINGS: readonly ChunkChannelBinding[] = ["auto", "off", "require"];
// The statements of the login, sent while connecting.
const HANDSHAKE = new Set(["HELLO", "AUTH"]);
const retryableRefusals = new WeakSet<Error>();

const TABLE_OPTION_NAMES: Record<keyof ChunkTableOptions, string> = {
  durabilityMode: "durability_mode",
  checkpointUpdates: "checkpoint_updates",
  checkpointWalBytes: "checkpoint_wal_bytes",
  walGroupCommitUpdates: "wal_group_commit_updates",
  checkpointCompression: "checkpoint_compression",
  varMaxChunkBytes: "var_max_chunk_bytes",
  feedBufferBytes: "feed_buffer_bytes",
  slotMaxBytes: "slot_max_bytes",
  maxDiskBytes: "max_disk_bytes",
  expireColumn: "expire_column",
};

/** `text` without leading and trailing spaces and tabs; other whitespace stays. Linear in the length. */
export function trimSpacesAndTabs(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && (text[start] === " " || text[start] === "\t")) start++;
  while (end > start && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
  return text.slice(start, end);
}

// The verb of a statement, for errors: "SET BLOCK", "PING", ...
function commandOf(statement: string): string {
  const words = statement.trim().split(/\s+/, 2).map((word) => word.toUpperCase());
  if (words[0] === "APPLY" && (words[1] === "CATALOG" || words[1] === "GROUP")) return words.join(" ");
  return ["GET", "SET", "DELETE", "CREATE", "ALTER", "DROP", "SHOW", "SCAN", "FLUSH", "KILL", "CHECK", "PROMOTE", "REPLICATION", "COPY", "MOVE"].includes(words[0])
    ? words.join(" ")
    : words[0];
}

function replyText(reply: ChunkReply): string | undefined {
  return reply.type === "bulk" ? reply.value.toString("utf8") : reply.type === "simple" ? reply.value : undefined;
}

function resolveTlsServerName(options: ResolvedOptions, host: string): string | undefined {
  if (options.tlsServerName !== undefined && options.tlsServerName !== "") {
    return options.tlsServerName;
  }
  return net.isIP(host) === 0 ? host : undefined;
}

function resolveOptions(options: ChunkClientOptions = {}): ResolvedOptions {
  const parsed = options.uri ? parseChunkUri(options.uri) : null;
  const group = managedGroup(options.managedGroup);
  const secure = options.tls ?? parsed?.secure ?? (group !== undefined);
  const addresses = options.addresses === undefined ? parsed?.addresses : resolveAddresses(options.addresses);
  if (addresses !== undefined && (options.host !== undefined || options.port !== undefined)) {
    throw new ChunkConnectionError("use addresses or host and port to set the connection target", { phase: "connect" });
  }
  const host = addresses?.[0].host ?? options.host ?? parsed?.host ?? DEFAULT_HOST;
  const port = addresses?.[0].port ?? options.port ?? parsed?.port ?? DEFAULT_PORT;
  const discovery = group ? addresses ?? resolveAddresses([{ host, port }]) :
    addresses !== undefined && addresses.length > 1 ? addresses : undefined;
  const user = options.user ?? parsed?.user ?? "";
  const password = options.password ?? parsed?.password ?? "";
  if (group && (!secure || options.tlsInsecure || !user)) {
    throw new ChunkConnectionError("managedGroup requires verified TLS and a SCRAM user", { phase: "connect" });
  }
  if (user === "" && password !== "") {
    throw new ChunkConnectionError("a password needs a user; set the user option, or use the form chunk://user:password@host:4242/table", { phase: "connect" });
  }
  // The user and the table of a URI can hold a part of a mistyped password.
  if (user !== "" && !isName(user)) throw requestError("a user name must match [a-z_][a-z0-9_]*");
  const verifierIterations = options.verifierIterations ?? MIN_SCRAM_ITERATIONS;
  if (!Number.isSafeInteger(verifierIterations) || verifierIterations < MIN_SCRAM_ITERATIONS) {
    throw new TypeError(`verifierIterations must be an integer of at least ${MIN_SCRAM_ITERATIONS}`);
  }
  const channelBinding = options.channelBinding ?? "auto";
  if (!CHANNEL_BINDINGS.includes(channelBinding)) {
    throw new TypeError(`channelBinding must be "auto", "off" or "require", got ${JSON.stringify(channelBinding)}`);
  }
  // Refused before connecting: nothing that depends on the password is sent.
  if (channelBinding === "require" && !secure) {
    throw new ChunkConnectionError('channelBinding "require" needs TLS; use chunks:// or tls: true', { phase: "connect" });
  }
  if (channelBinding === "require" && user === "") {
    throw new ChunkConnectionError('channelBinding "require" needs a user: only a login with a user can be bound', { phase: "connect" });
  }
  const fromUri = options.table === undefined || options.table === "";
  const named = fromUri ? tableFromUriPath(parsed?.path ?? "/") : options.table!;
  if (fromUri && named !== null && !isName(named)) throw requestError("the table in the chunk URI path must match [a-z_][a-z0-9_]*");
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (discovery !== undefined) {
    if (!group && named === null) throw new ChunkConnectionError("several addresses require a table in the URI path or table option", { phase: "connect" });
    if (named !== null) checkName(named, "a table name");
    if (!Number.isInteger(connectTimeoutMs) || connectTimeoutMs < 1 || connectTimeoutMs > 0x7fff_ffff) {
      throw new TypeError("connectTimeoutMs must be an integer from 1 to 2147483647 with several addresses");
    }
  }
  const helloOptions: Record<string, ChunkValue> = Object.create(null);
  for (const [key, value] of Object.entries(options.helloOptions ?? {})) {
    const name = checkName(key.toLowerCase(), "a HELLO option");
    if (Object.hasOwn(helloOptions, name)) throw new TypeError(`duplicate HELLO option ${name}`);
    if (name === "statement_timeout_ms" &&
        ((typeof value !== "number" && typeof value !== "bigint") ||
         (typeof value === "number" && !Number.isSafeInteger(value)) || value < 0 || value > 86400000)) {
      throw new TypeError("statement_timeout_ms requires milliseconds from 0 through 86400000");
    }
    if (name === "positions" && typeof value !== "boolean") throw new TypeError("positions requires a Boolean");
    helloOptions[name] = value;
  }
  const helloOptionParameters: Record<string, ChunkParameter> = Object.create(null);
  for (const [key, value] of Object.entries(options.helloOptionParameters ?? {})) {
    const name = checkName(key.toLowerCase(), "a HELLO option");
    if (Object.hasOwn(helloOptions, name) || Object.hasOwn(helloOptionParameters, name)) throw new TypeError(`duplicate HELLO option ${name}`);
    if (value !== null && !(value instanceof Uint8Array)) throw new TypeError(`${name} requires HELLO parameter bytes or null`);
    helloOptionParameters[name] = value === null ? null : Buffer.from(value);
  }
  if (Object.keys(helloOptionParameters).length + Number(user !== "") > 12) throw new TypeError("HELLO takes at most 12 parameter frames");
  const readOwnWrites = options.readOwnWrites ?? false;
  if (typeof readOwnWrites !== "boolean") throw new TypeError("readOwnWrites must be a boolean");
  if (readOwnWrites && (helloOptions.positions === false || Object.hasOwn(helloOptionParameters, "positions"))) {
    throw new TypeError("readOwnWrites needs the HELLO option positions");
  }
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const positionWaitMs = resolvePositionWait(options.positionWaitMs, commandTimeoutMs);
  const pipelineDepth = options.pipelineDepth ?? DEFAULT_PIPELINE_DEPTH;
  const pipelineBytes = options.pipelineBytes ?? DEFAULT_PIPELINE_BYTES;
  if (!Number.isSafeInteger(pipelineDepth) || pipelineDepth < 1) throw new TypeError("pipelineDepth must be a positive safe integer");
  if (!Number.isSafeInteger(pipelineBytes) || pipelineBytes < 1) throw new TypeError("pipelineBytes must be a positive safe integer");
  return {
    host,
    port,
    addresses: discovery,
    managedGroup: group,
    user,
    password,
    verifierIterations,
    secure,
    connectTimeoutMs,
    commandTimeoutMs,
    readOwnWrites,
    positionWaitMs,
    tlsInsecure: options.tlsInsecure ?? false,
    tlsServerName: options.tlsServerName,
    ca: options.ca,
    cert: options.cert,
    key: options.key,
    channelBinding,
    pipelineDepth,
    pipelineBytes,
    table: named ?? DEFAULT_TABLE,
    helloOptions,
    helloOptionParameters,
    uri: {
      scheme: secure ? "chunks" : "chunk",
      secure,
      host,
      port,
      addresses: discovery,
      user,
      // uri() never shows the password.
      password: "",
      path: named === null ? "/" : `/${encodeURIComponent(named)}`,
    },
  };
}

function itemsOf(reply: ChunkReply, command: string): ChunkReply[] {
  if (reply.type !== "array") {
    throw new ChunkProtocolError(`expected an array reply to ${command}, got ${reply.type}`, {
      phase: "protocol",
      command,
    });
  }
  return reply.items;
}

function expectOk(reply: ChunkReply, command: string, value = "OK"): void {
  if (reply.type !== "simple" || reply.value !== value) {
    throw new ChunkProtocolError(`expected +${value} from ${command}`, { phase: "protocol", command });
  }
}

function applyResult(reply: ChunkReply, command: string): "applied" | "skipped" {
  if (reply.type !== "simple" || (reply.value !== "applied" && reply.value !== "skipped")) {
    throw new ChunkProtocolError(`malformed ${command} reply: expected applied or skipped`, { phase: "protocol", command });
  }
  return reply.value;
}

function versionOf(reply: ChunkReply, command: string): bigint {
  return uint64Of(reply, "chunk version", command);
}

function bulkOf(reply: ChunkReply, command: string): Buffer {
  if (reply.type !== "bulk") {
    throw new ChunkProtocolError(`expected a bulk reply to ${command}, got ${reply.type}`, {
      phase: "protocol",
      command,
    });
  }
  return reply.value;
}

function coordOf(reply: ChunkReply, command: string): ChunkCoord {
  if (reply.type !== "array" || reply.items.length < 2) {
    throw new ChunkProtocolError(`expected chunk coordinates in the ${command} reply`, { phase: "protocol", command });
  }
  return { cx: integerOf(reply.items[0], "cx", command), cy: integerOf(reply.items[1], "cy", command) };
}

function rightOf(right: ChunkRight, command: string): ChunkRight {
  if (!RIGHTS.includes(right)) {
    throw requestError(`a right is READ, WRITE, ADMIN, MONITOR, BACKUP or REPLICATION, got ${JSON.stringify(right)}`, command);
  }
  return right;
}

function grantTarget(table: string, command: string, right: ChunkRight | readonly ChunkRight[]): string {
  const rights: readonly ChunkRight[] = typeof right === "string" ? [right] : right;
  if (rights.length === 0) throw requestError("at least one right is required", command);
  const names = rights.map((name) => rightOf(name, command));
  const server = names.find((name) => SERVER_RIGHTS.includes(name));
  if (server !== undefined && table !== "*") throw requestError(`${server} is a server right, granted on "*" only`, command);
  return `${names.join(", ")} ON ${grantTable(table, command)}`;
}

function grantTable(table: string, command: string): string {
  if (table === "*") return table;
  if (table.endsWith("*")) return `${checkName(table.slice(0, -1), `a table prefix in ${command}`)}*`;
  return checkName(table, `a table name, prefix* or "*" in ${command}`);
}

function writeClause(options: ChunkWriteOptions, command: string, chunk = false): string {
  if (chunk) {
    if (options.condition !== undefined) throw requestError("condition needs a block write", command);
    if (options.ifVersionParameter !== undefined) throw requestError("ifVersionParameter needs a block write", command);
    if (options.args !== undefined) throw requestError("args need a block write", command);
  }
  if (options.ifAbsent !== undefined && typeof options.ifAbsent !== "boolean") throw requestError("ifAbsent must be a boolean", command);
  if (options.ifAbsent === true) {
    if (!chunk || options.ifVersion !== undefined) throw requestError("ifAbsent needs a chunk write without ifVersion", command);
    return " IF ABSENT";
  }
  if (options.ifVersionParameter !== undefined && (options.ifVersion !== undefined || options.condition !== undefined)) {
    throw requestError("ifVersionParameter excludes ifVersion and condition", command);
  }
  if (options.condition !== undefined) {
    if (typeof options.condition !== "string" || options.condition.trim() === "") throw requestError("condition must be a nonempty string", command);
    if (options.ifVersion !== undefined) throw requestError("ifVersion and condition exclude each other", command);
    return ` IF ${options.condition}`;
  }
  return options.ifVersion === undefined ? "" : ` IF VERSION ${checkVersion(options.ifVersion)}`;
}

type GridPoint = readonly [number, number] | readonly [ChunkAxis, ChunkAxis, ChunkAxis];
interface ReturningRequest { suffix: string; layout?: TableLayout }

function pointClause(point: GridPoint): string {
  return point.length === 2 ? `${checkCoordinate(point[0], "x")} ${checkCoordinate(point[1], "y")}` :
    point.map((value, i) => axis3D(value, ["x", "y", "z"][i]).toString()).join(" ");
}

// Connection errors for statements known to have been left unexecuted.
const unsent = new WeakSet<Error>();

function requestNotExecuted(cause: Error, command?: string): ChunkConnectionError {
  const error = new ChunkConnectionError(`request was not executed: connection closed after ${cause.message}`, {
    phase: "response", command, cause,
  });
  unsent.add(error);
  return error;
}

function connectionFailureFor(error: Error, command: string): Error {
  return unsent.has(error) && error.cause instanceof Error ? requestNotExecuted(error.cause, command) : error;
}

function transactionLost(command: string): ChunkConnectionError {
  const error = new ChunkConnectionError(
    `the connection closed during the transaction, before ${command}; the server rolled the transaction back`,
    { phase: "connect", command },
  );
  unsent.add(error);
  return error;
}

// A request whose connection failed after it was written may or may not
// have been applied: the same class, with retryClass "unknown_outcome".
function outcomeUnknown(error: ChunkError, command: string): ChunkError {
  if (error.retryClass === "unknown_outcome") {
    return error;
  }
  const message = `the outcome of ${command} is unknown: ${error.message}`;
  const options = { phase: error.phase, command, code: error.code, cause: error, retryClass: "unknown_outcome" as const };
  if (error instanceof ChunkTimeoutError) {
    return new ChunkTimeoutError(message, options);
  }
  if (error instanceof ChunkProtocolError) {
    return new ChunkProtocolError(message, options);
  }
  return error instanceof ChunkTlsError ? new ChunkTlsError(message, options) : new ChunkConnectionError(message, options);
}

// A COMMIT whose connection failed after it was sent may or may not have
// been applied.
function commitError(error: unknown): unknown {
  if (!isTransportError(error) || unsent.has(error)) {
    return error;
  }
  return outcomeUnknown(error, "COMMIT");
}

// A short random pause before a transaction runs again, so that
// transactions conflicting with each other do not keep meeting: up to 1 ms
// after the first conflict, doubling to at most 16 ms.
function conflictPause(conflicts: number): Promise<void> {
  const ms = Math.random() * Math.min(16, 2 ** (conflicts - 1));
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// RETURNING of a block or area write, and the columns it names.
function returningClause(returning: NonNullable<ChunkReturningOptions["returning"]>, isDelete: boolean, command: string): { suffix: string; names?: string[] } {
  if (isDelete && returning.old !== true) throw requestError(`${command} returns the old block; set returning.old`, command);
  const names = returning.columns === undefined || returning.columns.length === 0 ? undefined : returning.columns.map((name) => checkName(name, "a column name"));
  const direction = returning.old === true ? "OLD " : names?.[0] === "old" || names?.[0] === "new" ? "NEW " : "";
  return { suffix: ` RETURNING ${direction}${names === undefined ? "*" : names.join(", ")}`, names };
}

// SET assignments: expressions as text, other values as parameters.
function assignmentList(layout: TableLayout, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, parameters: ChunkParameter[]): string {
  const names = Object.keys(values), indexes = columnIndexes(layout, names);
  return names.map((name, i) => {
    const value = values[name];
    if (value instanceof ChunkExpr) return `${name} = ${value.text}`;
    parameters.push(encodeParameter(layout.schema.columns[indexes[i]], value));
    return `${name} = $${parameters.length}`;
  }).join(", ");
}

// The server keeps the revision of a commit for its ID, not this reply.
function noRequestId(options: ChunkWriteOptions, command: string): void {
  if (options.id !== undefined || options.idRetries !== undefined) throw requestError(`${command} takes no id; run it in transaction(fn, { id })`, command);
  if (options.publish !== undefined) throw requestError(`${command} takes no publish`, command);
}

function noIfVersion(options: ChunkWriteOptions | undefined, command: string): void {
  if (options?.id !== undefined || options?.idRetries !== undefined) {
    throw requestError("id is not taken inside a transaction: pass it to transaction()", command);
  }
  if (options?.ifVersion !== undefined || options?.ifVersionParameter !== undefined) {
    throw requestError("ifVersion is not taken inside a transaction: COMMIT checks every chunk the transaction read or wrote", command);
  }
  if (options?.ifAbsent === true) throw requestError("ifAbsent is not taken inside a transaction: COMMIT checks every chunk the transaction read or wrote", command);
}

function typeText(type: string | ChunkColumnType): string {
  try {
    return formatColumnType(typeof type === "string" ? parseColumnType(type) : type);
  } catch (error) {
    throw requestError(error instanceof Error ? error.message : String(error));
  }
}

function checkDefinition(check: ChunkCheckDefinition, command: string): string {
  if (typeof check.condition !== "string" || check.condition.trim() === "") throw requestError("a CHECK needs a condition", command);
  return `CHECK ${check.name === undefined ? "" : `${checkName(check.name, "a check name")} `}(${check.condition})`;
}

function columnDefinition(column: ChunkColumnDefinition, allowChecks = false): string {
  let text = `${checkName(column.name, "a column name")} ${typeText(column.type)}`;
  if (column.nullable === true) {
    text += " NULL";
  }
  if (column.required === true) {
    text += " REQUIRED";
  }
  if (column.defaultCommitTime === true) {
    if (column.default !== undefined) throw requestError("DEFAULT COMMIT_TIME cannot be combined with a literal default");
    text += " DEFAULT COMMIT_TIME";
  } else if (column.default !== undefined) {
    text += ` DEFAULT ${formatLiteral(column.default)}`;
  }
  if (column.checks?.length) {
    if (!allowChecks) throw requestError("only CREATE TABLE block columns take inline CHECK clauses");
    for (const check of column.checks) text += ` ${checkDefinition(check, "CREATE TABLE")}`;
  }
  return text;
}

function optionAssignment(option: keyof ChunkTableOptions, value: string | number | bigint | null): string {
  const name = TABLE_OPTION_NAMES[option];
  if (name === undefined) {
    throw requestError(`unknown table option ${String(option)}`);
  }
  if (option === "maxDiskBytes" || option === "slotMaxBytes") {
    const bytes = typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : value;
    if (typeof bytes !== "bigint" || bytes < 0n || bytes > (1n << 64n) - 1n) {
      throw requestError(option + " takes a non-negative uint64");
    }
    return `${name} = ${bytes}`;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw requestError(`${String(option)} takes a non-negative integer`);
    }
    return `${name} = ${value}`;
  }
  return `${name} = ${formatLiteral(value)}`;
}

function checkWriteTag(tag: Uint8Array, command: string): Uint8Array {
  if (!(tag instanceof Uint8Array) || tag.byteLength > 256) throw requestError("TAG takes 0 through 256 bytes", command);
  return tag;
}

function bindVersion(condition: string, options: ChunkWriteOptions, parameters: ChunkParameter[]): string {
  if (options.ifVersionParameter === undefined) return condition;
  const frame = Buffer.alloc(8);
  frame.writeBigUInt64LE(checkVersion(options.ifVersionParameter));
  parameters.push(frame);
  return ` IF VERSION $${parameters.length}`;
}

function statementWithWriteOptions(statement: string, options: ChunkWriteOptions, parameters: ChunkParameter[], command: string): string {
  const message = options.publish;
  if (message !== undefined) statement = statementWithPublish(statement, message, parameters, command);
  if (options.tag === undefined) return statement;
  parameters.push(checkWriteTag(options.tag, command));
  return `${statement} TAG $${parameters.length}`;
}

function statementWithPublish(statement: string, message: NonNullable<ChunkWriteOptions["publish"]>, parameters: ChunkParameter[], command: string): string {
  const channel = checkChannel(message?.channel, "PUBLISH", command);
  const { payload } = message;
  if (typeof payload !== "string" && !(payload instanceof Uint8Array)) throw requestError("PUBLISH needs text or bytes", command);
  const size = typeof payload === "string" ? Buffer.byteLength(payload) : payload.byteLength;
  if (size > MAX_WATCH_MESSAGE_BYTES) throw requestError(`PUBLISH takes at most ${MAX_WATCH_MESSAGE_BYTES} bytes`, command);
  parameters.push(typeof payload === "string" ? Buffer.from(payload) : payload);
  return `${statement} PUBLISH '${channel}' $${parameters.length}`;
}

function areaScale({ scale, reduction }: ChunkAreaScaleOptions): ReturnType<typeof checkScale> | undefined {
  return scale === undefined && reduction === undefined ? undefined : checkScale(scale, reduction);
}

function scaleClause(scaled: ReturnType<typeof areaScale>): string {
  return scaled === undefined ? "" : ` SCALE ${scaled.scale} USING ${scaled.reduction}`;
}

function areaClause(area: ChunkArea): string {
  if ("radius" in area) {
    if (!Number.isSafeInteger(area.radius) || area.radius < 0) {
      throw requestError("radius must be a non-negative integer");
    }
    return `AROUND ${checkCoordinate(area.cx, "cx")} ${checkCoordinate(area.cy, "cy")} RADIUS ${area.radius}${withinClause(area, 2, "GET AREA")}`;
  }
  return (
    `${checkCoordinate(area.cx0, "cx0")} ${checkCoordinate(area.cy0, "cy0")} TO ` +
    `${checkCoordinate(area.cx1, "cx1")} ${checkCoordinate(area.cy1, "cy1")}${withinClause(area, 2, "GET AREA")}`
  );
}

function areaClause3D(area: ChunkArea3D): string {
  if ("radius" in area) {
    const radius = axis3D(area.radius, "radius");
    if (radius < 0n) throw requestError("radius must be non-negative", "GET AREA");
    return `AROUND ${pointClause([area.cx, area.cy, area.cz])} RADIUS ${radius}${withinClause(area, 3, "GET AREA")}`;
  }
  return `${pointClause([area.cx0, area.cy0, area.cz0])} TO ${pointClause([area.cx1, area.cy1, area.cz1])}${withinClause(area, 3, "GET AREA")}`;
}

function columnsClause(names: readonly string[]): string {
  return names.length === 0 ? "" : ` COLUMNS ${names.join(", ")}`;
}

// The server applies the table's own byte limit to the chunk a write leaves.
function fullForms(layout: TableLayout): TableLayout {
  return { ...layout, schema: { ...layout.schema, options: { ...layout.schema.options, varMaxChunkBytes: 64 * 1024 * 1024 } } };
}

// Schema indexes of `names`, or of every column. A name the cached schema
// does not have makes the client refresh it once.
function columnIndexes(layout: TableLayout, names: readonly string[] | undefined): number[] {
  const columns = layout.schema.columns;
  if (names === undefined || names.length === 0) {
    return columns.map((_, index) => index);
  }
  return names.map((name) => {
    checkName(name, "a column name");
    const index = columns.findIndex((column) => column.name === name);
    if (index === -1) {
      throw new StaleSchemaError(`table ${layout.schema.table} has no column ${name}; DESCRIBE ${layout.schema.table} lists its columns`, { phase: "request" });
    }
    return index;
  });
}

export class ChunkClient {
  private readonly options: ResolvedOptions;
  // The salt and iterations of the verifier the last login matched.
  private loginVerifier: { salt: Buffer; iterations: number } | null = null;
  private socket: TransportSocket | null = null;
  private readonly pendingQueue: PendingRequest[] = [];
  private pendingBytes = 0;
  private capacityWait: { ready: Promise<void>; wake: () => void } | null = null;
  // An operation that started on a failed connection must not send on its replacement.
  private connection: { failure?: Error } = {};
  private rawTransaction: "open" | "lost" | null = null;
  private connectPromise: Promise<this> | null = null;
  private connectAbort: (() => void) | null = null;
  private discovery: AbortController | null = null;
  private groupRoute: ChunkReadPreference;
  private groupGeneration = 0;
  private groupReconnect = false;
  private groupLease = false;
  // Pins a watch to the first member it reaches, unless it moves with the leader.
  private watchMember?: { id?: string; moves: boolean };
  private groupReady?: Promise<void>;
  // Whether operations have overlapped since the pipeline was last empty.
  private pipelined = false;
  private activeRoute?: ChunkReadPreference;
  private candidateSocket: TransportSocket | null = null;
  private connectedHost?: string;
  private readonly reader = new ReplyReader();
  private poolLease: "shared" | "exclusive" | null = null;
  private connected = false;
  private disposed = false;
  private info: ChunkServerInfo | null = null;
  private watchReceiver: ((reply: PushReply, rebalance: boolean) => void) | null = null;
  private watchAckError: ((error: Error) => void) | null = null;
  private watchMessages = false;
  private watchFeedWire = false;
  private unconfirmedWatchAcks = 0;
  private watchAreaReply: ((reply: ChunkReply) => void) | null = null;
  // Set while a patient WATCH AREA counts its own time.
  private watchAreaTimer?: NodeJS.Timeout;
  private watchFailure: ((error: Error) => void) | null = null;
  private watchPaused = false;
  private watchStarted = false;
  // Shared by the clients of a pool.
  private positions: ReadPositions;
  // DESCRIBE replies by table: how parameters and chunk forms are encoded.
  private readonly schemas = new Map<string, TableLayout>();
  // DESCRIBE statements in flight, which concurrent operations share.
  private readonly schemaFetches = new Map<string, Promise<TableLayout>>();

  // Bounds the operations preparing or waiting for a request, in addition to
  // the wire-byte bound for requests already sent.
  private activeOps = 0;
  private exclusiveOperation = false;
  // Statements reach the wire in the order their operations started,
  // whatever each awaits first (such as a DESCRIBE for its schema).
  private readonly sendTurns = new AsyncLocalStorage<SendTurn>();
  private lastSendTurn: Promise<void> = Promise.resolve();
  private readonly opWaiters: OperationWaiter[] = [];
  // The transaction attempt holding the connection.
  private holder: TransactionAttempt | null = null;
  // The attempt whose callback is running, for refusing plain calls on this
  // client from inside it: they would wait for the transaction to end.
  private readonly callbackScope = new AsyncLocalStorage<TransactionAttempt>();

  constructor(options: ChunkClientOptions = {}) {
    this.options = resolveOptions(options);
    this.positions = new ReadPositions(this.options.readOwnWrites);
    this.groupRoute = this.options.managedGroup?.readPreference ?? "leader";
  }

  uri(): string {
    return formatChunkUri(this.options.uri);
  }

  /** The table of calls that do not name one. */
  defaultTable(): string {
    return this.options.table;
  }

  /** The server's `HELLO 3` reply for the current connection; null before connecting. */
  serverInfo(): ChunkServerInfo | null {
    return this.info;
  }

  /**
   * The highest position that the client has seen in a reply, which covers all
   * writes that it has confirmed so far. Give its `text` to `afterPosition` in
   * another client or process. Undefined while none is known: only members of
   * a replication group report positions, and only to a
   * client with `readOwnWrites` or the HELLO option `positions`.
   */
  readPosition(): ChunkReadPosition | undefined {
    return this.positions.last;
  }

  /** @internal */
  [kReadPositions](positions: ReadPositions): void {
    this.positions = positions;
  }

  async connect(): Promise<this> {
    if (this.disposed) {
      throw new ChunkConnectionError("client is closed", { phase: "connect" });
    }
    if (this.connected) {
      return this;
    }
    if (this.groupLease) throw new ChunkConnectionError("managed group lease lost its connection", { phase: "connect" });
    // Refused before connecting: a login without a password always fails.
    if (this.options.user !== "" && this.options.password === "") {
      throw new ChunkConnectionError(
        "the connection names a user without a password; use chunk://USER:PASSWORD@host:4242/ or the password option",
        { phase: "connect" },
      );
    }
    if (this.connectPromise !== null) {
      return this.connectPromise;
    }
    const connection = this.connection;
    this.connectPromise = this.connectInternal().catch((error: unknown) => {
      if (this.connection === connection) {
        this.clearConnectionState(error instanceof Error ? error : new Error(String(error)));
      }
      throw error;
    }).finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async close(): Promise<void> {
    this.disposed = true;
    this.discovery?.abort();
    this.connectAbort?.();
    const socket = this.socket;
    this.clearConnectionState(new ChunkConnectionError("connection closed", { phase: "connect" }));
    if (socket === null) {
      return;
    }
    await new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) {
          return;
        }
        finished = true;
        clearTimeout(timer);
        socket.off("close", finish);
        socket.off("error", finish);
        resolve();
      };
      // A peer that does not finish the close within 200 ms is cut off.
      const timer = setTimeout(() => {
        socket.destroy();
        finish();
      }, 200);
      socket.once("close", finish);
      socket.once("error", finish);
      socket.end();
    });
  }

  /**
   * Sends one statement with its parameter frames (`$1` ... `$n`, each the
   * value's bytes or null for NULL) and resolves the reply. An error reply
   * rejects with `ChunkServerError`. Schema statements invalidate affected caches.
   */
  execute(statement: string, parameters: readonly ChunkParameter[] = []): Promise<ChunkReply> {
    let after = askedRequirement();
    try {
      const cut = cutAfter(statement);
      statement = cut.statement;
      after = cut.after ?? after;
    } catch (error) {
      return Promise.reject(error);
    }
    if (RAW_BACKUP_STREAM.test(statement)) return Promise.reject(unsupportedBackupStream());
    if (RAW_PEER_STATEMENT.test(statement)) return Promise.reject(unsupportedPeerStatement());
    const changed = schemaChanges(statement);
    if (changed !== null && this.poolLease === "shared") return Promise.reject(this.schemaLeaseError(commandOf(statement)));
    const operation = async () => {
      try {
        const command = commandOf(statement);
        return await this.run(statement, parameters, command);
      } finally {
        if (changed !== null) this.clearSchemaCache(changed === "*" ? undefined : changed);
      }
    };
    return this.enqueue(LEAVES_LEADER.test(statement) ? this.onOneLeader(operation) : operation, changed !== null || RAW_SESSION_STATEMENT.test(statement) || RAW_KILL.test(statement), RAW_GROUP_READ.test(statement), after);
  }

  /** @internal The pool reserves schema mutations for its exclusive lease. */
  [kPoolSchemaChanges](allowed: boolean): void {
    this.poolLease = allowed ? "exclusive" : "shared";
  }

  /** @internal A callback may return before a session transition has even reached the socket. */
  [kPoolReusable](): boolean {
    return !this.disposed && this.rawTransaction === null && !this.watchStarted && this.holder === null &&
      this.activeOps === 0 && this.opWaiters.length === 0 && this.pendingQueue.length === 0;
  }

  /** @internal An explicit pool lease owns one authenticated leader session. */
  async [kGroupLease](active: boolean): Promise<void> {
    if (active) await this.selectGroup("leader");
    this.groupLease = active;
  }

  private schemaLeaseError(command: string): ChunkProtocolError {
    return requestError("schema changes require a pool schema method or withClient(fn, { schemaChanges: true })", command);
  }

  private enqueueSchema<T>(command: string, operation: () => Promise<T>): Promise<T> {
    if (this.poolLease === "shared") return Promise.reject(this.schemaLeaseError(command));
    return this.enqueue(operation, true);
  }

  /**
   * Runs named units in order. On the first error, ChunkMigrationError
   * contains that unit and earlier results. Keep names and statement text
   * unchanged after applying a unit.
   */
  async migrate(migrations: readonly ChunkMigration[]): Promise<ChunkMigrationResult[]> {
    const results: ChunkMigrationResult[] = [];
    for (const [index, migration] of migrations.entries()) {
      try {
        checkName(migration.name, "a migration name");
        if (migration.name.length > 63) throw requestError("a migration name takes at most 63 bytes", "MIGRATE");
        if (typeof migration.statement !== "string" || /[\r\n\0]/.test(migration.statement)) {
          throw requestError("a migration statement must be one line without CR, LF or NUL", "MIGRATE");
        }
        const statement = trimSpacesAndTabs(migration.statement);
        if (statement === "") throw requestError("a migration needs one statement", "MIGRATE");
        if (countParameters(statement) !== 0) {
          throw requestError("a migration statement cannot take parameters", "MIGRATE");
        }
        const reply = await this.execute(`MIGRATE '${migration.name}' ${statement}`);
        if (reply.type !== "simple" || (reply.value !== "applied" && reply.value !== "skipped")) {
          throw new ChunkProtocolError("malformed MIGRATE reply: expected applied or skipped", { phase: "protocol", command: "MIGRATE" });
        }
        results.push({ name: migration.name, status: reply.value });
      } catch (cause) {
        throw new ChunkMigrationError(migration, index, results, cause);
      }
    }
    return results;
  }

  /**
   * The table's schema (`DESCRIBE`). This also refreshes the client's cached
   * schema, which encodes parameters and decodes values and chunk forms.
   */
  describe(table?: string): Promise<ChunkTableSchema> {
    return this.enqueueRead(async () => (await this.refreshLayout(this.tableOf({ table }))).schema);
  }

  /** Checks a row description against DESCRIBE and binds it to the returned schema version. */
  rowMapper<const S extends ChunkRowDescription>(table: string, description: S): Promise<ChunkRowMapper<S>> {
    return ChunkRowMapper.open(this, table, description);
  }

  /** @internal */
  [kRowLayout](table: string): Promise<TableLayout> {
    return this.enqueueRead(async () => this.refreshLayout(this.tableOf({ table })));
  }

  /** Changes on a dedicated connection with the same transport and login options. */
  watch(table: string, options: ChunkWatchOptions = {}): Promise<ChunkWatch> {
    if (this.disposed) return Promise.reject(new ChunkConnectionError("client is closed", { phase: "connect" }));
    return this.openOnLeader(options.slot, () =>
      ChunkWatch.open(this.watchFactory(table), table, options, undefined, "table", this.options.addresses !== undefined));
  }

  /**
   * Joins a durable slot group on a dedicated connection. The watch ends with a `rebalance` event
   * when its partitions change. In a managed group it also ends with it when the leader changes or
   * the connection is lost. `rejoin()` on the watch then joins again.
   */
  async watchSlotMember(table: string, slot: string, member: string, options: ChunkSlotMemberOptions): Promise<ChunkWatch> {
    if (this.disposed) throw new ChunkConnectionError("client is closed", { phase: "connect" });
    const captured = { ...options, slot };
    const moves = this.options.managedGroup ? { idle: 0 } : undefined;
    const join = async (limit?: AbortSignal): Promise<ChunkWatch> => {
      const watch = await ChunkWatch.open(this.watchFactory(table, moves !== undefined), table, captured,
        limit && { signal: limit }, "table", this.options.addresses !== undefined, { slot, member, moves });
      // The same leader keeps the place of a lost member for one ACK timeout.
      watch[kWatchRejoin] = (signal) => moves ? untilMoved(join, moves.idle, 30_000 + captured.ackTimeoutMs, signal) : join();
      return watch;
    };
    return this.openOnLeader(slot, () => join());
  }

  // Only the leader of a group delivers a slot. Look for it once more after a
  // refusal, as for a write.
  private async openOnLeader<T>(slot: string | undefined, open: () => Promise<T>): Promise<T> {
    try {
      return await open();
    } catch (error) {
      if (slot === undefined || !this.options.managedGroup?.maxReconnectAttempts || !refusedByLeader(error)) throw error;
      return open();
    }
  }

  /** Catalog changes on a dedicated connection. */
  watchCatalog(options: ChunkWatchPositionOptions = {}): Promise<ChunkWatch> {
    if (this.disposed) return Promise.reject(new ChunkConnectionError("client is closed", { phase: "connect" }));
    return ChunkWatch.open(this.watchFactory(), "", { after: options.after }, undefined, "catalog");
  }

  /** A dedicated catalog watch that resumes after connection loss. Close it separately. */
  watchCatalogResumable(options: ChunkResumableWatchPositionOptions = {}): Promise<ChunkResumableWatch> {
    if (this.disposed) return Promise.reject(new ChunkConnectionError("client is closed", { phase: "connect" }));
    return ChunkResumableWatch.open(this.watchFactory(), "", options, "catalog");
  }

  /** Single-table replication events on a dedicated connection. */
  watchReplication(table: string, options: ChunkReplicationWatchOptions = {}): Promise<ChunkWatch> {
    if (this.disposed) return Promise.reject(new ChunkConnectionError("client is closed", { phase: "connect" }));
    return ChunkWatch.open(this.watchFactory(table), table, { after: options.after, dims: options.dims }, undefined, "replication");
  }

  /** A dedicated replication watch that resumes after connection loss. Close it separately. */
  watchReplicationResumable(table: string, options: ChunkResumableReplicationWatchOptions = {}): Promise<ChunkResumableWatch> {
    if (this.disposed) return Promise.reject(new ChunkConnectionError("client is closed", { phase: "connect" }));
    return ChunkResumableWatch.open(this.watchFactory(table), table, options, "replication");
  }

  /**
   * A dedicated watch that reattaches after connection loss. Close it separately.
   * With a `slot` in a managed group it also moves to the next leader and then returns a `resumed` event.
   */
  watchResumable(table: string, options: ChunkResumableWatchOptions = {}): Promise<ChunkResumableWatch> {
    if (this.disposed) return Promise.reject(new ChunkConnectionError("client is closed", { phase: "connect" }));
    const moves = this.options.managedGroup !== undefined && options.slot !== undefined;
    return this.openOnLeader(options.slot, () =>
      ChunkResumableWatch.open(this.watchFactory(table, moves), table, options, "table", this.options.addresses !== undefined, moves));
  }

  /**
   * Loads the chunks of an area and follows their changes on dedicated
   * connections. The area can move. Close the subscription separately.
   */
  subscribeArea(table: string, options: ChunkAreaSubscriptionOptions): Promise<ChunkAreaSubscription> {
    if (this.disposed) return Promise.reject(new ChunkConnectionError("client is closed", { phase: "connect" }));
    return ChunkAreaSubscription.open(() => this.watchFactory(table), table, options, this.options.addresses !== undefined);
  }

  private watchFactory(table = this.options.table, moves = false): () => ChunkClient {
    // The stream, any later schema lookups and all resume attempts belong
    // to one member, because a catalog view can be member-local. A slot is on
    // every member of a group, and its consumer moves with the leader.
    const member = this.options.managedGroup ? { moves } : undefined;
    return () => {
      const { host, port, addresses, ...options } = this.options;
      const target = addresses === undefined ? { host, port } : { addresses };
      // A watch delivers changes in order and requires no position.
      const client = new ChunkClient({ ...options, ...target, uri: undefined, table, tls: options.secure, readOwnWrites: false });
      client.watchMember = member;
      client.groupRoute = "leader";
      return client;
    };
  }

  /** @internal The group member, or the address, that an open connection reached. */
  [kWatchPeer](): string | undefined {
    const host = this.socket?.remoteAddress, group = this.info?.replication?.group;
    if (!host) return undefined;
    return group?.state === "bootstrapped" ? group.identity : `${host}:${this.socket!.remotePort}`;
  }

  /** @internal Verify watch metadata on the selected server, preserving its TLS identity. */
  [kWatchSibling](): ChunkClient {
    const { addresses: _addresses, managedGroup: _group, ...options } = this.options;
    const host = this.socket?.remoteAddress, port = this.socket?.remotePort;
    if (!host || !port || !this.connectedHost) throw new ChunkConnectionError("watch connection closed", { phase: "connect", command: "WATCH" });
    return new ChunkClient({ ...options, host, port, uri: undefined, tls: options.secure,
      tlsServerName: resolveTlsServerName(this.options, this.connectedHost) });
  }

  /** @internal */
  async [kWatchStream](statement: string, receive: (reply: PushReply, rebalance: boolean) => void, failed: (error: Error) => void,
    rejectedAck?: (error: Error) => void, captureFeedWire = false): Promise<ChunkReply> {
    await this.connect();
    this.watchReceiver = receive;
    this.watchFailure = failed;
    this.watchAckError = rejectedAck ?? null;
    this.watchMessages = this.info?.features?.includes("messages") ?? false;
    this.watchFeedWire = captureFeedWire;
    return this.execute(statement);
  }

  /** @internal ACK has no success reply and never reconnects its stream. */
  [kWatchAck](revision: bigint, generation?: string): Promise<void> {
    return this.enqueue(async () => {
      const turn = this.sendTurns.getStore();
      await turn?.previous;
      const socket = this.socket;
      if (socket === null || !this.watchStarted || this.watchReceiver === null) {
        throw new ChunkConnectionError("watch connection is not available", { phase: "request", command: "ACK" });
      }
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timer);
          socket.off("close", closed);
          if (error !== undefined) reject(error); else resolve();
        };
        const closed = () => finish(new ChunkConnectionError("connection closed during ACK", { phase: "request", command: "ACK" }));
        const timer = setTimeout(() => {
          const error = new ChunkTimeoutError("ACK write timed out", { phase: "timeout", command: "ACK" });
          this.clearConnectionState(error); socket.destroy(); finish(error);
        }, this.options.commandTimeoutMs);
        socket.once("close", closed);
        this.unconfirmedWatchAcks += 1;
        socket.write(encodeStatement(`ACK ${revision}${generation === undefined ? "" : ` GENERATION ${formatLiteral(generation)}`}`, []), (cause) => {
          if (cause) {
            const error = this.wrapTransportError(cause, "request", "ACK");
            if (this.socket === socket) {
              this.clearConnectionState(error);
              socket.destroy();
            }
            finish(error);
          } else finish();
        });
      });
    }, true);
  }

  /** @internal Registers the cut in wire order, before further pushes are parsed. */
  [kWatchArea](statement: string, receive: (reply: ChunkReply) => void, patient = false): Promise<void> {
    return this.enqueue(async () => {
      this.watchAreaReply = receive;
      const timer = patient ? this.timeWatchArea() : undefined;
      this.watchAreaTimer = timer;
      try {
        await this.run(statement, [], "WATCH AREA");
      } finally {
        clearInterval(timer);
        this.watchAreaTimer = undefined;
        this.watchAreaReply = null;
      }
    }, true);
  }

  // The reply follows the pushes of the old areas. While a slow consumer has
  // paused the reader, the server is not late, so that time does not count.
  private timeWatchArea(): NodeJS.Timeout {
    const timeoutMs = this.options.commandTimeoutMs, tick = Math.max(1, Math.min(100, timeoutMs / 20));
    let left = timeoutMs;
    return setInterval(() => {
      const socket = this.socket;
      if (this.watchPaused || socket === null) return;
      left -= tick;
      if (left > 0) return;
      this.clearConnectionState(new ChunkTimeoutError(`WATCH AREA command timeout after ${timeoutMs}ms`, { phase: "timeout", command: "WATCH AREA" }));
      socket.destroy();
    }, tick);
  }

  /** @internal */
  [kWatchPause](paused: boolean): void {
    this.watchPaused = paused;
    if (paused) this.socket?.pause();
    else {
      this.drainReplies();
      if (!this.watchPaused) this.socket?.resume();
    }
  }

  /** Forgets the cached schema of `table`, or of every table. */
  clearSchemaCache(table?: string): void {
    if (table === undefined) {
      this.schemas.clear();
      this.schemaFetches.clear();
    } else {
      this.forget(table);
    }
  }

  /** Table names, in ascending order (`SHOW TABLES`). */
  listTables(): Promise<string[]> {
    return this.enqueueRead(async () => {
      const reply = await this.run("SHOW TABLES", [], "SHOW TABLES");
      return itemsOf(reply, "SHOW TABLES").map((item) => textOf(item, "a table name", "SHOW TABLES"));
    });
  }

  /** Enables a directory feature explicitly; requires ADMIN on `*`. */
  enableFeature(name: string): Promise<void> {
    return this.enqueue(async () => {
      const statement = `ENABLE FEATURE ${checkName(name, "a feature name")}`;
      expectOk(await this.run(statement, [], "ENABLE FEATURE"), "ENABLE FEATURE");
    });
  }

  /** Directory and table status; requires MONITOR or ADMIN on `*`. */
  showStatus(): Promise<ChunkStatus> {
    return this.enqueueRead(async () => parseStatus(await this.run("SHOW STATUS", [], "SHOW STATUS")));
  }

  /**
   * Current membership, write fence and election state on the selected server. A server
   * that looks for its group answers too, with the state `waiting` or `joining`.
   */
  async showReplicationGroup(options: ChunkReplicationGroupOptions = {}): Promise<ChunkReplicationGroup> {
    if (!options.leader) return this.readReplicationGroup();
    const managed = this.options.managedGroup;
    for (let attempt = 0; ; attempt++) {
      const status = await this.readReplicationGroup(managed && "leader");
      const role = status.state === "bootstrapped" ? status.role : undefined;
      if (role === "leader") return status;
      if (!managed || attempt === 1) {
        const leader = status.state === "bootstrapped" ? status.leaderId : "";
        throw new ChunkConnectionError(`this server does not lead its replication group; it reports "${leader ?? ""}" as the leader`, {
          phase: "response", command: SHOW_GROUP,
        });
      }
      // The leadership moved after the login of this session.
      managed.invalidate(this.groupGeneration);
    }
  }

  private readReplicationGroup(route?: ChunkReadPreference): Promise<ChunkReplicationGroup> {
    const operation = async (): Promise<ChunkReplicationGroup> => {
      const reply = await this.run(SHOW_GROUP, [], SHOW_GROUP);
      const group = this.options.managedGroup, hello = this.info?.replication?.group;
      try {
        const status = parseReplicationGroup(reply);
        if (group && hello?.state === "bootstrapped") {
          if (status.state !== "bootstrapped") throw new ChunkProtocolError("managed session lost its group identity", {
            phase: "protocol", command: SHOW_GROUP,
          });
          if (!group.observe(hello, status)) group.invalidate(this.groupGeneration);
        }
        return status;
      } catch (error) {
        if (group && this.socket && error instanceof ChunkProtocolError) this.failSocket(this.socket, error);
        throw error;
      }
    };
    return route ? this.schedule(operation, false, true, undefined, route) : this.enqueueRead(operation);
  }

  /**
   * Gives a learner of the replication group a vote. If it replaces a voter, that voter leaves in
   * the same change. Requires ADMIN on `*`. After `OUTCOME_UNKNOWN` with stage
   * `replication_membership` look at `showReplicationGroup({ leader: true })` before another
   * change, or repeat a change that has `atConfiguration`.
   */
  addReplicationMember(memberId: string, options: ChunkMemberChangeOptions = {}): Promise<void> {
    return this.alterReplicationGroup("ADD", memberId, options);
  }

  /**
   * Takes a voter or a learner out of the replication group for good; requires ADMIN on `*`.
   * The leader does not remove itself: call `transferReplicationLeadership` first.
   */
  removeReplicationMember(memberId: string, options: ChunkMemberChangeOptions = {}): Promise<void> {
    return this.alterReplicationGroup("REMOVE", memberId, options);
  }

  /**
   * Replaces a voter; requires ADMIN on `*`. A `successor` is a learner that has caught up. It takes
   * the vote in one step, and the old member leaves. Without it the leader admits the server that
   * waits under the same ID, which copies the data first. The old member must be away then.
   */
  replaceReplicationMember(memberId: string, options: ChunkReplaceMemberOptions = {}): Promise<void> {
    return this.alterReplicationGroup("REPLACE", memberId, options, options.successor);
  }

  private alterReplicationGroup(change: "ADD" | "REMOVE" | "REPLACE", memberId: string, options: ChunkMemberChangeOptions, successor?: string): Promise<void> {
    const command = "ALTER REPLICATION GROUP";
    return this.enqueue(async () => {
      let statement = `${command} ${change} MEMBER ${memberLiteral(memberId, command)}`;
      if (successor !== undefined) {
        if (successor === memberId) throw requestError("the successor is the member itself", command);
        statement += ` WITH ${memberLiteral(successor, command)}`;
      }
      const index = options.atConfiguration;
      if (index !== undefined) {
        if (typeof index !== "bigint" || index < 1n || index >= 1n << 64n) throw requestError("atConfiguration takes the configurationIndex of a member", command);
        statement += ` AT CONFIGURATION ${index}`;
      }
      await this.requireFeature("quorum_failover", command);
      expectOk(await this.run(statement, [], command), command);
    });
  }

  /**
   * Lets another voter lead and resolves once it is elected; requires ADMIN on `*`. No acknowledged
   * write is lost. The call has at least 15 seconds, also with a lower `commandTimeoutMs`.
   *
   * It is safe to repeat a transfer to a named member, also after a lost reply or `OUTCOME_UNKNOWN`
   * with stage `replication_transfer`: a member that already leads answers with the same result.
   * Without a name the leader chooses the voter that has the most of the log. Do not repeat that
   * blindly, because each repeat moves the leadership again. The client sends it again after a
   * refusal only if the same member still leads.
   *
   * `transfer_failed` means that the members are the same and that the member that answers leads.
   * If it had to win an election again, its term is a later one, and leases and transactions from
   * before end with `stale_term`.
   */
  transferReplicationLeadership(memberId?: string): Promise<ChunkLeadershipTransfer> {
    const command = "ALTER REPLICATION GROUP";
    const operation = async (): Promise<ChunkLeadershipTransfer> => {
      const target = memberId === undefined ? "" : ` TO ${memberLiteral(memberId, command)}`;
      await this.requireFeature("quorum_failover", command);
      const transfer = parseLeadershipTransfer(await this.run(`${command} TRANSFER LEADERSHIP${target}`, [], command), command);
      const group = this.info?.replication?.group;
      // The next write asks the new leader at once instead of being refused.
      if (group?.state === "bootstrapped" && group.memberId !== transfer.leaderId) this.options.managedGroup?.invalidate(this.groupGeneration);
      return transfer;
    };
    return this.enqueue(memberId === undefined ? this.onOneLeader(operation) : operation);
  }

  // Runs a transfer that names no member. After a refusal it can run again on
  // the same member, but never on the next leader, which would lose the
  // leadership for no reason.
  private onOneLeader<T>(operation: () => Promise<T>): () => Promise<T> {
    let first: string | undefined;
    let refusal: unknown;
    return async () => {
      const group = this.info?.replication?.group;
      const identity = group?.state === "bootstrapped" ? group.identity : undefined;
      if (first !== undefined && first !== identity) throw refusal;
      first = identity;
      try {
        return await operation();
      } catch (error) {
        refusal = error;
        throw error;
      }
    };
  }

  /** Creates a durable slot; requires ADMIN on the table. */
  createSlot(table: string, name: string, options: ChunkSlotOptions = {}): Promise<void> {
    return this.enqueue(async () => {
      const statement = `CREATE SLOT ${options.ifNotExists ? "IF NOT EXISTS " : ""}${slotName(name)} ON ${checkName(table, "a table name")}${slotEpoch(options.ifEpoch, "CREATE SLOT")}${filterClause(options)}${slotOwner(options.owner)}${slotPartitionCount(options.partitions)}`;
      expectOk(await this.run(statement, [], "CREATE SLOT"), "CREATE SLOT");
    });
  }

  /** Drops a durable slot and its retention claim; requires ADMIN. */
  dropSlot(table: string, name: string, options: ChunkDropSlotOptions = {}): Promise<void> {
    return this.enqueue(async () => {
      const statement = `DROP SLOT ${options.ifExists ? "IF EXISTS " : ""}${slotName(name)} ON ${checkName(table, "a table name")}${slotEpoch(options.ifEpoch, "DROP SLOT")}`;
      expectOk(await this.run(statement, [], "DROP SLOT"), "DROP SLOT");
    });
  }

  /** Lists visible slots, including lost slots; acked is the written position. `prefix` lists only slots whose names start with it. */
  listSlots(table?: string, prefix?: string): Promise<ChunkSlot[]> {
    return this.enqueueRead(async () => {
      let statement = `SHOW SLOTS${table === undefined ? "" : ` ON ${checkName(table, "a table name")}`}`;
      if (prefix !== undefined) statement += ` PREFIX ${slotName(prefix)}`;
      const slots = parseSlots(await this.run(statement, [], "SHOW SLOTS"));
      if (prefix !== undefined && slots.some((slot) => !slot.name.startsWith(prefix))) {
        throw new ChunkProtocolError("malformed SHOW SLOTS reply: a slot does not start with the prefix", { phase: "protocol", command: "SHOW SLOTS" });
      }
      return slots;
    });
  }

  /** `CREATE TABLE`. The chunk and large-chunk sizes are fixed once created. */
  createTable(name: string, definition: ChunkTableDefinition | Omit<ChunkTableDefinition, "chunk">): Promise<void> {
    return this.enqueueSchema("CREATE TABLE", async () => {
      checkName(name, "a table name");
      if (definition.columns.length === 0) {
        throw requestError("a table needs at least one column", "CREATE TABLE");
      }
      const chunk = "chunk" in definition ? definition.chunk : undefined;
      const dims = chunk?.depth === undefined ? 2 : 3;
      const size = (what: string, value: { width: number; height: number; depth?: number }) => {
        if ((value.depth === undefined ? 2 : 3) !== dims) throw requestError(`${what} needs ${dims} dimensions`, "CREATE TABLE");
        const sides = [value.width, value.height, ...(dims === 3 ? [value.depth!] : [])];
        for (const n of sides) {
          if (!Number.isSafeInteger(n) || n < 1 || n > (what === "chunk" ? 4096 : 1_000_000)) {
            throw requestError(`${what} sizes are positive integers`, "CREATE TABLE");
          }
        }
        return sides.join(" x ");
      };
      if (chunk !== undefined && chunk.width * chunk.height * (chunk.depth ?? 1) > 1_048_576) {
        throw requestError("a chunk has at most 1048576 blocks", "CREATE TABLE");
      }
      let statement = `CREATE TABLE ${definition.ifNotExists ? "IF NOT EXISTS " : ""}${name} (${definition.columns.map((column) => columnDefinition(column, true)).join(", ")})`;
      if (chunk !== undefined) statement += ` CHUNK ${size("chunk", chunk)}`;
      if (definition.large !== undefined) {
        statement += ` LARGE ${size("large chunk", definition.large)}`;
      }
      if (definition.chunkColumns !== undefined && definition.chunkColumns.length !== 0) {
        statement += ` CHUNK COLUMNS (${definition.chunkColumns.map((column) => columnDefinition(column)).join(", ")})`;
      }
      for (const check of definition.checks ?? []) statement += ` ${checkDefinition(check, "CREATE TABLE")}`;
      const options = Object.entries(definition.options ?? {})
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => optionAssignment(key as keyof ChunkTableOptions, value));
      if (definition.follower !== undefined) {
        const epoch = definition.follower;
        if (typeof epoch !== "string" || !/^[0-9a-f]{32}$/i.test(epoch) || /^0{32}$/.test(epoch)) {
          throw requestError("follower needs a nonzero 32-digit hex epoch", "CREATE TABLE");
        }
        options.push(`follower = '${epoch}'`);
      }
      if (options.length > 0) statement += " WITH " + options.join(", ");
      await this.tableStatement(name, statement, "CREATE TABLE");
    });
  }

  /** `ALTER TABLE`: one column change or option. */
  alterTable(name: string, change: ChunkTableChange): Promise<void> {
    return this.enqueueSchema("ALTER TABLE", async () => {
      checkName(name, "a table name");
      let clause: string;
      switch (change.kind) {
        case "addColumn":
          clause = `ADD COLUMN ${change.ifNotExists ? "IF NOT EXISTS " : ""}${columnDefinition(change.column)}`;
          break;
        case "dropColumn":
          clause = `DROP COLUMN ${change.ifExists ? "IF EXISTS " : ""}${checkName(change.column, "a column name")}`;
          break;
        case "renameColumn":
          clause = `RENAME COLUMN ${checkName(change.column, "a column name")} TO ${checkName(change.to, "a column name")}`;
          break;
        case "addChunkColumn":
          clause = `ADD CHUNK COLUMN ${change.ifNotExists === true ? "IF NOT EXISTS " : ""}${columnDefinition(change.column)}`;
          break;
        case "dropChunkColumn":
          clause = `DROP CHUNK COLUMN ${change.ifExists === true ? "IF EXISTS " : ""}${checkName(change.column, "a column name")}`;
          break;
        case "renameChunkColumn":
          clause = `RENAME CHUNK COLUMN ${checkName(change.column, "a column name")} TO ${checkName(change.to, "a column name")}`;
          break;
        case "alterColumnType":
          clause = `ALTER COLUMN ${checkName(change.column, "a column name")} TYPE ${typeText(change.type)}`;
          if (change.using !== undefined) {
            if (!["clamp", "default", "truncate"].includes(change.using)) {
              throw requestError(`unknown conversion ${String(change.using)}`, "ALTER TABLE");
            }
            clause += ` USING ${change.using.toUpperCase()}`;
          }
          break;
        case "setOption":
          clause = `SET ${optionAssignment(change.option, change.value)}`;
          break;
        case "setDefault":
          clause = `ALTER COLUMN ${checkName(change.column, "a column name")} SET DEFAULT ${formatLiteral(change.value)}`;
          break;
        case "setCommitTimeDefault":
          clause = `ALTER COLUMN ${checkName(change.column, "a column name")} SET DEFAULT COMMIT_TIME`;
          break;
        case "dropDefault":
          clause = `ALTER COLUMN ${checkName(change.column, "a column name")} DROP DEFAULT`;
          break;
        case "setNullable":
          clause = `ALTER COLUMN ${checkName(change.column, "a column name")} ${change.nullable ? "SET" : "DROP"} NULL`;
          break;
        case "setRequired":
          clause = `ALTER COLUMN ${checkName(change.column, "a column name")} ${change.required ? "SET" : "DROP"} REQUIRED`;
          break;
        case "addCheck":
          clause = `ADD ${checkDefinition(change, "ALTER TABLE")}`;
          break;
        case "dropCheck":
          clause = `DROP CHECK ${change.ifExists === true ? "IF EXISTS " : ""}${checkName(change.name, "a check name")}`;
          break;
        case "renameTable":
          clause = `RENAME TO ${checkName(change.to, "a table name")}`;
          this.forget(change.to);
          break;
        default:
          throw requestError("unknown table change", "ALTER TABLE");
      }
      await this.tableStatement(name, `ALTER TABLE ${name} ${clause}`, "ALTER TABLE");
    });
  }

  /** Builds an index with a fixed-width key up to 256 bytes or a text or bytes prefix of 1 through 256 bytes. */
  createIndex(table: string, name: string, column: string, options: { ifNotExists?: boolean; prefix?: number } = {}): Promise<void> {
    return this.enqueueSchema("CREATE INDEX", async () => {
      const command = "CREATE INDEX";
      checkName(table, "a table name");
      checkName(name, "an index name");
      if (name.length > 63) throw requestError("an index name takes at most 63 bytes", command);
      const guard = options.ifNotExists === true ? " IF NOT EXISTS" : "";
      const { prefix } = options;
      if (prefix !== undefined && (!Number.isInteger(prefix) || prefix < 1 || prefix > 256)) {
        throw requestError("an index prefix takes 1 through 256 bytes", command);
      }
      await this.tableStatement(table, `${command}${guard} ${name} ON ${table} (${checkName(column, "a column name")}${prefix === undefined ? "" : ` PREFIX ${prefix}`})`, command);
    });
  }

  /** Removes a secondary index from a table. */
  dropIndex(table: string, name: string, options: { ifExists?: boolean } = {}): Promise<void> {
    return this.enqueueSchema("DROP INDEX", async () => {
      const command = "DROP INDEX";
      checkName(table, "a table name");
      checkName(name, "an index name");
      if (name.length > 63) throw requestError("an index name takes at most 63 bytes", command);
      const guard = options.ifExists === true ? " IF EXISTS" : "";
      await this.tableStatement(table, `${command}${guard} ${name} ON ${table}`, command);
    });
  }

  /** `DROP TABLE`: deletes the table and its data. Irreversible. */
  dropTable(name: string, options: { ifExists?: boolean } = {}): Promise<void> {
    return this.enqueueSchema("DROP TABLE", async () => {
      checkName(name, "a table name");
      await this.tableStatement(name, `DROP TABLE ${options.ifExists ? "IF EXISTS " : ""}${name}`, "DROP TABLE");
    });
  }

  /** `RECOVER TABLE`: serves a fenced table again once its state is checked. */
  recoverTable(name: string): Promise<void> {
    return this.enqueueSchema("RECOVER TABLE", async () => {
      checkName(name, "a table name");
      await this.tableStatement(name, `RECOVER TABLE ${name}`, "RECOVER TABLE");
    });
  }

  /** Promotes a follower on the connected server and returns its new lineage. */
  promoteTable(table: string): Promise<ChunkPromotionResult> {
    return this.enqueueSchema("PROMOTE TABLE", async () => {
      const command = "PROMOTE TABLE";
      if (this.options.addresses !== undefined) throw requestError("PROMOTE TABLE requires a direct, single-address connection", command);
      checkName(table, "a table name");
      try {
        return parsePromotion(await this.run(`${command} ${table}`, [], command), table);
      } finally {
        this.forget(table);
      }
    });
  }

  /** `SWAP TABLES`: each name serves the other table from then on. */
  swapTables(first: string, second: string): Promise<void> {
    return this.enqueueSchema("SWAP TABLES", async () => {
      checkName(first, "a table name");
      checkName(second, "a table name");
      try {
        await this.tableStatement(first, `SWAP TABLES ${first}, ${second}`, "SWAP TABLES");
      } finally {
        this.forget(second);
      }
    });
  }

  /** `SHOW TABLE STATS`: the table's epoch, completed revision, retained tombstones and deletion floor. */
  tableStats(name: string): Promise<ChunkTableStats> {
    return this.enqueueRead(async () => {
      const command = "SHOW TABLE STATS";
      return parseTableStats(await this.run(`${command} ${checkName(name, "a table name")}`, [], command));
    });
  }

  /** Checks the chunk images and WAL files of a serving table. */
  checkTable(name: string, selector?: ChunkCheckTableSelector): Promise<ChunkCheckTableResult> {
    return this.enqueue(async () => {
      const command = "CHECK TABLE";
      const table = checkName(name, "a table name");
      const selection = selector === undefined ? "" : ` ${aggregateSelector(selector, command)}`;
      await this.requireWithin(selector, command);
      return parseCheckTable(await this.run(`${command} ${table}${selection}`, [], command));
    });
  }

  /** `COMPACT TOMBSTONES`: forgets deletions below `before` and resolves the retained-deletion floor. */
  compactTombstones(name: string, before: bigint): Promise<bigint> {
    return this.enqueue(async () => {
      const command = "COMPACT TOMBSTONES";
      const statement = `${command} ${checkName(name, "a table name")} BEFORE ${revisionOf(before, "before", command)}`;
      return uint64Of(await this.run(statement, [], command), "retained deletion floor", command);
    });
  }

  /** A block's values by column name, or null when the block is absent. */
  getBlock(x: number, y: number, options: ChunkReadOptions = {}): Promise<ChunkRow | null> {
    return this.enqueueRead(() => this.getBlockOp([x, y], options));
  }

  /** Row, chunk version and schema version from one read boundary. */
  getBlockWithMetadata(x: number, y: number, options: ChunkReadOptions = {}): Promise<ChunkBlockMetadata> {
    return this.enqueueRead(() => this.getBlockWithMetadataOp([x, y], options));
  }

  /**
   * Sets columns of a block; a new block takes defaults for the others.
   * Values travel as parameters. Resolves the chunk version after the write.
   */
  setBlock(x: number, y: number, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.enqueue(async () => versionOf(await this.setBlockOp([x, y], values, options), "SET BLOCK"));
  }

  /** Deletes a block. Resolves the chunk version after it. */
  deleteBlock(x: number, y: number, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.enqueue(async () => versionOf(await this.deleteBlockOp([x, y], options), "DELETE BLOCK"));
  }

  /**
   * A chunk decoded by the table's schema: its version, which blocks are
   * present, and per column the values of the present blocks. A never-written
   * chunk is null; a written empty chunk keeps its form and version until collected.
   */
  getChunk(cx: number, cy: number, options: ChunkReadOptions = {}): Promise<ChunkState | null> {
    return this.enqueueRead(() => this.getChunkOp([cx, cy], options));
  }

  /** The chunk form as the server sends it, or null for a never-written chunk. */
  getChunkRaw(cx: number, cy: number, options: ChunkReadOptions = {}): Promise<Buffer | null> {
    return this.enqueueRead(() => this.getChunkRawOp([cx, cy], options));
  }

  /**
   * Replaces every column of the chunk with `state`, encoded by the table's
   * schema: a state from `getChunk`, or one built from `emptyChunk(schema)`.
   * Values of absent blocks are not sent. Resolves the chunk version after
   * the write.
   */
  setChunk(cx: number, cy: number, state: ChunkStateInput, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.enqueue(async () => versionOf(await this.setChunkOp([cx, cy], state, options), "SET CHUNK"));
  }

  /**
   * Writes a chunk form of every column (as `getChunkRaw` without `columns`
   * returns it); its chunk version is not read. A form of another schema
   * version than the table's rejects with `ChunkSchemaMismatchError`.
   */
  setChunkRaw(cx: number, cy: number, form: Uint8Array, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.enqueue(async () => versionOf(await this.setChunkRawOp([cx, cy], form, options), "SET CHUNK"));
  }

  /** Read a block at explicit three-axis coordinates without rounding int64 values. */
  getBlock3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, options: ChunkReadOptions = {}): Promise<ChunkRow | null> {
    return this.enqueueRead(() => this.getBlockOp([x, y, z], options));
  }

  getBlock3DWithMetadata(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, options: ChunkReadOptions = {}): Promise<ChunkBlockMetadata> {
    return this.enqueueRead(() => this.getBlockWithMetadataOp([x, y, z], options));
  }

  /** `SET BLOCK ... RETURNING`: the write and the block, before or after it; a refused condition or version resolves with `applied` false. */
  setBlockReturning(x: number, y: number, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options: ChunkReturningOptions = {}): Promise<ChunkWriteResult> {
    return this.enqueue(() => this.returningOp([x, y], values, options));
  }

  /** `DELETE BLOCK ... RETURNING OLD`: the deleted block; set `returning.old`. */
  deleteBlockReturning(x: number, y: number, options: ChunkReturningOptions = {}): Promise<ChunkWriteResult> {
    return this.enqueue(() => this.returningOp([x, y], null, options));
  }

  setBlock3DReturning(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options: ChunkReturningOptions = {}): Promise<ChunkWriteResult> {
    return this.enqueue(() => this.returningOp([x, y, z], values, options));
  }

  deleteBlock3DReturning(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, options: ChunkReturningOptions = {}): Promise<ChunkWriteResult> {
    return this.enqueue(() => this.returningOp([x, y, z], null, options));
  }

  setBlock3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.enqueue(async () => versionOf(await this.setBlockOp([x, y, z], values, options), "SET BLOCK"));
  }

  deleteBlock3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.enqueue(async () => versionOf(await this.deleteBlockOp([x, y, z], options), "DELETE BLOCK"));
  }

  getChunk3D(cx: ChunkAxis, cy: ChunkAxis, cz: ChunkAxis, options: ChunkReadOptions = {}): Promise<ChunkState | null> {
    return this.enqueueRead(() => this.getChunkOp([cx, cy, cz], options));
  }

  getChunkRaw3D(cx: ChunkAxis, cy: ChunkAxis, cz: ChunkAxis, options: ChunkReadOptions = {}): Promise<Buffer | null> {
    return this.enqueueRead(() => this.getChunkRawOp([cx, cy, cz], options));
  }

  setChunk3D(cx: ChunkAxis, cy: ChunkAxis, cz: ChunkAxis, state: ChunkStateInput, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.enqueue(async () => versionOf(await this.setChunkOp([cx, cy, cz], state, options), "SET CHUNK"));
  }

  setChunkRaw3D(cx: ChunkAxis, cy: ChunkAxis, cz: ChunkAxis, form: Uint8Array, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.enqueue(async () => versionOf(await this.setChunkRawOp([cx, cy, cz], form, options), "SET CHUNK"));
  }

  /** Replace selected block columns and presence while preserving chunk metadata. */
  setChunkColumns(cx: number, cy: number, columns: readonly string[], state: ChunkStateInput, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.enqueue(async () => versionOf(await this.setChunkColumnsOp([cx, cy], columns, state, options), "SET CHUNK"));
  }

  setChunkColumns3D(cx: ChunkAxis, cy: ChunkAxis, cz: ChunkAxis, columns: readonly string[], state: ChunkStateInput, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.enqueue(async () => versionOf(await this.setChunkColumnsOp([cx, cy, cz], columns, state, options), "SET CHUNK"));
  }

  /** Applies a list of global block edits within one chunk as one write. */
  setChunkBlocks(chunk: ChunkBlockPoint, edits: readonly ChunkBlockEdit[], options: ChunkBatchWriteOptions = {}): Promise<bigint> {
    return this.enqueue(async () => versionOf(await this.setChunkBlocksOp(chunk, edits, options), "SET CHUNK"));
  }

  /**
   * `SET AREA` or `SET BLOCKS`: updates every selected block in one commit.
   * Resolves the counts, the version of each changed chunk and, with
   * `returning`, the changed blocks.
   */
  setArea(selector: ChunkAreaWriteSelector, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options: ChunkAreaWriteOptions = {}): Promise<ChunkAreaWriteResult> {
    return this.enqueue(() => this.areaWriteOp(selector, values, options));
  }

  /** `DELETE AREA` or `DELETE BLOCKS`: deletes the selected present blocks in one commit. */
  deleteArea(selector: ChunkAreaWriteSelector, options: ChunkAreaWriteOptions = {}): Promise<ChunkAreaWriteResult> {
    return this.enqueue(() => this.areaWriteOp(selector, null, options));
  }

  /**
   * `COPY AREA` or `COPY BLOCKS`: places the selected blocks of `from` in
   * `into`, in one commit. `at` is the block that receives the lowest corner
   * of the selection's box. The result describes `into`. Rejects with
   * `ChunkConflictError`, with nothing changed, when a table is replaced meanwhile.
   */
  copyArea(selector: ChunkAreaWriteSelector, at: ChunkBlockPoint, options: ChunkAreaCopyOptions = {}): Promise<ChunkAreaWriteResult> {
    return this.enqueue(() => this.areaCopyOp("COPY", selector, at, options));
  }

  /** `MOVE AREA` or `MOVE BLOCKS`: like `copyArea` inside one table, and removes the blocks from their old place. */
  moveArea(selector: ChunkAreaWriteSelector, at: ChunkBlockPoint, options: ChunkAreaMoveOptions = {}): Promise<ChunkAreaWriteResult> {
    return this.enqueue(() => this.areaCopyOp("MOVE", selector, at, options));
  }

  /** `SET CHUNKS`: replaces whole chunks in one commit. A failed `ifVersion` or `ifAbsent` refuses the whole batch. */
  setChunks(chunks: readonly ChunkReplacement[], options: ChunkReplaceOptions = {}): Promise<ChunkAreaWriteResult> {
    return this.enqueue(() => this.setChunksOp(chunks, options));
  }

  /** Update named chunk columns without changing block values. */
  setChunkMetadata(cx: number, cy: number, values: Readonly<ChunkRow>, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.enqueue(async () => versionOf(await this.setChunkMetadataOp([cx, cy], values, options), "SET CHUNK"));
  }

  setChunkMetadata3D(cx: ChunkAxis, cy: ChunkAxis, cz: ChunkAxis, values: Readonly<ChunkRow>, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.enqueue(async () => versionOf(await this.setChunkMetadataOp([cx, cy, cz], values, options), "SET CHUNK"));
  }

  getArea3D(area: ChunkArea3D, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaEntry3D[]> {
    return this.enqueueRead(async () => (await this.getArea3DOp(area, options, false, false)).entries);
  }

  /** One bounded page; pass its non-null cursor to the next call. */
  getAreaPage(area: ChunkArea2D, options: ChunkAreaPageOptions = {}): Promise<ChunkAreaPage> {
    return this.areaPageCall(area, options, 2, false, (operation) => this.enqueueRead(operation));
  }

  getAreaRawPage(area: ChunkArea2D, options: ChunkAreaPageOptions = {}): Promise<ChunkAreaRawPage> {
    return this.areaPageCall(area, options, 2, true, (operation) => this.enqueueRead(operation));
  }

  getAreaPage3D(area: ChunkArea3D, options: ChunkAreaPageOptions3D = {}): Promise<ChunkAreaPage3D> {
    return this.areaPageCall(area, options, 3, false, (operation) => this.enqueueRead(operation));
  }

  getAreaRawPage3D(area: ChunkArea3D, options: ChunkAreaPageOptions3D = {}): Promise<ChunkAreaRawPage3D> {
    return this.areaPageCall(area, options, 3, true, (operation) => this.enqueueRead(operation));
  }

  getAreaRaw3D(area: ChunkArea3D, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaRawEntry3D[]> {
    return this.enqueueRead(async () => (await this.getArea3DOp(area, options, true, false)).entries);
  }

  getArea3DWithSchema(area: ChunkArea3D, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaMetadata<ChunkAreaEntry3D>> {
    return this.enqueueRead(() => this.getArea3DOp(area, options, false, true));
  }

  getAreaRaw3DWithSchema(area: ChunkArea3D, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaMetadata<ChunkAreaRawEntry3D>> {
    return this.enqueueRead(() => this.getArea3DOp(area, options, true, true));
  }

  /**
   * The chunks of an area that have a present block, in ascending `cx` then
   * `cy`, decoded by the table's schema. An area covers at most
   * `maxAreaChunks` chunks.
   */
  getArea(area: ChunkArea, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaEntry[]> {
    return this.enqueueRead(() => this.getAreaOp(area, options));
  }

  getAreaWithSchema(area: ChunkArea, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaMetadata<ChunkAreaEntry>> {
    return this.enqueueRead(() => this.getAreaWithSchemaOp(area, options, false));
  }

  getAreaRawWithSchema(area: ChunkArea, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaMetadata<ChunkAreaRawEntry>> {
    return this.enqueueRead(() => this.getAreaWithSchemaOp(area, options, true));
  }

  /** `getArea` with each chunk as the server sends its form. */
  getAreaRaw(area: ChunkArea, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaRawEntry[]> {
    return this.enqueueRead(() => this.getAreaRawOp(area, options));
  }

  /**
   * `AGGREGATE`: one result per function over the present blocks of a chunk,
   * box or ball, keyed by the function's lowercase name such as `sum(height)`.
   * Integer results are exact bigints, also beyond the int64 range.
   */
  aggregate(selector: ChunkAggregateSelector, functions: readonly ChunkAggregateFunction[], options: ChunkAggregateOptions = {}): Promise<ChunkAggregateResult> {
    return this.enqueueRead(() => this.aggregateOp(selector, functions, options, false) as Promise<ChunkAggregateResult>);
  }

  /** `AGGREGATE ... BY CHUNK`: one row per chunk with a present block, in coordinate order. */
  aggregateByChunk(selector: ChunkAggregateSelector, functions: readonly ChunkAggregateFunction[], options: ChunkAggregateOptions = {}): Promise<ChunkAggregateRow[]> {
    return this.enqueueRead(() => this.aggregateOp(selector, functions, options, true) as Promise<ChunkAggregateRow[]>);
  }

  /** How a read will find its blocks, such as `client.explain.getBlocksByValue(where)` (`EXPLAIN`). */
  readonly explain: ChunkExplain = this.explainReads((operation) => this.enqueueRead(operation));

  /** One page of matching blocks, with exact coordinates and an opaque continuation cursor. */
  getBlocksByValue(where: ChunkCondition, options: ChunkBlockLookupOptions = {}): Promise<ChunkBlockLookupPage> {
    return this.enqueueRead(() => this.blockLookupOp(where, options));
  }

  /** Reads one exact point with optional chunk and schema versions. */
  getBlockAt(point: ChunkBlockPoint, options: ChunkBlockPointsOptions = {}): Promise<ChunkBlockReadResult> {
    return this.enqueueRead(() => this.blockAtOp(point, options));
  }

  /** Reads a list of exact points in input order, preserving duplicates and missing rows. */
  getBlocksAt(points: readonly ChunkBlockPoint[], options: ChunkBlockPointsOptions = {}): Promise<ChunkBlockPointsResult> {
    return this.enqueueRead(() => this.blockPointsOp(points, options));
  }

  /** Reads a block box in one bounded reply. */
  getBlocksInRangeUnpaged(range: ChunkBlockRange, where?: ChunkCondition,
    options: Omit<ChunkBlockRangeOptions, "limit" | "after"> = {}): Promise<ChunkAreaMetadata<ChunkAreaPageEntry | ChunkAreaEntry3D>> {
    return this.enqueueRead(() => this.blockRangeOp(range, where, options, false));
  }

  /** One page of chunk forms clipped to an inclusive block range. */
  getBlocksInRange(range: ChunkBlockRange, where?: ChunkCondition, options: ChunkBlockRangeOptions = {}): Promise<ChunkAreaPage | ChunkAreaPage3D> {
    return this.enqueueRead(() => this.blockRangeOp(range, where, options));
  }

  /**
   * Runs `fn` in a transaction and resolves the version `COMMIT` gave every
   * chunk it wrote, or null when it wrote nothing. `fn` reads and writes
   * through `tx`; its reads see one snapshot of the table, and its writes
   * apply together at `COMMIT` or not at all.
   *
   * When the transaction ends with `CONFLICT` (another write changed what it
   * read or wrote, or a server limit ended it), nothing of it is applied and
   * `fn` runs again in a new transaction, after a pause of a few
   * milliseconds, up to `retries` times; then the `ChunkConflictError`
   * rejects. When `fn` throws, the transaction is rolled back and the error
   * rejects without running again. `fn` may run more than once, so it
   * should not have other effects until the returned promise resolves.
   *
   * `fn` may write several tables. The promise then resolves the highest of
   * their revisions; `transactionWithResult` resolves the revision of each.
   *
   * The transaction holds this client's connection: it starts once the
   * calls in flight have ended, and calls made meanwhile wait until it ends.
   * Inside `fn` use `tx`; calls on this client from inside it are refused.
   */
  async transaction(
    fn: (tx: ChunkTransaction) => unknown,
    options: ChunkTransactionOptions = {},
  ): Promise<bigint | null> {
    return commitVersion(await this.transactionWithResult(fn, options));
  }

  /**
   * `transaction()` with the whole reply of COMMIT: the commit ID and the
   * revision of each written table, or null when nothing was written.
   */
  async transactionWithResult(
    fn: (tx: ChunkTransaction) => unknown,
    options: ChunkTransactionOptions = {},
  ): Promise<ChunkCommitResult | null> {
    const retries = options.retries ?? DEFAULT_TRANSACTION_RETRIES;
    if (!Number.isSafeInteger(retries) || retries < 0) {
      throw new TypeError("retries must be a non-negative integer");
    }
    if (this.inCallback()) {
      throw requestError("transactions do not nest: use the transaction's tx inside its callback");
    }
    const beginParameters: ChunkParameter[] = [];
    let begin = options.readOnly === true ? "BEGIN READ ONLY" : "BEGIN";
    if (options.tag !== undefined) {
      if (options.readOnly === true) throw requestError("BEGIN READ ONLY does not accept TAG", "BEGIN");
      beginParameters.push(Buffer.from(checkWriteTag(options.tag, "BEGIN")));
      begin += " TAG $1";
    }
    const idRetries = this.checkIdRetries(options, "BEGIN");
    const id = options.id === undefined ? undefined : requestIdBytes(options.id, "BEGIN");
    if (id !== undefined) {
      if (options.readOnly === true) throw requestError("BEGIN READ ONLY does not accept ID", "BEGIN");
      beginParameters.push(id);
      begin += ` ID $${beginParameters.length}`;
    }
    const after = askedRequirement();
    const readOnly = begin === "BEGIN READ ONLY";
    let route: ChunkReadPreference | undefined;
    let conflicts = 0;
    let repeats = 0;
    // An earlier COMMIT may have applied. Its reads are out of date, so its
    // statements are not sent again: look the ID up, and run `fn` afresh
    // when the server knows no commit.
    let uncertain: ChunkError | undefined;
    let last: unknown;
    let deadline: number | undefined;
    while (true) {
      if (uncertain !== undefined) {
        const pause = repeatPause(repeats, last);
        if (repeats >= idRetries || performance.now() + pause >= deadline!) throw uncertain;
        repeats += 1;
        await timers.setTimeout(pause);
        try {
          const found = await this.showCommit(id!);
          if (found !== null) return commitResult(found);
        } catch (error) {
          last = error;
          if (repeatable(error) && !this.disposed) continue;
          throw uncertain;
        }
        // Past the window, no result does not mean no commit.
        if (performance.now() >= deadline!) throw uncertain;
        uncertain = undefined;
      }
      const tx: TransactionAttempt = {
        owner: this,
        open: true,
        socket: null,
        began: false,
        chain: Promise.resolve(),
        failure: null,
        stage: "begin",
        after,
      };
      await this.hold(tx);
      let error: unknown;
      const chosen = route ?? (readOnly && !this.groupLease ? this.readRoute(after) : "leader");
      try {
        if (this.rawTransaction !== null) throw requestError("finish the raw transaction before starting another", "BEGIN");
        if (this.options.managedGroup) await this.selectGroup(chosen);
        if (id !== undefined) {
          await this.requireFeature("request_ids", "BEGIN");
          deadline ??= performance.now() + requestIdWindowMs(this.info);
        }
        return await this.runAttempt(tx, fn, begin, beginParameters);
      } catch (caught) {
        error = caught;
      } finally {
        this.holder = null;
        this.releaseEnqueueSlot();
      }
      // BEGIN did not run, so `fn` has not run either.
      if (route === undefined && tx.stage === "begin") {
        route = this.nextRoute(error, after, chosen);
        if (route !== undefined) continue;
      }
      if (error instanceof ChunkConflictError && conflicts < retries) {
        conflicts += 1;
        await conflictPause(conflicts);
        continue;
      }
      if (id !== undefined && error instanceof ChunkError && tx.stage !== "callback") {
        // id_reused after a repeat: the earlier COMMIT arrived after all.
        const late = repeats > 0 && error instanceof ChunkServerError && error.reason === "id_reused";
        if (tx.stage === "commit" && isUnknownOutcome(error) || late || repeats > 0 && repeatable(error)) {
          uncertain = late ? outcomeUnknown(error, "COMMIT") : error;
          last = error;
          continue;
        }
      }
      throw error;
    }
  }

  /** `SHOW COMMIT`: the commit of a write or transaction with this `id`, or null when the server knows none. */
  showCommit(id: string | Uint8Array): Promise<ChunkCommitRecord | null> {
    const command = "SHOW COMMIT";
    return this.enqueue(async () => {
      const frame = requestIdBytes(id, command);
      await this.requireFeature("request_ids", command);
      return parseCommitRecord(await this.run("SHOW COMMIT $1", [frame], command));
    });
  }

  /** One page of the chunks that have a present block (`SCAN CHUNKS`). */
  async scanChunks({ table, area, after, limit, epoch }: ChunkScanOptions = {}): Promise<ChunkScanPage> {
    const page = await this.scanChunksWithOptions({ table, area, after, limit, epoch });
    return { chunks: page.chunks.map(({ cx, cy }) => ({ cx, cy })), more: page.more };
  }

  /** Scan retained two-dimensional versions and optional complete forms. */
  scanChunksWithOptions(options: ChunkScanDataOptions = {}): Promise<ChunkScanDataPage> {
    return this.enqueueRead(() => this.scanChunks2DOp(options));
  }

  private async scanChunks2DOp(options: ChunkScanDataOptions): Promise<ChunkScanDataPage> {
    const after = options.after === undefined ? undefined : [BigInt(checkCoordinate(options.after.cx, "after.cx")), BigInt(checkCoordinate(options.after.cy, "after.cy"))];
    const page = await this.scanChunksDataOp(options, 2, after);
    const { after: next, ...rest } = page;
    return { ...rest, ...(next === undefined ? {} : { after: { cx: integerOf({ type: "integer", value: next.cx }, "cx", "SCAN CHUNKS"), cy: integerOf({ type: "integer", value: next.cy }, "cy", "SCAN CHUNKS") } }), chunks: page.chunks.map(({ cx, cy, cz: _cz, ...chunk }): ChunkScanEntry => ({ ...chunk,
      cx: integerOf({ type: "integer", value: cx }, "cx", "SCAN CHUNKS"), cy: integerOf({ type: "integer", value: cy }, "cy", "SCAN CHUNKS") })) };
  }

  /** Two-dimensional scan pages with exact int64 coordinates and cursors. */
  scanChunks2D(options: ChunkScanOptions2D = {}): Promise<ChunkScanPage2D> {
    return this.enqueueRead(() => this.scanChunks2DExactOp(options));
  }

  private async scanChunks2DExactOp(options: ChunkScanOptions2D): Promise<ChunkScanPage2D> {
    const after = options.after === undefined ? undefined : [axis3D(options.after.cx, "after.cx"), axis3D(options.after.cy, "after.cy")];
    const { after: next, chunks, ...page } = await this.scanChunksDataOp(options, 2, after);
    return { ...page, chunks: chunks.map(({ cz: _cz, ...entry }) => entry),
      ...(next === undefined ? {} : { after: { cx: next.cx, cy: next.cy } }) };
  }

  /** Three-dimensional scans retain exact coordinates and tombstone versions. */
  scanChunks3D(options: ChunkScanOptions3D = {}): Promise<ChunkScanPage3D> {
    return this.enqueueRead(() => this.scanChunks3DOp(options));
  }

  private scanChunks3DOp(options: ChunkScanOptions3D): Promise<ChunkScanPage3D> {
    const after = options.after === undefined ? undefined : [axis3D(options.after.cx, "after.cx"), axis3D(options.after.cy, "after.cy"), axis3D(options.after.cz, "after.cz")];
    return this.scanChunksDataOp(options, 3, after);
  }

  scanAllChunks3D(options: Omit<ChunkScanOptions3D, "after" | "since" | "withData" | "columns" | "where" | "blocks"> = {}): AsyncGenerator<ChunkCoord3D, void, undefined> {
    return scanAllChunks3D(this, options);
  }

  /** @internal A page with the encoded forms, and the layout that they follow. */
  [kScanForms](options: Omit<ChunkScanOptions2D | ChunkScanOptions3D, "after">, dims: 2 | 3, after?: readonly bigint[]): Promise<{ page: Omit<ChunkScanPage3D, "chunks"> & { chunks: ChunkScanFormEntry[] }; layout: TableLayout }> {
    return this.enqueueRead(async () => {
      const raw: { layout?: TableLayout } = {};
      const page = await this.scanChunksDataOp(options, dims, after, raw);
      return { page, layout: raw.layout! };
    });
  }

  private async scanChunksDataOp(options: Omit<ChunkScanOptions2D | ChunkScanOptions3D, "after">, dims: 2 | 3, after: readonly bigint[] | undefined,
    raw?: { layout?: TableLayout }): Promise<ChunkScanPage3D> {
    const command = "SCAN CHUNKS", table = this.tableOf(options);
    if (options.area !== undefined && options.blocks !== undefined) throw requestError("AREA and BLOCKS exclude each other", command);
    const filtered = options.where !== undefined || options.blocks !== undefined;
    const blocks = options.blocks === undefined ? undefined : blockBounds(options.blocks, dims, command);
    if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) throw requestError("limit must be a positive integer", command);
    if (options.since !== undefined && (typeof options.since !== "bigint" || options.since < 0n || options.since > (1n << 64n) - 1n)) throw requestError("since must be a uint64 bigint", command);
    if (options.withData !== undefined && typeof options.withData !== "boolean") throw requestError("withData must be a boolean", command);
    if (options.columns !== undefined && options.withData !== true) throw requestError("column projections need WITH DATA", command);
    if (options.epoch !== undefined && (typeof options.epoch !== "string" || !/^[0-9a-f]{32}$/i.test(options.epoch))) throw requestError("epoch must be 32 hex digits", command);
    const filter = whereClause(options.where, command);
    if (filtered && options.since !== undefined && options.withData !== true) throw requestError("WHERE or BLOCKS with SINCE needs WITH DATA", command);
    const epoch = options.epoch?.toLowerCase();
    await this.requireWithin(options.area, command);
    return this.withLayout(table, async (layout) => {
      if ((layout.schema.dims ?? 2) !== dims) throw requestError(`table ${table} needs ${layout.schema.dims ?? 2} coordinates`, command);
      if (epoch !== undefined && layout.schema.epoch?.toLowerCase() !== epoch) throw requestError("scan position belongs to another table epoch", command);
      const indexes = columnIndexes(layout, options.columns);
      let statement = `SCAN CHUNKS FROM ${table}${options.area === undefined ? "" : ` ${aggregateSelector(options.area, command)}`}`;
      if (blocks !== undefined) statement += ` BLOCKS ${blocks[0].join(" ")} TO ${blocks[1].join(" ")}`;
      if (after !== undefined) statement += ` AFTER ${after.join(" ")}`;
      if (options.since !== undefined) statement += ` SINCE ${options.since}`;
      if (options.limit !== undefined) statement += ` LIMIT ${options.limit}`;
      statement += filter;
      if (options.withData) statement += ` WITH DATA${columnsClause(options.columns ?? [])}`;
      const reply = await this.run(statement, encodeArgs(layout, options.where?.args, command), command);
      if (raw !== undefined) raw.layout = layout;
      return decodeChunkScanPage(layout, reply, { dims, after, since: options.since, limit: options.limit, withData: options.withData === true, epoch, indexes, filtered, raw: raw !== undefined });
    });
  }

  /** Every chunk that has a present block, page by page (`limit` per page). */
  scanAllChunks(options: Omit<ChunkScanOptions, "after"> = {}): AsyncGenerator<ChunkCoord, void, undefined> {
    return scanAllChunks(this, options);
  }

  ping(): Promise<"PONG"> {
    return this.enqueueRead(async () => {
      expectOk(await this.run("PING", [], "PING"), "PING", "PONG");
      return "PONG" as const;
    });
  }

  /** Connections owned by this user incarnation, or all connections with ADMIN on *. */
  showConnections(): Promise<ChunkConnectionInfo[]> {
    return this.enqueueRead(async () => parseConnections(await this.run("SHOW CONNECTIONS", [], "SHOW CONNECTIONS")));
  }

  /** False means the target has no statement that can still be cancelled. */
  cancel(id: bigint): Promise<boolean> {
    return this.enqueue(async () => controlAcknowledgment(await this.run(`CANCEL ${connectionId(id)}`, [], "CANCEL"), "cancelled", "CANCEL"));
  }

  /** A self-kill is acknowledged before the server closes the connection. */
  killConnection(id: bigint): Promise<boolean> {
    return this.enqueue(async () => controlAcknowledgment(await this.run(`KILL CONNECTION ${connectionId(id)}`, [], "KILL CONNECTION"), "killed", "KILL CONNECTION"), true);
  }

  /** Resolves once every write acknowledged before it is durable (`FLUSH WAL`). */
  flushWal(): Promise<void> {
    return this.enqueue(async () => {
      expectOk(await this.run("FLUSH WAL", [], "FLUSH WAL"), "FLUSH WAL");
    });
  }

  /** `BACKUP TO`: copies every table to `destination`, a path below the server's `--backup-dir`. */
  backup(destination: string, options: ChunkBackupOptions = {}): Promise<ChunkBackupResult> {
    return this.enqueue(async () => {
      const skipDamaged = options.skipDamaged === true;
      const statement = `BACKUP TO ${backupPath(destination, "BACKUP")}${skipDamaged ? " SKIP DAMAGED" : ""}`;
      return parseBackup(await this.run(statement, [], "BACKUP"), skipDamaged);
    });
  }

  /** Applies a commit, schema, collect, compact or progress frame to the follower named by its epoch. */
  applyReplication(wire: Uint8Array): Promise<"applied" | "skipped"> {
    return this.enqueue(async () => {
      const command = "APPLY";
      const frame = replicationFrame(wire, command);
      if (["schema", "collect", "compact"].includes(frameHead(frame).kind ?? "")) await this.requireFeature("replication_apply_maintenance", command);
      return applyResult(await this.run("APPLY $1", [frame], command), command);
    });
  }

  /**
   * `APPLY GROUP`: applies the `replication` frames of one source commit
   * together. For a transaction over several tables, pass the frame of every
   * table in `txnTables` that has a follower here.
   */
  applyReplicationGroup(wires: readonly Uint8Array[]): Promise<"applied" | "skipped"> {
    const command = "APPLY GROUP";
    return this.enqueue(async () => {
      if (wires.length === 0) throw requestError("APPLY GROUP needs at least one replication frame", command);
      const frames = wires.map((wire) => replicationFrame(wire, command));
      await this.requireFeature("replication_apply_group", command);
      if (new Set(frames.map((frame) => frameHead(frame).epoch)).size > 1) await this.requireFeature("replication_apply_tables", command);
      return applyResult(await this.run(`${command} ${frames.map((_, i) => `$${i + 1}`).join(" ")}`, frames, command), command);
    });
  }

  /** Applies a catalog or catalog progress push and returns the saved position. */
  applyCatalog(wire: Uint8Array): Promise<ChunkPosition> {
    const command = "APPLY CATALOG";
    return this.enqueueSchema(command, async () => {
      const parameter = replicationFrame(wire, command);
      try {
        return parsePosition(await this.run("APPLY CATALOG $1", [parameter], command), command);
      } finally {
        this.clearSchemaCache();
      }
    });
  }

  /** Reads the receiver's saved catalog position. */
  showAppliedCatalog(): Promise<ChunkPosition | null> {
    const command = "SHOW APPLIED CATALOG";
    return this.enqueueRead(async () => {
      const reply = await this.run(command, [], command);
      return reply.type === "null" ? null : parsePosition(reply, command);
    });
  }

  /** `RESTORE TABLE`: restores `table` from a backup as a new table, named `options.as` or `table`. `allowSplit` restores it without the other tables of its transactions. */
  restoreTable(table: string, backup: string, options: { as?: string; allowSplit?: boolean } = {}): Promise<ChunkRestoreResult> {
    return this.enqueueSchema("RESTORE TABLE", async () => {
      const command = "RESTORE TABLE";
      const as = options.as === undefined ? "" : ` AS ${checkName(options.as, "a table name")}`;
      const statement = `${command} ${checkName(table, "a table name")} FROM ${backupPath(backup, command)}${as}${options.allowSplit === true ? " ALLOW SPLIT" : ""}`;
      try {
        return parseRestore(await this.run(statement, [], command));
      } finally {
        this.forget(options.as ?? table);
      }
    });
  }

  /** `RELOAD TLS`: new connections use the certificate and key read again from the server's files. */
  reloadTls(): Promise<void> {
    return this.enqueue(async () => {
      expectOk(await this.run("RELOAD TLS", [], "RELOAD TLS"), "RELOAD TLS");
    });
  }

  /** The server's metrics in Prometheus text format (`SHOW METRICS`). */
  metrics(): Promise<string> {
    return this.enqueueRead(async () => bulkOf(await this.run("SHOW METRICS", [], "SHOW METRICS"), "SHOW METRICS").toString("utf8"));
  }

  /**
   * `CREATE USER`. The client computes the SCRAM verifier from the password
   * and sends only the verifier. Needs `MANAGES USERS`.
   */
  createUser(name: string, password: string, options: ChunkCreateUserOptions = {}): Promise<void> {
    return this.enqueue(async () => {
      checkName(name, "a user name");
      const verifier = await this.verifier(password);
      const manages = options.managesUsers === true ? " MANAGES USERS" : "";
      const binding = options.requiresChannelBinding === true ? " REQUIRE CHANNEL BINDING" : "";
      const guard = options.ifNotExists ? "IF NOT EXISTS " : "";
      expectOk(await this.run(`CREATE USER ${guard}${name} VERIFIER $1${manages}${binding}`, [verifier], "CREATE USER"), "CREATE USER");
    });
  }

  /**
   * `ALTER USER ... VERIFIER`: a new password, sent as its verifier. Users
   * may change their own; others need `MANAGES USERS`. The client keeps
   * logging in with the password it was given.
   */
  setPassword(name: string, password: string): Promise<void> {
    return this.enqueue(async () => {
      checkName(name, "a user name");
      const verifier = await this.verifier(password);
      expectOk(await this.run(`ALTER USER ${name} VERIFIER $1`, [verifier], "ALTER USER"), "ALTER USER");
    });
  }

  /**
   * `ALTER USER ... ADD VERIFIER`: a second verifier, so the old and the new
   * password both log in while clients move to the new one; then run
   * `dropOldVerifier`. The verifier must use the salt and iterations of the
   * user's current one: `scramVerifier(password, { salt, iterations })`.
   */
  addVerifier(name: string, verifier: string): Promise<void> {
    return this.enqueue(async () => {
      checkName(name, "a user name");
      if (typeof verifier !== "string" || !/^SCRAM-SHA-256\$[0-9]+:[A-Za-z0-9+\/]+=*\$[A-Za-z0-9+\/]+=*:[A-Za-z0-9+\/]+=*$/.test(verifier)) {
        throw requestError("addVerifier needs a SCRAM-SHA-256 verifier", "ALTER USER");
      }
      expectOk(await this.run(`ALTER USER ${name} ADD VERIFIER $1`, [Buffer.from(verifier)], "ALTER USER"), "ALTER USER");
    });
  }

  /**
   * Adds a second password for the user this client logged in as (`ALTER
   * USER ... ADD VERIFIER`), with the salt and iterations of the verifier its
   * login matched, and logs in with it from then on. Both passwords log in
   * until `dropOldVerifier(user)`: move every other client first. Needs a
   * client with a user.
   */
  rotatePassword(newPassword: string): Promise<void> {
    return this.enqueue(async () => {
      const user = this.options.user;
      if (user === "" || this.loginVerifier === null) throw requestError("rotatePassword needs a client logged in as a user", "ALTER USER");
      if (typeof newPassword !== "string" || newPassword === "") throw requestError("a password is a non-empty string", "ALTER USER");
      const verifier = await scramVerifierAsync(newPassword, this.loginVerifier);
      expectOk(await this.run(`ALTER USER ${user} ADD VERIFIER $1`, [Buffer.from(verifier, "utf8")], "ALTER USER"), "ALTER USER");
      this.options.password = newPassword;
    });
  }

  /** `ALTER USER ... DROP OLD VERIFIER`: only the added verifier's password logs in from then on. */
  dropOldVerifier(name: string): Promise<void> {
    return this.enqueue(async () => {
      checkName(name, "a user name");
      expectOk(await this.run(`ALTER USER ${name} DROP OLD VERIFIER`, [], "ALTER USER"), "ALTER USER");
    });
  }

  /** `ALTER USER ... [NO] MANAGES USERS`. */
  setManagesUsers(name: string, managesUsers: boolean): Promise<void> {
    return this.enqueue(async () => {
      checkName(name, "a user name");
      const clause = managesUsers ? "MANAGES USERS" : "NO MANAGES USERS";
      expectOk(await this.run(`ALTER USER ${name} ${clause}`, [], "ALTER USER"), "ALTER USER");
    });
  }

  /** `ALTER USER ... [NO] REQUIRE CHANNEL BINDING`: whether the user logs in only with a login bound to its TLS connection. */
  setRequiresChannelBinding(name: string, requiresChannelBinding: boolean): Promise<void> {
    return this.enqueue(async () => {
      checkName(name, "a user name");
      const clause = requiresChannelBinding ? "REQUIRE CHANNEL BINDING" : "NO REQUIRE CHANNEL BINDING";
      expectOk(await this.run(`ALTER USER ${name} ${clause}`, [], "ALTER USER"), "ALTER USER");
    });
  }

  /** `ALTER USER ... LIMIT`: connection and statement-rate limits; zero disables a limit. Needs `MANAGES USERS`. */
  setUserLimits(name: string, limits: ChunkUserLimits): Promise<void> {
    return this.enqueue(async () => {
      checkName(name, "a user name");
      expectOk(await this.run(`ALTER USER ${name} ${userLimitsClause(limits)}`, [], "ALTER USER"), "ALTER USER");
    });
  }

  /** `DROP USER`. */
  dropUser(name: string, options: { ifExists?: boolean } = {}): Promise<void> {
    return this.enqueue(async () => {
      checkName(name, "a user name");
      expectOk(await this.run(`DROP USER ${options.ifExists ? "IF EXISTS " : ""}${name}`, [], "DROP USER"), "DROP USER");
    });
  }

  /** `GRANT <right> ON <table> TO <user>`; `"*"` stands for every table, those created later included. */
  grant(right: ChunkRight | readonly ChunkRight[], table: string, user: string): Promise<void> {
    return this.enqueue(async () => {
      const statement = `GRANT ${grantTarget(table, "GRANT", right)} TO ${checkName(user, "a user name")}`;
      expectOk(await this.run(statement, [], "GRANT"), "GRANT");
    });
  }

  /** `REVOKE <right> ON <table> FROM <user>`: takes away the right and those above it. */
  revoke(right: ChunkRight | readonly ChunkRight[], table: string, user: string): Promise<void> {
    return this.enqueue(async () => {
      const statement = `REVOKE ${grantTarget(table, "REVOKE", right)} FROM ${checkName(user, "a user name")}`;
      expectOk(await this.run(statement, [], "REVOKE"), "REVOKE");
    });
  }

  /** Applied migrations within your rights, in applied order (`SHOW MIGRATIONS`). */
  listMigrations(): Promise<ChunkMigrationRecord[]> {
    return this.enqueueRead(async () => parseMigrations(await this.run("SHOW MIGRATIONS", [], "SHOW MIGRATIONS")));
  }

  /** Users with their rights (`SHOW USERS`). Needs `MANAGES USERS`. */
  listUsers(): Promise<ChunkUser[]> {
    return this.enqueueRead(async () => {
      const command = "SHOW USERS";
      return itemsOf(await this.run(command, [], command), command).map((item) => parseUser(item, command));
    });
  }

  private async verifier(password: string): Promise<Buffer> {
    if (typeof password !== "string") {
      throw requestError("a password is a string");
    }
    return Buffer.from(await scramVerifierAsync(password, { iterations: this.options.verifierIterations }), "utf8");
  }

  // The statements of the block, chunk and area methods, shared by this
  // client's calls and a transaction's. Writes resolve the reply: a version,
  // or null inside a transaction.

  private async getBlockOp(point: GridPoint, options: ChunkReadOptions): Promise<ChunkRow | null> {
    const table = this.tableOf(options);
    const at = pointClause(point);
    return await this.withLayout(table, async (layout) => {
      const indexes = columnIndexes(layout, options.columns);
      const names = indexes.map((index) => layout.schema.columns[index].name);
      const reply = await this.run(`GET BLOCK ${at} FROM ${table}${columnsClause(names)}`, [], "GET BLOCK");
      if (reply.type === "null") {
        return null;
      }
      if (reply.type !== "array" || reply.items.length < indexes.length) {
        throw new StaleSchemaError(`GET BLOCK answered ${reply.type === "array" ? reply.items.length : reply.type} values for ${indexes.length} columns`, {
          phase: "protocol",
          command: "GET BLOCK",
        });
      }
      return Object.fromEntries(indexes.map((index, i) => {
        const column = layout.schema.columns[index];
        return [column.name, valueFromReply(column, reply.items[i])];
      }));
    });
  }

  private async blockAtOp(point: ChunkBlockPoint, options: ChunkBlockPointsOptions): Promise<ChunkBlockReadResult> {
    const command = "GET BLOCK", at = blockPointClause(point), table = this.tableOf(options);
    const withVersion = options.withVersion === true, withSchema = options.withSchema === true;
    return this.withLayout(table, async (layout) => {
      if (point.length !== (layout.schema.dims ?? 2)) throw requestError("GET BLOCK point has the wrong table dimensionality", command);
      const columns = columnIndexes(layout, options.columns).map((index) => layout.schema.columns[index]);
      const projection = columnsClause(columns.map((column) => column.name));
      const statement = `GET BLOCK ${at} FROM ${table}${projection}${withVersion ? " WITH VERSION" : ""}${withSchema ? " WITH SCHEMA" : ""}`;
      return decodeBlockRead(await this.run(statement, [], command), columns, withVersion, withSchema, BigInt(layout.schema.version), command);
    });
  }

  private async blockPointsOp(points: readonly ChunkBlockPoint[], options: ChunkBlockPointsOptions): Promise<ChunkBlockPointsResult> {
    const at = blockPointsClause(points), count = points.length, dims = points[0].length;
    const table = this.tableOf(options);
    const withVersion = options.withVersion === true, withSchema = options.withSchema === true;
    return this.withLayout(table, async (layout) => {
      if (dims !== (layout.schema.dims ?? 2)) throw requestError("GET BLOCKS points have the wrong table dimensionality", BLOCK_LOOKUP);
      const columns = columnIndexes(layout, options.columns).map((index) => layout.schema.columns[index]);
      const projection = columnsClause(columns.map((column) => column.name));
      const statement = `GET BLOCKS ${at} FROM ${table}${projection}${withVersion ? " WITH VERSION" : ""}${withSchema ? " WITH SCHEMA" : ""}`;
      await this.ensureConnected(BLOCK_LOOKUP);
      const limits: ReplyLimits = {
        ...this.areaReplyLimits(), maxAreaChunks: count, shape: withSchema ? "schemaRows" : "rows",
        blockRowWidth: columns.length + (withVersion ? 2 : 0),
      };
      const reply = await this.send(statement, [], BLOCK_LOOKUP, true, limits);
      if (reply.type === "error") throw this.serverError(reply, BLOCK_LOOKUP);
      return decodeBlockPoints(reply, columns, count, { withSchema, withVersion }, BigInt(layout.schema.version));
    });
  }

  private async blockLookupOp(where: ChunkCondition, options: ChunkBlockLookupOptions): Promise<ChunkBlockLookupPage> {
    if (where === undefined) throw requestError("GET BLOCKS requires a WHERE condition", BLOCK_LOOKUP);
    const filter = whereClause(where, BLOCK_LOOKUP);
    const { suffix, limit } = blockLookupOptions(options);
    const table = this.tableOf(options);
    return this.withLayout(table, async (layout) => {
      await this.ensureConnected(BLOCK_LOOKUP);
      if (!this.info?.features?.includes("block_value_lookup")) throw requestError("the server does not support block_value_lookup", BLOCK_LOOKUP);
      const indexes = columnIndexes(layout, options.columns);
      const columns = indexes.map((index) => layout.schema.columns[index]);
      const projection = columnsClause(columns.map((column) => column.name));
      const statement = `GET BLOCKS FROM ${table}${filter}${projection}${suffix}`;
      const dims = layout.schema.dims ?? 2;
      const limits: ReplyLimits = {
        ...this.areaReplyLimits(), shape: "lookupPage", maxAreaChunks: limit, blockRowWidth: dims + columns.length,
      };
      const reply = await this.send(statement, encodeArgs(layout, where.args, BLOCK_LOOKUP), BLOCK_LOOKUP, true, limits);
      if (reply.type === "error") throw this.serverError(reply, BLOCK_LOOKUP);
      return decodeBlockLookup(reply, dims, columns, limit);
    }, (error, layout) => {
      if (!(error instanceof ChunkInvalidArgumentError) || error.reason !== "invalid_argument") return false;
      // GET BLOCKS has no schema version in its row page. The server currently
      // identifies a missing projected column by its diagnostic text.
      const missing = /^the table has no column ([a-z_][a-z0-9_]*); use DESCRIBE <table> to check column names$/.exec(error.detail)?.[1];
      return missing !== undefined && layout.schema.columns.some(({ name }) => name === missing) &&
        (options.columns === undefined || options.columns.length === 0 || options.columns.includes(missing));
    });
  }

  private blockRangeOp(range: ChunkBlockRange, where: ChunkCondition | undefined, options: ChunkBlockRangeOptions, paged?: true): Promise<ChunkAreaPage | ChunkAreaPage3D>;
  private blockRangeOp(range: ChunkBlockRange, where: ChunkCondition | undefined, options: ChunkBlockRangeOptions, paged: false): Promise<ChunkAreaMetadata<ChunkAreaPageEntry | ChunkAreaEntry3D>>;
  private async blockRangeOp(range: ChunkBlockRange, where: ChunkCondition | undefined, options: ChunkBlockRangeOptions, paged = true):
    Promise<ChunkAreaPage | ChunkAreaPage3D | ChunkAreaMetadata<ChunkAreaPageEntry | ChunkAreaEntry3D>> {
    if (!paged && (options.limit !== undefined || options.after !== undefined)) {
      throw requestError("an unpaged GET BLOCKS does not take limit or after", BLOCK_LOOKUP);
    }
    if (options.allowScan === true && where === undefined) throw requestError("ALLOW SCAN requires WHERE", BLOCK_LOOKUP);
    const scaled = areaScale(options);
    const filter = whereClause(where, BLOCK_LOOKUP);
    if (options.allowScan !== undefined && typeof options.allowScan !== "boolean") throw requestError("allowScan must be a boolean", BLOCK_LOOKUP);
    const table = this.tableOf(options);
    return this.withLayout(table, async (layout) => {
      await this.ensureConnected(BLOCK_LOOKUP);
      const request = blockRangeRequest(range, options, layout.schema.chunk);
      const areaLimits = this.areaReplyLimits();
      const limit = request.limit ?? areaLimits.maxAreaChunks;
      if (limit > areaLimits.maxAreaChunks) throw requestError("GET BLOCKS limit exceeds maxAreaChunks", BLOCK_LOOKUP);
      const indexes = columnIndexes(layout, request.options.columns);
      const names = indexes.map((index) => layout.schema.columns[index].name);
      const after = request.after === undefined ? "" : ` AFTER ${request.after.join(" ")}`;
      const scan = options.allowScan === true ? " ALLOW SCAN" : "";
      const page = paged ? ` LIMIT ${limit}${after}` : "";
      const statement = `GET BLOCKS ${request.clause} FROM ${table}${columnsClause(names)}${page} WITH SCHEMA${scaleClause(scaled)}${filter}${scan}`;
      const response = await this.runArea(statement, paged ? "schemaPage" : "schemaRows", limit, encodeArgs(layout, where?.args, BLOCK_LOOKUP), BLOCK_LOOKUP);
      if (paged) return this.readAreaPage(response, request, areaLimits.maxAreaChunks, layout, indexes, false, scaled) as ChunkAreaPage | ChunkAreaPage3D;
      return this.decodeAreaResponse(response, (reply, checkpoint) => {
        const [version, rows] = itemsOf(reply, BLOCK_LOOKUP);
        if (version === undefined || rows === undefined) throw new ChunkProtocolError("GET BLOCKS metadata is missing fields", { phase: "protocol", command: BLOCK_LOOKUP });
        const schemaVersion = uint64Of(version, "schema version", BLOCK_LOOKUP);
        this.checkReadSchema(layout, schemaVersion);
        const items = itemsOf(rows, BLOCK_LOOKUP);
        checkDecodedChunkCells(layout, indexes, items.length, BLOCK_LOOKUP, scaled);
        const entries = items.map((item) => {
          checkpoint();
          const fields = itemsOf(item, BLOCK_LOOKUP);
          if (fields.length < request.dims + 1) throw new ChunkProtocolError("GET BLOCKS row is missing fields", { phase: "protocol", command: BLOCK_LOOKUP });
          return { cx: int64Of(fields[0], "cx", BLOCK_LOOKUP), cy: int64Of(fields[1], "cy", BLOCK_LOOKUP),
            ...(request.dims === 3 ? { cz: int64Of(fields[2], "cz", BLOCK_LOOKUP) } : {}),
            chunk: decodeSectionedChunk(layout, bulkOf(fields[request.dims], BLOCK_LOOKUP), indexes, scaled) };
        });
        return { entries, schemaVersion };
      });
    });
  }

  private async getBlockWithMetadataOp(point: GridPoint, options: ChunkReadOptions): Promise<ChunkBlockMetadata> {
    const table = this.tableOf(options);
    return this.withLayout(table, async (layout) => {
      const indexes = columnIndexes(layout, options.columns);
      const names = indexes.map((index) => layout.schema.columns[index].name);
      const statement = `GET BLOCK ${pointClause(point)} FROM ${table}${columnsClause(names)} WITH VERSION WITH SCHEMA`;
      const reply = await this.run(statement, [], "GET BLOCK");
      const items = itemsOf(reply, "GET BLOCK");
      if (items.length < 3) throw new ChunkProtocolError("GET BLOCK metadata is missing fields", { phase: "protocol", command: "GET BLOCK" });
      const version = items[0].type === "null" ? null : uint64Of(items[0], "version", "GET BLOCK");
      const schemaVersion = uint64Of(items[1], "schema version", "GET BLOCK");
      this.checkReadSchema(layout, schemaVersion);
      const values = items[2];
      if (values.type === "null") return { version, schemaVersion, row: null };
      if (values.type !== "array" || values.items.length < indexes.length) throw new StaleSchemaError("GET BLOCK row does not match schema", { phase: "protocol", command: "GET BLOCK" });
      const row = Object.fromEntries(indexes.map((index, i) => [layout.schema.columns[index].name, valueFromReply(layout.schema.columns[index], values.items[i])]));
      return { version, schemaVersion, row };
    });
  }

  private checkReadSchema(layout: TableLayout, version: bigint): void {
    if (version !== BigInt(layout.schema.version)) throw new StaleSchemaError("read metadata differs from cached schema", { phase: "protocol" });
  }

  private async setBlockOp(
    point: GridPoint,
    values: Readonly<Record<string, ChunkValue | ChunkExpr>>,
    options: ChunkWriteOptions,
    returning?: ReturningRequest,
  ): Promise<ChunkReply> {
    const table = this.writeTableOf(options);
    const at = pointClause(point);
    const condition = writeClause(options, "SET BLOCK");
    const names = Object.keys(values);
    if (names.length === 0) {
      throw requestError("setBlock needs at least one column", "SET BLOCK");
    }
    return await this.withLayout(table, async (layout) => {
      const parameters = encodeArgs(layout, options.args, "SET BLOCK");
      const assignments = assignmentList(layout, values, parameters);
      const guard = bindVersion(condition, options, parameters);
      if (returning) returning.layout = layout;
      const suffix = returning?.suffix ?? "";
      return await this.runWrite(`SET BLOCK ${at} IN ${table} ${assignments}${guard}${suffix}`, options, parameters, "SET BLOCK");
    });
  }

  // A write with RETURNING: the reply {applied, version, rows} decoded with
  // the table's columns.
  private async returningOp(point: GridPoint, values: Readonly<Record<string, ChunkValue | ChunkExpr>> | null, options: ChunkReturningOptions): Promise<ChunkWriteResult> {
    const command = values === null ? "DELETE BLOCK" : "SET BLOCK";
    const { suffix, names } = returningClause(options.returning ?? {}, values === null, command);
    const request: ReturningRequest = { suffix };
    const reply = values === null ? await this.deleteBlockOp(point, options, request) : await this.setBlockOp(point, values, options, request);
    return this.decodeWrite(request.layout!, (layout) => parseWriteResult(layout, names, reply, command));
  }

  // Decode outside the schema retry loop. A later DESCRIBE cannot identify
  // the layout that produced these rows, and the write must never be replayed.
  private decodeWrite<T>(layout: TableLayout, decode: (layout: TableLayout) => T): T {
    try {
      return decode(layout);
    } catch (error) {
      if (this.schemas.get(layout.schema.table) === layout) this.forget(layout.schema.table);
      throw error;
    }
  }

  private explainReads(schedule: (operation: () => Promise<ChunkReadPlan>) => Promise<ChunkReadPlan>): ChunkExplain {
    const plan = (read: () => Promise<unknown>) => schedule(() => this.explained(read));
    return {
      getBlocksByValue: (where, options = {}) => plan(() => this.blockLookupOp(where, options)),
      getBlocksInRange: (range, where, options = {}) => plan(() => this.blockRangeOp(range, where, options)),
      getBlocksInRangeUnpaged: (range, where, options = {}) => plan(() => this.blockRangeOp(range, where, options, false)),
      getArea: (area, options = {}) => plan(() => this.getAreaOp(area, options)),
      getArea3D: (area, options = {}) => plan(() => this.getArea3DOp(area, options, false, false)),
      getAreaPage: (area, options = {}) => this.areaPageCall(area, options, 2, false, plan),
      getAreaPage3D: (area, options = {}) => this.areaPageCall(area, options, 3, false, plan),
      scanChunks: (options = {}) => plan(() => this.scanChunks2DOp(options)),
      scanChunks2D: (options = {}) => plan(() => this.scanChunks2DExactOp(options)),
      scanChunks3D: (options = {}) => plan(() => this.scanChunks3DOp(options)),
      aggregate: (selector, functions, options = {}) => plan(() => this.aggregateOp(selector, functions, options, false)),
      aggregateByChunk: (selector, functions, options = {}) => plan(() => this.aggregateOp(selector, functions, options, true)),
    };
  }

  // Runs a read that builds its statement and parameters as usual. `send`
  // puts EXPLAIN before them and ends the read with the plan.
  private async explained(read: () => Promise<unknown>): Promise<ChunkReadPlan> {
    await this.requireFeature("explain", EXPLAIN);
    this.sendTurns.getStore()!.explain = true;
    try {
      await read();
    } catch (error) {
      if (error instanceof ExplainedRead) return error.plan;
      throw error;
    }
    throw new Error("the read sent no statement to explain");
  }

  private async requireFeature(feature: string, command: string): Promise<void> {
    await this.ensureConnected(command);
    if (!this.info?.features?.includes(feature)) throw requestError(`the server does not support ${feature}`, command);
  }

  private async requireWithin(area: object | undefined, command: string): Promise<void> {
    if (area !== undefined && "within" in area && area.within !== undefined) await this.requireFeature("area_within", command);
  }

  // SET or DELETE over an area or a block box; `values` is null for DELETE.
  private async areaWriteOp(selector: ChunkAreaWriteSelector, values: Readonly<Record<string, ChunkValue | ChunkExpr>> | null,
    options: ChunkAreaWriteOptions): Promise<ChunkAreaWriteResult> {
    const command = `${values === null ? "DELETE" : "SET"} ${"blocks" in selector ? "BLOCKS" : "AREA"}`;
    noRequestId(options, command);
    if ("chunk" in selector) throw requestError(`${command} selects an area or blocks`, command);
    const table = this.tableOf(options), where = options.where, at = aggregateSelector(selector, command);
    if (values !== null && Object.keys(values).length === 0) throw requestError(`${command} needs at least one column`, command);
    if (options.args !== undefined && where?.args !== undefined) throw requestError("args and where.args exclude each other", command);
    const filter = whereClause(where, command);
    const returning = options.returning === undefined ? undefined : returningClause(options.returning, values === null, command);
    await this.requireWithin(selector, command);
    const { reply, layout } = await this.withLayout(table, async (layout) => {
      await this.requireFeature("area_writes", command);
      const parameters = encodeArgs(layout, options.args ?? where?.args, command);
      const target = values === null ? `DELETE ${at} FROM ${table}` : `SET ${at} IN ${table} ${assignmentList(layout, values, parameters)}`;
      const statement = statementWithWriteOptions(`${target}${filter}${returning?.suffix ?? ""}`, { tag: options.tag }, parameters, command);
      return { reply: await this.run(statement, parameters, command), layout };
    });
    return this.decodeWrite(layout, () => parseAreaWrite(layout, returning, reply, command));
  }

  // COPY or MOVE of an area or a block box. The condition reads the source
  // table, and the reply describes the target.
  private async areaCopyOp(verb: "COPY" | "MOVE", selector: ChunkAreaWriteSelector, at: ChunkBlockPoint,
    options: ChunkAreaCopyOptions & ChunkAreaMoveOptions): Promise<ChunkAreaWriteResult> {
    const command = `${verb} ${"blocks" in selector ? "BLOCKS" : "AREA"}`, move = verb === "MOVE";
    noRequestId(options, command);
    if ("chunk" in selector) throw requestError(`${command} selects an area or blocks`, command);
    if (move ? options.from !== undefined || options.into !== undefined : options.table !== undefined) {
      throw requestError(move ? "moveArea takes one table" : "copyArea names its tables with from and into", command);
    }
    const source = this.tableOf(move ? options : { table: options.from }), target = move ? source : this.tableOf({ table: options.into });
    const { where } = options, area = aggregateSelector(selector, command), point = blockPointClause(at);
    const dims = "blocks" in selector ? selector.blocks[0].length : "cz" in selector || "cz0" in selector ? 3 : 2;
    if (at.length !== dims) throw requestError("the target position and the selection have different dimensions", command);
    const returning = options.returning === undefined ? undefined : returningClause(options.returning, false, command);
    const text = `${verb} ${area} ${move ? `IN ${source}` : `FROM ${source} INTO ${target}`} AT ${point}` +
      `${options.clearAbsent === true ? " CLEAR ABSENT" : ""}${whereClause(where, command)}${returning?.suffix ?? ""}`;
    await this.requireWithin(selector, command);
    // Only parameters need the source's columns.
    const first = where?.args === undefined ? target : source;
    try {
      const { reply, layout } = await this.withLayout(first, async (known) => {
        await this.requireFeature("area_copy", command);
        const layout = first === target ? known : await this.layoutOf(target);
        const parameters = encodeArgs(known, where?.args, command);
        const statement = statementWithWriteOptions(text, { tag: options.tag }, parameters, command);
        return { reply: await this.run(statement, parameters, command), layout };
      });
      return this.decodeWrite(layout, () => parseAreaWrite(layout, returning, reply, command));
    } catch (error) {
      if (error instanceof ChunkNoTableError || error instanceof ChunkConflictError && error.reason === "table_changed") {
        this.forget(source);
        this.forget(target);
      }
      throw error;
    }
  }

  private async setChunksOp(chunks: readonly ChunkReplacement[], options: ChunkReplaceOptions): Promise<ChunkAreaWriteResult> {
    const command = "SET CHUNKS";
    noRequestId(options, command);
    if (chunks.length === 0) throw requestError("SET CHUNKS needs at least one chunk", command);
    const table = this.tableOf(options);
    if (this.singleTable !== undefined && chunks.some(({ ifVersion }) => ifVersion !== undefined)) {
      throw requestError("IF VERSION requires a direct, single-address connection", command);
    }
    const { reply, layout } = await this.withLayout(table, async (layout) => {
      await this.requireFeature("area_writes", command);
      const dims = layout.schema.dims ?? 2, limit = chunkFormLimit(layout);
      const parameters: ChunkParameter[] = [];
      const list = chunks.map((entry) => {
        if (entry.chunk.length !== dims) throw requestError("SET CHUNKS coordinates have the wrong table dimensionality", command);
        if ((entry.state === undefined) === (entry.form === undefined)) throw requestError("SET CHUNKS takes either state or form for each chunk", command);
        if (entry.form === undefined) {
          parameters.push(encodeChunkForm(fullForms(layout), entry.state));
        } else {
          if (!(entry.form instanceof Uint8Array)) throw requestError("SET CHUNKS takes a chunk form as a Uint8Array", command);
          if (entry.form.length > limit) {
            throw new StaleSchemaError(`a chunk form of ${table} takes at most ${limit} bytes, got ${entry.form.length}`, { phase: "request", command });
          }
          parseSectionedForm(entry.form, limit, true);
          parameters.push(entry.form);
        }
        const guard = writeClause({ ifVersion: entry.ifVersion, ifAbsent: entry.ifAbsent }, command, true);
        return `(${entry.chunk.map((axis) => axis3D(axis, "chunk coordinate")).join(" ")} $${parameters.length}${guard})`;
      }).join(", ");
      const statement = statementWithWriteOptions(`SET CHUNKS IN ${table} ${list}`, { tag: options.tag }, parameters, command);
      return { reply: await this.run(statement, parameters, command), layout };
    });
    return this.decodeWrite(layout, () => parseAreaWrite(layout, undefined, reply, command));
  }

  // One typed write. With an ID, its exact statement and frames can be sent
  // again after an unknown outcome: the server applies them once.
  private async runWrite(statement: string, options: ChunkWriteOptions, parameters: ChunkParameter[], command: string): Promise<ChunkReply> {
    statement = statementWithWriteOptions(statement, options, parameters, command);
    if (options.id === undefined) return this.run(statement, parameters, command);
    const retries = idRetriesOf(options, command);
    parameters.push(requestIdBytes(options.id, command));
    statement += ` ID $${parameters.length}`;
    await this.requireFeature("request_ids", command);
    const frames = retries === 0 ? parameters : parameters.map((frame) => frame === null ? null : Buffer.from(frame));
    const deadline = performance.now() + requestIdWindowMs(this.info);
    let uncertain = false;
    for (let repeats = 0; ; repeats++) {
      let error: unknown;
      try {
        return await this.run(statement, frames, command);
      } catch (caught) {
        error = caught;
      }
      uncertain ||= isUnknownOutcome(error);
      if (!uncertain || !(error instanceof ChunkError) || refusesNewId(error)) throw error;
      const pause = repeatPause(repeats, error);
      // The first attempt may have applied, whatever refused the last one.
      if (repeats >= retries || !repeatable(error) || performance.now() + pause >= deadline) throw outcomeUnknown(error, command);
      await timers.setTimeout(pause);
      if (this.disposed) throw outcomeUnknown(error, command);
      // Leave the failed connection: the repeat opens the next one.
      const turn = this.sendTurns.getStore();
      if (turn !== undefined) turn.connection = this.connection;
    }
  }

  private async deleteBlockOp(point: GridPoint, options: ChunkWriteOptions, returning?: ReturningRequest): Promise<ChunkReply> {
    const table = this.writeTableOf(options);
    const command = "DELETE BLOCK";
    const statement = `DELETE BLOCK ${pointClause(point)} FROM ${table}`;
    const condition = writeClause(options, command);
    if (options.args === undefined && returning === undefined) {
      const parameters: ChunkParameter[] = [];
      const guard = bindVersion(condition, options, parameters);
      return await this.runWrite(statement + guard, options, parameters, command);
    }
    return await this.withLayout(table, async (layout) => {
      const parameters = encodeArgs(layout, options.args, command);
      const guard = bindVersion(condition, options, parameters);
      if (returning) returning.layout = layout;
      return await this.runWrite(statement + guard + (returning?.suffix ?? ""), options, parameters, command);
    });
  }

  private async getChunkOp(point: GridPoint, options: ChunkReadOptions): Promise<ChunkState | null> {
    const table = this.tableOf(options);
    const at = pointClause(point);
    return await this.withLayout(table, async (layout) => {
      const indexes = columnIndexes(layout, options.columns);
      const names = indexes.map((index) => layout.schema.columns[index].name);
      const reply = await this.run(`GET CHUNK ${at} FROM ${table}${columnsClause(names)}`, [], "GET CHUNK");
      return reply.type === "null" ? null : decodeChunkForm(layout, bulkOf(reply, "GET CHUNK"), indexes);
    });
  }

  private async getChunkRawOp(point: GridPoint, options: ChunkReadOptions): Promise<Buffer | null> {
    const table = this.tableOf(options);
    const names = (options.columns ?? []).map((name) => checkName(name, "a column name"));
    const statement = `GET CHUNK ${pointClause(point)} FROM ${table}${columnsClause(names)}`;
    const reply = await this.run(statement, [], "GET CHUNK");
    return reply.type === "null" ? null : bulkOf(reply, "GET CHUNK");
  }

  private async setChunkOp(point: GridPoint, state: ChunkStateInput, options: ChunkWriteOptions): Promise<ChunkReply> {
    const table = this.writeTableOf(options);
    const statement =
      `SET CHUNK ${pointClause(point)} IN ${table} $1` + writeClause(options, "SET CHUNK", true);
    return await this.withLayout(table, async (layout) => {
      const writeLayout = fullForms(layout);
      const form = encodeChunkForm(writeLayout, state);
      const parameters: ChunkParameter[] = [form];
      return await this.runWrite(statement, options, parameters, "SET CHUNK");
    });
  }

  private async setChunkRawOp(point: GridPoint, form: Uint8Array, options: ChunkWriteOptions): Promise<ChunkReply> {
    const table = this.writeTableOf(options);
    const statement =
      `SET CHUNK ${pointClause(point)} IN ${table} $1` + writeClause(options, "SET CHUNK", true);
    if (!(form instanceof Uint8Array)) {
      throw requestError("setChunkRaw takes the chunk form as a Uint8Array", "SET CHUNK");
    }
    // A longer frame than the table takes closes the connection.
    return await this.withLayout(table, async (layout) => {
      const limit = chunkFormLimit(layout);
      if (form.length > limit) {
        throw new StaleSchemaError(`a chunk form of ${table} takes at most ${limit} bytes, got ${form.length}`, {
          phase: "request",
          command: "SET CHUNK",
        });
      }
      parseSectionedForm(form, limit, true);
      const parameters: ChunkParameter[] = [form];
      return await this.runWrite(statement, options, parameters, "SET CHUNK");
    });
  }

  private async setChunkColumnsOp(point: GridPoint, columns: readonly string[], state: ChunkStateInput, options: ChunkWriteOptions): Promise<ChunkReply> {
    const table = this.writeTableOf(options), at = pointClause(point), condition = writeClause(options, "SET CHUNK", true);
    if (columns.length === 0) throw requestError("a block-column mutation needs columns", "SET CHUNK");
    return this.withLayout(table, async (layout) => {
      const indexes = columnIndexes(layout, columns);
      const names = indexes.map((index) => layout.schema.columns[index].name);
      const writeLayout = fullForms(layout);
      const form = encodeSectionedChunk(writeLayout, state, indexes, {}, "preserve");
      const parameters: ChunkParameter[] = [form];
      return this.runWrite(`SET CHUNK ${at} IN ${table}${columnsClause(names)} $1${condition}`, options, parameters, "SET CHUNK");
    });
  }

  private async setChunkBlocksOp(chunk: ChunkBlockPoint, edits: readonly ChunkBlockEdit[], options: ChunkBatchWriteOptions): Promise<ChunkReply> {
    const command = "SET CHUNK";
    const table = this.writeTableOf(options), condition = writeClause(options, command, true);
    if (edits.length < 1 || edits.length > 1024) throw requestError("SET CHUNK BLOCKS takes 1 through 1024 edits", command);
    return this.withLayout(table, async (layout) => {
      const dims = layout.schema.dims ?? 2;
      const point = (axes: ChunkBlockPoint) => {
        if (axes.length !== dims) throw requestError("SET CHUNK BLOCKS coordinates have the wrong table dimensionality", command);
        return axes.map((axis) => axis3D(axis, "coordinate")).join(" ");
      };
      const at = point(chunk);
      const parameters: ChunkParameter[] = [];
      const list = edits.map((edit) => {
        const block = point(edit.point);
        if (edit.kind === "delete") return `(DELETE ${block})`;
        const names = Object.keys(edit.values);
        if (names.length === 0) throw requestError("a SET edit needs at least one column", command);
        const indexes = columnIndexes(layout, names);
        const assignments = names.map((name, i) => {
          parameters.push(encodeParameter(layout.schema.columns[indexes[i]], edit.values[name]));
          return `${name} = $${parameters.length}`;
        }).join(", ");
        return `(SET ${block} ${assignments})`;
      }).join(", ");
      return this.runWrite(`SET CHUNK ${at} IN ${table} BLOCKS ${list}${condition}`, options, parameters, command);
    });
  }

  private async setChunkMetadataOp(point: GridPoint, values: Readonly<ChunkRow>, options: ChunkWriteOptions): Promise<ChunkReply> {
    const table = this.writeTableOf(options), at = pointClause(point), condition = writeClause(options, "SET CHUNK", true);
    const names = Object.keys(values);
    if (names.length === 0) throw requestError("META needs at least one chunk column", "SET CHUNK");
    names.forEach((name) => checkName(name, "a chunk column name"));
    return this.withLayout(table, async (layout) => {
      const parameters = names.map((name) => {
        const column = layout.schema.chunkColumns?.find((column) => column.name === name);
        if (column === undefined) throw new StaleSchemaError(`table ${table} has no chunk column ${name}; DESCRIBE ${table} lists its columns`, { phase: "request", command: "SET CHUNK" });
        return encodeParameter(column, values[name]);
      });
      const assignments = names.map((name, i) => `${name} = $${i + 1}`).join(", ");
      return this.runWrite(`SET CHUNK ${at} IN ${table} META ${assignments}${condition}`, options, parameters, "SET CHUNK");
    });
  }

  private areaPageCall<T>(area: ChunkArea2D | ChunkArea3D, options: ChunkAreaPageOptions | ChunkAreaPageOptions3D, dims: 2 | 3, raw: boolean, schedule: (operation: () => Promise<T>) => Promise<T>): Promise<T> {
    try {
      const request = captureAreaPage(area, options, dims);
      return schedule(() => this.areaPageOp(request, raw) as Promise<T>);
    } catch (error) { return Promise.reject(error); }
  }

  private async runArea(statement: string, shape: ReplyLimits["shape"], limit?: number, parameters: readonly ChunkParameter[] = [], command = "GET AREA"): Promise<AreaResponse> {
    let socket: TransportSocket | undefined;
    let expiresAt = 0;
    const reply = await this.send(statement, parameters, command, true, shape, limit, (connection, deadline) => { socket = connection; expiresAt = deadline; });
    if (reply.type === "error") throw this.serverError(reply, command);
    if (socket === undefined) throw new ChunkProtocolError(`${command} response has no connection`, { phase: "protocol", command });
    return { reply, socket, expiresAt, command };
  }

  private decodeAreaResponse<T>(response: AreaResponse, decode: (reply: ChunkReply, checkpoint: () => void) => T): T {
    const checkpoint = (): void => {
      if (performance.now() >= response.expiresAt) throw new ChunkTimeoutError(`${response.command} command timeout after ${this.options.commandTimeoutMs}ms`, { phase: "timeout", command: response.command });
    };
    try { checkpoint(); const value = decode(response.reply, checkpoint); checkpoint(); return value; }
    catch (error) {
      try { checkpoint(); } catch (expired) { error = expired; }
      if (error instanceof ChunkTimeoutError || error instanceof ChunkProtocolError && error.phase === "protocol" && !(error instanceof StaleSchemaError) && !(error instanceof ChunkDecodeLimitError)) {
        const tx = this.sendTurns.getStore()?.tx;
        if (tx?.socket === response.socket) { tx.failure ??= error; tx.began = false; }
        if (this.socket === response.socket) this.clearConnectionState(error);
        response.socket.destroy();
      }
      throw error;
    }
  }

  private async areaPageOp(request: AreaPageRequest, raw: boolean): Promise<ChunkAreaPage | ChunkAreaRawPage | ChunkAreaPage3D | ChunkAreaRawPage3D> {
    await this.ensureConnected("GET AREA");
    if (!this.info?.features?.includes("area_paging")) throw requestError("the server does not support area_paging", "GET AREA");
    const scaled = areaScale(request.options);
    const filter = whereClause(request.options.where, "GET AREA");
    if (scaled !== undefined && this.info?.features?.includes("area_scale") !== true) throw requestError("the server does not support area_scale", "GET AREA");
    if (request.within) await this.requireFeature("area_within", "GET AREA");
    const areaLimits = this.areaReplyLimits();
    if (request.limit !== undefined && request.limit > areaLimits.maxAreaChunks) throw requestError("GET AREA limit exceeds maxAreaChunks", "GET AREA");
    const table = this.tableOf(request.options);
    return this.withLayout(table, async (layout) => {
      if (layout.schema.dims !== request.dims) throw requestError("GET AREA selector has the wrong table dimensionality", "GET AREA");
      const indexes = columnIndexes(layout, request.options.columns), names = indexes.map((index) => layout.schema.columns[index].name);
      const limit = request.limit ?? areaLimits.maxAreaChunks;
      const statement = `GET AREA ${request.clause} FROM ${table}${columnsClause(names)} LIMIT ${limit}${request.after === undefined ? "" : ` AFTER ${request.after.join(" ")}`} WITH SCHEMA${scaleClause(scaled)}${filter}`;
      const response = await this.runArea(statement, "schemaPage", limit, encodeArgs(layout, request.options.where?.args, "GET AREA"));
      return this.readAreaPage(response, request, areaLimits.maxAreaChunks, layout, indexes, raw, scaled);
    });
  }

  private readAreaPage(response: AreaResponse, request: AreaPageRequest, maxChunks: number, layout: TableLayout,
    indexes: number[], raw: boolean, scaled?: ReturnType<typeof checkScale>): ChunkAreaPage | ChunkAreaRawPage | ChunkAreaPage3D | ChunkAreaRawPage3D {
    return this.decodeAreaResponse(response, (value, checkpoint) => {
      const { command } = response;
      const reply = itemsOf(value, command);
      if (reply.length < 2) throw new ChunkProtocolError(`${command} metadata is missing fields`, { phase: "protocol", command });
      const schemaVersion = uint64Of(reply[0], "schema version", command);
      this.checkReadSchema(layout, schemaVersion);
      const page = decodeAreaPage(reply[1], request, maxChunks, checkpoint, command);
      if (!raw) checkDecodedChunkCells(layout, indexes, page.rows.length, command, scaled);
      const chunks = page.rows.map((row) => {
        checkpoint();
        const fields = itemsOf(row, command), form = bulkOf(fields[request.dims], command);
        return { cx: int64Of(fields[0], "cx", command), cy: int64Of(fields[1], "cy", command),
          ...(request.dims === 3 ? { cz: int64Of(fields[2], "cz", command) } : {}), chunk: raw ? form : decodeSectionedChunk(layout, form, indexes, scaled) };
      });
      const after = page.after === null ? null : { cx: page.after[0], cy: page.after[1], ...(request.dims === 3 ? { cz: page.after[2] } : {}) };
      return { chunks, more: page.more, after, schemaVersion } as ChunkAreaPage | ChunkAreaRawPage | ChunkAreaPage3D | ChunkAreaRawPage3D;
    });
  }

  private getArea3DOp(area: ChunkArea3D, options: ChunkAreaReadOptions, raw: false, withSchema: false): Promise<{ entries: ChunkAreaEntry3D[] }>;
  private getArea3DOp(area: ChunkArea3D, options: ChunkAreaReadOptions, raw: true, withSchema: false): Promise<{ entries: ChunkAreaRawEntry3D[] }>;
  private getArea3DOp(area: ChunkArea3D, options: ChunkAreaReadOptions, raw: false, withSchema: true): Promise<ChunkAreaMetadata<ChunkAreaEntry3D>>;
  private getArea3DOp(area: ChunkArea3D, options: ChunkAreaReadOptions, raw: true, withSchema: true): Promise<ChunkAreaMetadata<ChunkAreaRawEntry3D>>;
  private async getArea3DOp(area: ChunkArea3D, options: ChunkAreaReadOptions, raw: boolean, withSchema: boolean): Promise<{ entries: Array<ChunkAreaEntry3D | ChunkAreaRawEntry3D>; schemaVersion?: bigint }> {
    const table = this.tableOf(options), clause = areaClause3D(area);
    const scaled = areaScale(options), filter = whereClause(options.where, "GET AREA");
    await this.requireWithin(area, "GET AREA");
    return this.withLayout(table, async (layout) => {
      if (layout.schema.dims !== 3) throw requestError(`table ${table} is not three-dimensional`, "GET AREA");
      const indexes = columnIndexes(layout, options.columns), names = indexes.map((index) => layout.schema.columns[index].name);
      const response = await this.runArea(`GET AREA ${clause} FROM ${table}${columnsClause(names)}${withSchema ? " WITH SCHEMA" : ""}${scaleClause(scaled)}${filter}`,
        withSchema ? "schemaRows" : "rows", undefined, encodeArgs(layout, options.where?.args, "GET AREA"));
      return this.decodeAreaResponse(response, (value, checkpoint) => {
        let reply = value;
        let schemaVersion: bigint | undefined;
        if (withSchema) {
          const fields = itemsOf(reply, "GET AREA");
          if (fields.length < 2) throw new ChunkProtocolError("GET AREA metadata is missing fields", { phase: "protocol", command: "GET AREA" });
          schemaVersion = uint64Of(fields[0], "schema version", "GET AREA");
          this.checkReadSchema(layout, schemaVersion);
          reply = fields[1];
        }
        const rows = itemsOf(reply, "GET AREA");
        if (!raw) checkDecodedChunkCells(layout, indexes, rows.length, "GET AREA", scaled);
        const entries = rows.map((item) => {
          checkpoint();
          const fields = itemsOf(item, "GET AREA");
          if (fields.length < 4) throw new ChunkProtocolError("GET AREA entry needs three coordinates and a form", { phase: "protocol", command: "GET AREA" });
          const point = { cx: int64Of(fields[0], "cx", "GET AREA"), cy: int64Of(fields[1], "cy", "GET AREA"), cz: int64Of(fields[2], "cz", "GET AREA") };
          const form = bulkOf(fields[3], "GET AREA");
          return raw ? { ...point, chunk: form } : { ...point, chunk: decodeSectionedChunk(layout, form, indexes, scaled) };
        });
        return { entries, ...(schemaVersion === undefined ? {} : { schemaVersion }) };
      });
    });
  }

  private async aggregateOp(
    selector: ChunkAggregateSelector,
    functions: readonly ChunkAggregateFunction[],
    options: ChunkAggregateOptions,
    byChunk: boolean,
  ): Promise<ChunkAggregateResult | ChunkAggregateRow[]> {
    const table = this.tableOf(options);
    const calls = aggregateFunctions(functions);
    const count = functions.length;
    const dims = "blocks" in selector ? selector.blocks[0].length : "chunk" in selector ? selector.chunk.length :
      ("radius" in selector ? "cz" in selector : "cz0" in selector) ? 3 : 2;
    const statement = `AGGREGATE ${aggregateSelector(selector)} FROM ${table} ${calls}${whereClause(options.where, "AGGREGATE")}${byChunk ? " BY CHUNK" : ""}`;
    const args = options.where?.args;
    await this.requireWithin(selector, "AGGREGATE");
    const reply = args === undefined || args.length === 0
      ? await this.run(statement, [], "AGGREGATE")
      : await this.withLayout(table, async (layout) => await this.run(statement, encodeArgs(layout, args, "AGGREGATE"), "AGGREGATE"));
    return byChunk ? parseAggregateRows(reply, count, dims) : parseAggregate(reply, calls.toLowerCase().split(", "));
  }

  private async getAreaOp(area: ChunkArea, options: ChunkAreaReadOptions): Promise<ChunkAreaEntry[]> {
    const table = this.tableOf(options);
    const clause = areaClause(area), scaled = areaScale(options), filter = whereClause(options.where, "GET AREA");
    await this.requireWithin(area, "GET AREA");
    return await this.withLayout(table, async (layout) => {
      const indexes = columnIndexes(layout, options.columns);
      const names = indexes.map((index) => layout.schema.columns[index].name);
      const response = await this.runArea(`GET AREA ${clause} FROM ${table}${columnsClause(names)}${scaleClause(scaled)}${filter}`,
        "rows", undefined, encodeArgs(layout, options.where?.args, "GET AREA"));
      return this.decodeAreaResponse(response, (reply, checkpoint) => {
        const entries = this.areaEntries(reply, layout.schema.dims, checkpoint);
        checkDecodedChunkCells(layout, indexes, entries.length, "GET AREA", scaled);
        return entries.map(({ cx, cy, cz, chunk }) => {
          checkpoint();
          return { cx, cy, ...(cz === undefined ? {} : { cz }), chunk: decodeSectionedChunk(layout, chunk, indexes, scaled) };
        });
      });
    });
  }

  private getAreaWithSchemaOp(area: ChunkArea, options: ChunkAreaReadOptions, raw: false): Promise<ChunkAreaMetadata<ChunkAreaEntry>>;
  private getAreaWithSchemaOp(area: ChunkArea, options: ChunkAreaReadOptions, raw: true): Promise<ChunkAreaMetadata<ChunkAreaRawEntry>>;
  private async getAreaWithSchemaOp(area: ChunkArea, options: ChunkAreaReadOptions, raw: boolean): Promise<ChunkAreaMetadata<ChunkAreaEntry | ChunkAreaRawEntry>> {
    const table = this.tableOf(options), clause = areaClause(area), scaled = areaScale(options), filter = whereClause(options.where, "GET AREA");
    await this.requireWithin(area, "GET AREA");
    return this.withLayout(table, async (layout) => {
      const indexes = columnIndexes(layout, options.columns);
      const names = indexes.map((index) => layout.schema.columns[index].name);
      const response = await this.runArea(`GET AREA ${clause} FROM ${table}${columnsClause(names)} WITH SCHEMA${scaleClause(scaled)}${filter}`,
        "schemaRows", undefined, encodeArgs(layout, options.where?.args, "GET AREA"));
      return this.decodeAreaResponse(response, (reply, checkpoint) => {
        const items = itemsOf(reply, "GET AREA");
        if (items.length < 2) throw new ChunkProtocolError("GET AREA metadata is missing fields", { phase: "protocol", command: "GET AREA" });
        const schemaVersion = uint64Of(items[0], "schema version", "GET AREA");
        this.checkReadSchema(layout, schemaVersion);
        const entries = this.areaEntries(items[1], layout.schema.dims, checkpoint);
        if (!raw) checkDecodedChunkCells(layout, indexes, entries.length, "GET AREA", scaled);
        return { schemaVersion, entries: raw ? entries : entries.map(({ cx, cy, cz, chunk }) => { checkpoint(); return { cx, cy, ...(cz === undefined ? {} : { cz }), chunk: decodeSectionedChunk(layout, chunk, indexes, scaled) }; }) };
      });
    });
  }

  private async getAreaRawOp(area: ChunkArea, options: ChunkAreaReadOptions): Promise<ChunkAreaRawEntry[]> {
    const table = this.tableOf(options), clause = areaClause(area), scaled = areaScale(options), filter = whereClause(options.where, "GET AREA");
    await this.requireWithin(area, "GET AREA");
    return this.withLayout(table, async (layout) => {
      const names = (options.columns ?? []).map((name) => checkName(name, "a column name"));
      const response = await this.runArea(`GET AREA ${clause} FROM ${table}${columnsClause(names)}${scaleClause(scaled)}${filter}`,
        "rows", undefined, encodeArgs(layout, options.where?.args, "GET AREA"));
      return this.decodeAreaResponse(response, (reply, checkpoint) => this.areaEntries(reply, layout.schema.dims, checkpoint));
    });
  }

  // BEGIN, the callback of one attempt, then COMMIT; ROLLBACK when it
  // throws or a statement met CONFLICT.
  private async runAttempt(tx: TransactionAttempt, fn: (tx: ChunkTransaction) => unknown, statement: string, parameters: readonly ChunkParameter[]): Promise<ChunkCommitResult | null> {
    const begin = await this.transactionStatement(tx, statement, "BEGIN", parameters);
    tx.began = true;
    const handle = this.transactionHandle(tx);
    try {
      expectOk(begin, "BEGIN");
      tx.stage = "callback";
      await this.callbackScope.run(tx, () => fn(handle));
    } catch (error) {
      await this.closeAttempt(tx);
      await this.rollback(tx);
      throw error;
    }
    await this.closeAttempt(tx);
    if (tx.failure !== null) {
      // The callback caught the failure; a transaction ended by CONFLICT
      // still answers it to every statement until ROLLBACK.
      await this.rollback(tx);
      throw tx.failure;
    }
    tx.stage = "commit";
    try {
      const reply = await this.transactionStatement(tx, "COMMIT");
      // Any reply but an error ended the transaction, whether it can be read or not.
      tx.began = false;
      return parseCommit(reply);
    } catch (error) {
      // COMMIT may be refused before execution, leaving the transaction open.
      // Do not release the connection to the pipeline until it is out of that state.
      if (!(error instanceof ChunkConflictError || error instanceof ChunkOutcomeUnknownError)) await this.rollback(tx);
      throw commitError(error);
    }
  }

  // Refuses further calls on the attempt's handle and waits for the
  // statements already called, which a statement left unawaited may still
  // be running.
  private async closeAttempt(tx: TransactionAttempt): Promise<void> {
    tx.open = false;
    await tx.chain;
  }

  private async rollback(tx: TransactionAttempt): Promise<void> {
    if (!tx.began) {
      return;
    }
    tx.began = false;
    try {
      expectOk(await this.transactionStatement(tx, "ROLLBACK"), "ROLLBACK");
    } catch (error) {
      // The server rolls back the transaction of a connection that closes:
      // closing it leaves no transaction open whatever ROLLBACK met, and the
      // next call or attempt reconnects. The caller gets the attempt's error.
      const socket = tx.socket;
      if (socket !== null && this.socket === socket) {
        this.clearConnectionState(
          new ChunkConnectionError("connection closed after a failed ROLLBACK", { phase: "response", command: "ROLLBACK", cause: error }),
        );
        socket.destroy();
      }
    }
  }

  // BEGIN, COMMIT or ROLLBACK, sent while none of the attempt's statements
  // is in flight.
  private transactionStatement(tx: TransactionAttempt, statement: string, command = statement, parameters: readonly ChunkParameter[] = []): Promise<ChunkReply> {
    const turn: SendTurn = { previous: Promise.resolve(), tx, after: tx.after };
    return this.sendTurns.run(turn, () => this.run(statement, parameters, command));
  }

  private transactionHandle(tx: TransactionAttempt): ChunkTransaction {
    const call = <T>(operation: () => Promise<T>) => this.enqueueTransaction(tx, operation);
    const write = async (options: ChunkWriteOptions, command: string, operation: () => Promise<ChunkReply>): Promise<void> => {
      noIfVersion(options, command);
      const reply = await call(operation);
      if (reply.type !== "null") {
        throw new ChunkProtocolError(`expected _ from ${command} inside a transaction, got ${reply.type}`, {
          phase: "protocol",
          command,
        });
      }
    };
    const returning = async (point: GridPoint, values: Readonly<Record<string, ChunkValue | ChunkExpr>> | null, options: ChunkReturningOptions) => {
      noIfVersion(options, values === null ? "DELETE BLOCK" : "SET BLOCK");
      return call(() => this.returningOp(point, values, options));
    };
    return {
      explain: this.explainReads(call),
      setArea: (selector, values, options = {}) => call(() => this.areaWriteOp(selector, values, options)),
      deleteArea: (selector, options = {}) => call(() => this.areaWriteOp(selector, null, options)),
      copyArea: (selector, at, options = {}) => call(() => this.areaCopyOp("COPY", selector, at, options)),
      moveArea: (selector, at, options = {}) => call(() => this.areaCopyOp("MOVE", selector, at, options)),
      setChunks: async (chunks, options = {}) => {
        for (const { ifVersion, ifAbsent } of chunks) noIfVersion({ ifVersion, ifAbsent }, "SET CHUNKS");
        return call(() => this.setChunksOp(chunks, options));
      },
      setChunkBlocks: (chunk, edits, options = {}) => write(options, "SET CHUNK", () => this.setChunkBlocksOp(chunk, edits, options)),
      getBlocksByValue: (where, options = {}) => call(() => this.blockLookupOp(where, options)),
      getBlockAt: (point, options = {}) => call(() => this.blockAtOp(point, options)),
      getBlocksAt: (points, options = {}) => call(() => this.blockPointsOp(points, options)),
      getBlocksInRange: (range, where, options = {}) => call(() => this.blockRangeOp(range, where, options)),
      getBlocksInRangeUnpaged: (range, where, options = {}) => call(() => this.blockRangeOp(range, where, options, false)),
      getBlock: (x, y, options = {}) => call(() => this.getBlockOp([x, y], options)),
      getBlockWithMetadata: (x, y, options = {}) => call(() => this.getBlockWithMetadataOp([x, y], options)),
      setBlock: (x, y, values, options = {}) => write(options, "SET BLOCK", () => this.setBlockOp([x, y], values, options)),
      deleteBlock: (x, y, options = {}) => write(options, "DELETE BLOCK", () => this.deleteBlockOp([x, y], options)),
      getChunk: (cx, cy, options = {}) => call(() => this.getChunkOp([cx, cy], options)),
      getChunkRaw: (cx, cy, options = {}) => call(() => this.getChunkRawOp([cx, cy], options)),
      setChunk: (cx, cy, state, options = {}) => write(options, "SET CHUNK", () => this.setChunkOp([cx, cy], state, options)),
      setChunkRaw: (cx, cy, form, options = {}) => write(options, "SET CHUNK", () => this.setChunkRawOp([cx, cy], form, options)),
      getAreaPage: (area, options = {}) => this.areaPageCall(area, options, 2, false, call),
      getAreaRawPage: (area, options = {}) => this.areaPageCall(area, options, 2, true, call),
      getAreaPage3D: (area, options = {}) => this.areaPageCall(area, options, 3, false, call),
      getAreaRawPage3D: (area, options = {}) => this.areaPageCall(area, options, 3, true, call),
      getArea: (area, options = {}) => call(() => this.getAreaOp(area, options)),
      aggregate: (selector, functions, options = {}) => call(() => this.aggregateOp(selector, functions, options, false) as Promise<ChunkAggregateResult>),
      aggregateByChunk: (selector, functions, options = {}) => call(() => this.aggregateOp(selector, functions, options, true) as Promise<ChunkAggregateRow[]>),
      getAreaRaw: (area, options = {}) => call(() => this.getAreaRawOp(area, options)),
      getAreaWithSchema: (area, options = {}) => call(() => this.getAreaWithSchemaOp(area, options, false)),
      getAreaRawWithSchema: (area, options = {}) => call(() => this.getAreaWithSchemaOp(area, options, true)),
      describe: (table) => call(async () => parseDescribe(await this.run(`DESCRIBE ${this.tableOf({ table })}`, [], "DESCRIBE")).schema),
      scanChunksWithOptions: (options = {}) => call(() => this.scanChunks2DOp(options)),
      scanChunks2D: (options = {}) => call(() => this.scanChunks2DExactOp(options)),
      scanChunks3D: (options = {}) => call(() => this.scanChunks3DOp(options)),
      setBlockReturning: (x, y, values, options = {}) => returning([x, y], values, options),
      deleteBlockReturning: (x, y, options = {}) => returning([x, y], null, options),
      setBlock3DReturning: (x, y, z, values, options = {}) => returning([x, y, z], values, options),
      deleteBlock3DReturning: (x, y, z, options = {}) => returning([x, y, z], null, options),
      getBlock3D: (x, y, z, options = {}) => call(() => this.getBlockOp([x, y, z], options)),
      getBlock3DWithMetadata: (x, y, z, options = {}) => call(() => this.getBlockWithMetadataOp([x, y, z], options)),
      setBlock3D: (x, y, z, values, options = {}) => write(options, "SET BLOCK", () => this.setBlockOp([x, y, z], values, options)),
      deleteBlock3D: (x, y, z, options = {}) => write(options, "DELETE BLOCK", () => this.deleteBlockOp([x, y, z], options)),
      getChunk3D: (x, y, z, options = {}) => call(() => this.getChunkOp([x, y, z], options)),
      getChunkRaw3D: (x, y, z, options = {}) => call(() => this.getChunkRawOp([x, y, z], options)),
      setChunk3D: (x, y, z, state, options = {}) => write(options, "SET CHUNK", () => this.setChunkOp([x, y, z], state, options)),
      setChunkRaw3D: (x, y, z, form, options = {}) => write(options, "SET CHUNK", () => this.setChunkRawOp([x, y, z], form, options)),
      getArea3D: (area, options = {}) => call(async () => (await this.getArea3DOp(area, options, false, false)).entries),
      getAreaRaw3D: (area, options = {}) => call(async () => (await this.getArea3DOp(area, options, true, false)).entries),
      getArea3DWithSchema: (area, options = {}) => call(() => this.getArea3DOp(area, options, false, true)),
      getAreaRaw3DWithSchema: (area, options = {}) => call(() => this.getArea3DOp(area, options, true, true)),
      setChunkColumns: (x, y, columns, state, options = {}) => write(options, "SET CHUNK", () => this.setChunkColumnsOp([x, y], columns, state, options)),
      setChunkColumns3D: (x, y, z, columns, state, options = {}) => write(options, "SET CHUNK", () => this.setChunkColumnsOp([x, y, z], columns, state, options)),
      setChunkMetadata: (x, y, values, options = {}) => write(options, "SET CHUNK", () => this.setChunkMetadataOp([x, y], values, options)),
      setChunkMetadata3D: (x, y, z, values, options = {}) => write(options, "SET CHUNK", () => this.setChunkMetadataOp([x, y, z], values, options)),
    };
  }

  // Runs one statement of a transaction after those called before it have
  // settled. The server keeps a transaction ended by CONFLICT on the
  // connection, answering CONFLICT to every statement until ROLLBACK, so a
  // statement sent behind the conflict would not run outside it either; one
  // at a time, the client knows of the conflict before the next statement
  // and does not send it.
  private enqueueTransaction<T>(tx: TransactionAttempt, operation: () => Promise<T>): Promise<T> {
    if (!tx.open) {
      return Promise.reject(requestError("the transaction has ended: its tx works only inside its callback"));
    }
    const result = tx.chain.then(() => {
      if (tx.failure !== null) {
        throw tx.failure;
      }
      const turn: SendTurn = { previous: Promise.resolve(), tx };
      return this.sendTurns.run(turn, async () => {
        try {
          return await operation();
        } catch (error) {
          if (error instanceof ChunkConflictError) {
            // The server ended the transaction; ROLLBACK closes it.
            tx.failure ??= error;
          } else if (isTransportError(error)) {
            // The connection closed, which rolled the transaction back.
            tx.failure ??= error;
            tx.began = false;
          }
          throw error;
        }
      });
    });
    tx.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  // Waits until no operation is in flight, then holds the connection for
  // the attempt (see TransactionAttempt).
  private hold(tx: TransactionAttempt): Promise<void> {
    if (this.disposed) return Promise.reject(new ChunkConnectionError("client is closed", { phase: "connect" }));
    return new Promise<void>((resolve, reject) => {
      const run = () => {
        this.holder = tx;
        resolve();
      };
      if (this.opWaiters.length === 0 && this.holder === null && this.activeOps === 0) {
        run();
      } else {
        this.opWaiters.push({ run, reject, exclusive: true });
      }
    });
  }

  private inCallback(): boolean {
    const scope = this.callbackScope.getStore();
    return scope !== undefined && scope.owner === this && scope.open;
  }

  // The one table primary discovery routes by. A managed group elects its
  // leader for the whole directory and keeps table epochs and versions.
  private get singleTable(): string | undefined {
    return this.options.addresses !== undefined && !this.options.managedGroup ? this.options.table : undefined;
  }

  private checkIdRetries(options: { id?: string | Uint8Array; idRetries?: number }, command: string): number {
    const retries = idRetriesOf(options, command);
    // A promoted follower does not know the IDs of the former primary.
    if (retries > 0 && this.options.addresses !== undefined && !this.options.managedGroup) {
      throw requestError("idRetries requires a single address or a managed group", command);
    }
    return retries;
  }

  private writeTableOf(options: ChunkWriteOptions): string {
    this.checkIdRetries(options, "ID");
    if (this.singleTable !== undefined && (options.ifVersion !== undefined || options.ifVersionParameter !== undefined)) {
      throw requestError("IF VERSION requires a direct, single-address connection");
    }
    return this.tableOf(options);
  }

  private tableOf(options: ChunkTableOption | undefined): string {
    const table = options?.table ?? this.options.table;
    if (table === "") throw requestError("name a table through the URI path, table option or method");
    if (this.singleTable !== undefined && table !== this.singleTable) {
      throw requestError("multi-address operations must use the configured table " + this.singleTable);
    }
    return checkName(table, "a table name");
  }

  private async tableStatement(table: string, statement: string, command: string): Promise<void> {
    try {
      expectOk(await this.run(statement, [], command), command);
    } finally {
      this.forget(table);
    }
  }

  private forget(table: string): void {
    this.schemas.delete(table);
    this.schemaFetches.delete(table);
  }

  private areaEntries(reply: ChunkReply, dims = 2, checkpoint: () => void = () => {}): ChunkAreaRawEntry[] {
    const command = "GET AREA";
    if (dims !== 2 && dims !== 3) throw new ChunkProtocolError("unsupported GET AREA dimensions", { phase: "protocol", command });
    return itemsOf(reply, command).map((item) => {
      checkpoint();
      if (item.type !== "array" || item.items.length < dims + 1) {
        throw new ChunkProtocolError("malformed GET AREA entry", { phase: "protocol", command });
      }
      const z = dims === 3 ? item.items[2] : undefined;
      if (z !== undefined && (z.type !== "integer" || !isInt64(z.value))) throw new ChunkProtocolError("invalid GET AREA z coordinate", { phase: "protocol", command });
      return { ...coordOf(item, command), ...(z?.type === "integer" ? { cz: z.value } : {}), chunk: bulkOf(item.items[dims], command) };
    });
  }

  private async refreshLayout(table: string): Promise<TableLayout> {
    const turn = this.sendTurns.getStore();
    await turn?.previous;
    if (turn?.connection?.failure !== undefined) throw connectionFailureFor(turn.connection.failure, "DESCRIBE");
    const fetch = this.run(`DESCRIBE ${table}`, [], "DESCRIBE", false).then(parseDescribe);
    this.schemaFetches.set(table, fetch);
    // A table statement sent meanwhile drops the fetch: its reply is not cached.
    const current = () => this.schemaFetches.get(table) === fetch;
    try {
      const layout = await fetch;
      if (current()) {
        this.schemas.set(table, layout);
      }
      return layout;
    } catch (error) {
      if (current()) {
        this.schemas.delete(table);
      }
      throw error;
    } finally {
      if (current()) {
        this.schemaFetches.delete(table);
      }
    }
  }

  // The cached schema, the one being fetched, or a new DESCRIBE.
  private async layoutOf(table: string): Promise<TableLayout> {
    const cached = this.schemas.get(table);
    if (cached !== undefined) return cached;
    // A schema fetch owned by a later operation is still waiting for our
    // send turn. Publish and share only fetches that have reached their turn.
    await this.sendTurns.getStore()?.previous;
    return this.schemas.get(table) ?? (await (this.schemaFetches.get(table) ?? this.refreshLayout(table)));
  }

  // Runs `operation` with the table's cached schema (fetched if there is
  // none). When the reply shows the schema is out of date, it refreshes the
  // schema once and runs `operation` again.
  private async withLayout<T>(
    table: string,
    operation: (layout: TableLayout) => Promise<T>,
    staleReply?: (error: unknown, layout: TableLayout) => boolean,
  ): Promise<T> {
    const layout = await this.layoutOf(table);
    try {
      return await operation(layout);
    } catch (error) {
      if (!(error instanceof StaleSchemaError || error instanceof ChunkSchemaMismatchError || staleReply?.(error, layout))) {
        this.forgetAfter(table, error);
        throw error;
      }
    }
    const fresh = await this.refreshLayout(table);
    try {
      return await operation(fresh);
    } catch (error) {
      this.forgetAfter(table, error);
      // The fresh schema has no such column: a request error, not a stale cache.
      if (error instanceof StaleSchemaError && error.phase === "request") {
        throw requestError(error.message, error.command);
      }
      throw error;
    }
  }

  private forgetAfter(table: string, error: unknown): void {
    if (
      error instanceof ChunkServerError &&
      error.serverCode === "NO_TABLE"
    ) {
      this.forget(table);
    }
  }

  private enqueueRead<T>(operation: () => Promise<T>): Promise<T> {
    return this.enqueue(operation, false, true);
  }

  // Choose the connection before consulting the schema cache, including
  // when a write needs an implicit DESCRIBE. Only called at a drain point.
  private async selectGroup(route: ChunkReadPreference): Promise<void> {
    if (this.rawTransaction !== null || this.watchStarted) return;
    if (this.connectPromise) await this.connectPromise;
    if (!this.groupLease && !this.watchMember && this.connected &&
        (this.groupRoute !== route || this.groupGeneration !== this.options.managedGroup!.generation)) {
      this.discardCandidate(this.socket!);
      this.clearConnectionState(undefined, true);
      this.clearSchemaCache();
    }
    this.groupRoute = route;
    await this.connect();
  }

  private async groupOperation<T>(turn: SendTurn, operation: () => Promise<T>, route: ChunkReadPreference): Promise<T> {
    await this.groupReady;
    try {
      return await operation();
    } catch (error) {
      if (turn.repeats || !(error instanceof Error) || !retryableRefusals.has(error) || this.activeOps !== 1) throw error;
      // A read refused this way needs the leader. "follower" rules that out.
      if (error instanceof ChunkInvalidArgumentError && error.reason === "not_leader" && route !== "leader") {
        if (route === "follower") throw error;
        route = "leader";
      }
      // Only a single, explicitly refused operation can run again. Rebuild
      // its parameters against the newly authenticated member's schema.
      this.exclusiveOperation = true;
      turn.connection = this.connection;
      await this.selectGroup(route);
      return operation();
    }
  }

  // The caller's requirement is read here: the operation can start later, when
  // another one ends.
  private enqueue<T>(operation: () => Promise<T>, exclusive = false, read = false, after = askedRequirement()): Promise<T> {
    if (!read || !this.options.managedGroup || (after === undefined && !this.positions.carry)) {
      return this.schedule(operation, exclusive, read, after);
    }
    const route = this.readRoute(after);
    return this.schedule(operation, exclusive, read, after, route).catch((error: unknown) => {
      const next = this.nextRoute(error, after, route);
      if (next === undefined) throw error;
      return this.schedule(operation, exclusive, read, after, next);
    });
  }

  private readRoute(after?: ReadRequirement): ChunkReadPreference {
    const preference = this.options.managedGroup?.readPreference ?? "leader";
    const need = after ?? this.positions.requirement();
    if (need?.latest) return "leader";
    return preference !== "follower" && need !== undefined && this.positions.avoidsFollowers() ? "leader" : preference;
  }

  /** Where to run a read again that a member of the group refused before it ran. */
  private nextRoute(error: unknown, after: ReadRequirement | undefined, route: ChunkReadPreference): ChunkReadPreference | undefined {
    const need = after ?? this.positions.requirement();
    const group = this.options.managedGroup;
    const refusal = readRefusal(error);
    if (!group || need === undefined || refusal === undefined || this.groupLease || this.rawTransaction !== null) return undefined;
    if (refusal === "leader" || (refusal === "fenced" && need.latest)) {
      return group.maxReconnectAttempts === 0 ? undefined : need.latest ? "leader" : route;
    }
    if (route === "leader" || route === "follower") return undefined;
    if (error instanceof ChunkStatementTimeoutError) this.positions.fellBehind();
    return "leader";
  }

  private schedule<T>(operation: () => Promise<T>, exclusive: boolean, read: boolean, after?: ReadRequirement, chosen?: ChunkReadPreference): Promise<T> {
    if (this.inCallback()) {
      return Promise.reject(
        requestError("this client is running a transaction: inside its callback use tx, or another client"),
      );
    }
    if (this.disposed) return Promise.reject(new ChunkConnectionError("client is closed", { phase: "connect" }));
    const group = this.options.managedGroup;
    const route = group && (read && !this.watchMember && !this.groupLease ? chosen ?? group.readPreference : "leader");
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        if (route && this.activeOps === 0) {
          this.activeRoute = route;
          this.groupReady = this.selectGroup(route);
        }
        this.activeOps += 1;
        if (this.activeOps > 1) this.pipelined = true;
        this.exclusiveOperation = exclusive;
        let release!: () => void;
        const done = new Promise<void>((resolveTurn) => {
          release = resolveTurn;
        });
        const turn: SendTurn = { previous: this.lastSendTurn, connection: this.connection, release, after, repeats: chosen !== undefined };
        this.lastSendTurn = done;
        const finish = () => {
          // A local validation failure may finish before the preceding turn.
          if (turn.release !== undefined) void turn.previous.then(release);
          this.activeOps -= 1;
          if (this.activeOps === 0) this.exclusiveOperation = this.pipelined = false;
          this.releaseEnqueueSlot();
        };
        this.sendTurns.run(turn, route ? () => this.groupOperation(turn, operation, route) : operation).then(
          (value) => {
            finish();
            resolve(value);
          },
          (err: unknown) => {
            finish();
            reject(err);
          },
        );
      };
      if (this.opWaiters.length === 0 && this.holder === null && !this.exclusiveOperation &&
          this.activeOps < this.operationLimit(exclusive, route)) {
        run();
      } else {
        this.opWaiters.push({ run, reject, exclusive, route });
      }
    });
  }

  private operationLimit(exclusive?: boolean, route?: ChunkReadPreference): number {
    const group = this.options.managedGroup;
    // Drain a session that lost its leader before starting more work on it.
    const stale = group && this.connected && !this.groupLease && !this.watchMember && this.groupGeneration !== group.generation;
    return exclusive || stale || this.rawTransaction !== null || route !== this.activeRoute ? 1 : this.options.pipelineDepth;
  }

  // Starts waiting operations in order while there is room: a transaction
  // once no operation is in flight, then nothing until it ends.
  private releaseEnqueueSlot(): void {
    while (this.opWaiters.length > 0 && this.holder === null && !this.exclusiveOperation) {
      if (this.activeOps >= this.operationLimit(this.opWaiters[0].exclusive, this.opWaiters[0].route)) {
        return;
      }
      this.opWaiters.shift()!.run();
    }
  }

  private async connectInternal(): Promise<this> {
    // Calls queued behind the one that started this connect wait for it.
    this.clearConnectionState(undefined, true);
    this.info = null;
    const { addresses, managedGroup } = this.options;
    const info = addresses === undefined ? await this.openCandidate(this.options) :
      managedGroup ? await this.discoverGroup(managedGroup, addresses) : await this.discoverPrimary(addresses);
    if (info === null || this.socket === null || this.disposed) {
      throw new ChunkConnectionError("connection closed during login", { phase: "connect" });
    }
    this.candidateSocket = null;
    this.info = info;
    this.connected = true;
    this.groupReconnect = false;
    return this;
  }

  private async discoverGroup(group: ManagedGroup, seeds: readonly Endpoint[]): Promise<ChunkServerInfo> {
    const controller = new AbortController();
    this.discovery = controller;
    try {
      return await group.discover(seeds, this.groupRoute, this.groupReconnect, controller.signal, () => this.options, (address, inspect, accepted) =>
        this.openCandidate(address, async (socket, info) => {
          accepted(info);
          const hello = info.replication?.group;
          if (!info.features?.includes("quorum_failover") || hello === undefined) return false;
          if (hello.state !== "bootstrapped") {
            // A server that looks for its group must not hide the members.
            const state = hello.state === "other" ? hello.reported : hello.state;
            throw new ChunkConnectionError(`${address.host}:${address.port} is in no replication group: state ${state}, reason ${"reason" in hello ? hello.reason : "none"}`, {
              phase: "connect", command: "HELLO",
            });
          }
          this.checkPositions(info);
          group.observeIdentity(hello, "HELLO");
          const reply = await this.handshake(socket, SHOW_GROUP, [], SHOW_GROUP);
          if (reply.type === "error") {
            const error = this.serverError(reply, SHOW_GROUP);
            if (error instanceof ChunkPermissionError) {
              throw new ChunkConnectionError("managed group discovery requires MONITOR or ADMIN on * for SHOW REPLICATION GROUP", {
                phase: "auth", command: SHOW_GROUP, cause: error,
              });
            }
            throw error;
          }
          const status = parseReplicationGroup(reply);
          if (status.state !== "bootstrapped") throw new ChunkProtocolError("group state changed during login", {
            phase: "protocol", command: SHOW_GROUP,
          });
          if (!inspect(hello, status)) return false;
          if (this.watchMember && !this.watchMember.moves) {
            this.watchMember.id ??= hello.identity;
            if (this.watchMember.id !== hello.identity) {
              throw new ChunkProtocolError(`WATCH member changed to ${hello.memberId} with identity ${hello.identity}. Open a new watch`, {
                phase: "protocol", command: "WATCH",
              });
            }
          }
          this.groupGeneration = group.generation;
          return true;
        }));
    } catch (error) {
      if (controller.signal.aborted) throw new ChunkConnectionError("connection closed while connecting", { phase: "connect" });
      throw error;
    } finally {
      this.discovery = null;
    }
  }

  private async discoverPrimary(addresses: readonly Endpoint[]): Promise<ChunkServerInfo> {
    const controller = new AbortController();
    this.discovery = controller;
    const { signal } = controller;
    const table = this.options.table;
    const probe: Probe = (socket, info) => this.probeTable(socket, info, table);
    let lastLoss: unknown;
    try {
      for (let round = 0; round < 2; round++) {
        const failures: { rateLimit?: ChunkRateLimitedError } = {};
        const recordFailure = (error: unknown) => {
          if (error instanceof ChunkRateLimitedError) {
            const previous = failures.rateLimit;
            if (previous === undefined || (error.retryAfterMs ?? 0n) > (previous.retryAfterMs ?? 0n)) failures.rateLimit = error;
          } else if (unavailableEndpoint(error) || (error instanceof ChunkInternalError && error.command === "SHOW STATUS")) {
            lastLoss = error;
          } else {
            throw error;
          }
        };
        let primary: Endpoint | undefined;
        for (const address of addresses) {
          signal.throwIfAborted();
          let info: ChunkServerInfo | null;
          try {
            info = await this.openCandidate(address, probe);
          } catch (error) {
            recordFailure(error);
            continue;
          } finally {
            if (this.candidateSocket !== null) this.discardCandidate(this.candidateSocket);
          }
          if (info !== null) {
            if (primary !== undefined) {
              throw new ChunkConnectionError(`multiple endpoints report a writable primary for table ${table}`, { phase: "connect" });
            }
            primary = address;
          }
        }
        signal.throwIfAborted();
        if (primary !== undefined && failures.rateLimit === undefined) {
          try {
            const info = await this.openCandidate(primary, probe);
            signal.throwIfAborted();
            if (info !== null) return info;
          } catch (error) {
            recordFailure(error);
          }
        }
        signal.throwIfAborted();
        const limited = failures.rateLimit;
        if (round === 1 || (limited?.retryAfterMs ?? 0n) > MAX_DISCOVERY_BACKOFF_MS) {
          if (limited !== undefined) throw limited;
          break;
        }
        await timers.setTimeout(Math.max(DISCOVERY_BACKOFF_MS, Number(limited?.retryAfterMs ?? 0n)), undefined, { signal });
      }
      throw new ChunkConnectionError(`no writable primary found for table ${table}`, { phase: "connect", cause: lastLoss });
    } catch (error) {
      if (this.candidateSocket !== null) this.discardCandidate(this.candidateSocket);
      if (signal.aborted) throw new ChunkConnectionError("connection closed while connecting", { phase: "connect" });
      throw error;
    } finally {
      this.discovery = null;
    }
  }

  private async openCandidate(address: Endpoint, probe?: Probe): Promise<ChunkServerInfo | null> {
    const started = performance.now();
    const socket = await this.openSocket(address);
    if (this.disposed) {
      socket.destroy();
      throw new ChunkConnectionError("client is closed", { phase: "connect" });
    }
    // The client counts as connected only after the login: until then
    // other calls wait for this connect instead of writing on the socket.
    this.socket = socket;
    if (probe !== undefined) this.candidateSocket = socket;

    socket.on("data", (chunk: Buffer) => {
      if (this.socket !== socket) {
        return;
      }
      this.reader.push(chunk);
      this.drainReplies();
    });

    socket.on("error", (error) => {
      if (this.socket === socket) {
        this.failSocket(socket, this.wrapTransportError(error, this.options.secure ? "tls" : "connect", undefined, address));
      }
    });

    const onClose = () => {
      if (this.socket === socket) {
        // After a completed login the scheme matched; KILL CONNECTION, the
        // idle timeout or a shutdown closes the connection instead.
        const hint = this.info === null ? " and that chunk:// uses plaintext and chunks:// uses TLS" : "";
        this.failSocket(socket, new ChunkConnectionError(`connection closed; check the server log${hint}`, { phase: "connect" }));
      }
    };
    socket.on("end", onClose);
    socket.on("close", onClose);

    // A failed handshake (failed login, older server, timeout) must not
    // leave the socket open behind a client the caller never received.
    try {
      const info = await this.login(socket, address, this.options.connectTimeoutMs - (performance.now() - started), probe);
      if (this.socket !== socket) throw new ChunkConnectionError("connection closed during login", { phase: "connect" });
      if (info === null) this.discardCandidate(socket);
      else {
        this.checkPositions(info);
        this.connectedHost = address.host;
      }
      return info;
    } catch (error) {
      // A login that timed out or was closed may still wait for a reply.
      this.discardCandidate(socket, error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  // Refuses a member that cannot keep the promise of `readOwnWrites`, instead
  // of serving reads that can be older.
  private checkPositions(info: ChunkServerInfo): void {
    if (!this.positions.carry) return;
    if (!info.features?.includes(READ_POSITIONS) || info.notApplied?.positions !== undefined) {
      throw new ChunkConnectionError(`the server does not support ${READ_POSITIONS}, which readOwnWrites needs`, { phase: "connect", command: "HELLO" });
    }
  }

  // The AFTER clause of the statement about to be written. Writes and the
  // statements of a transaction have none.
  private afterClause(command: string, turn?: SendTurn): { clause: string; latest: boolean } {
    const none = { clause: "", latest: false };
    if (this.watchStarted || this.rawTransaction !== null || (turn?.tx !== undefined && command !== "BEGIN")) return none;
    const need = turn?.after ?? this.positions.requirement();
    const clause = afterClause(need, command, this.options.positionWaitMs);
    if (clause === "") return none;
    if (!this.info?.features?.includes(READ_POSITIONS)) throw requestError(`the server does not support ${READ_POSITIONS}`, command);
    return { clause, latest: need?.latest === true };
  }

  private discardCandidate(socket: TransportSocket, error?: Error): void {
    if (this.socket === socket) {
      this.socket = null;
      this.candidateSocket = null;
      this.reader.clear();
      if (error !== undefined) this.failAllPending(error);
    }
    socket.destroy();
  }

  private failSocket(socket: TransportSocket, error: Error): void {
    if (this.candidateSocket === socket) {
      this.discardCandidate(socket, error);
    } else {
      this.clearConnectionState(error);
      socket.destroy();
    }
  }

  // The connect timeout covers the login too: HELLO, the SCRAM proof and
  // AUTH end within what is left of it, and close() ends the login.
  private login(socket: TransportSocket, address: Endpoint, timeoutMs: number, probe?: Probe): Promise<ChunkServerInfo | null> {
    return new Promise<ChunkServerInfo | null>((resolve, reject) => {
      let settled = false;
      const finish = (error: unknown, info?: ChunkServerInfo | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.connectAbort === abort) this.connectAbort = null;
        if (info !== undefined) resolve(info); else reject(error);
      };
      const timer = setTimeout(() => {
        finish(new ChunkTimeoutError(
          `connection timeout after ${this.options.connectTimeoutMs}ms to ${address.host}:${address.port} during the login; check the server log and network, then adjust connectTimeoutMs if needed`,
          { phase: "timeout", command: "CONNECT" },
        ));
      }, Math.max(0, timeoutMs));
      const abort = () => finish(new ChunkConnectionError("connection closed while connecting", { phase: "connect" }));
      this.connectAbort = abort;
      this.hello(socket).then(async (info) => {
        return probe === undefined || await probe(socket, info) ? info : null;
      }).then((info) => finish(undefined, info), (error: unknown) => finish(error));
    });
  }

  private async probeTable(socket: TransportSocket, info: ChunkServerInfo, table: string): Promise<boolean> {
    if (info.replication === undefined || info.replication.readOnly || info.replication.role === "follower" ||
        !info.features?.includes("failover")) return false;
    // A DESCRIBE can acquire its lease after the server's fence check.
    const status = await this.handshake(socket, "SHOW STATUS", [], "SHOW STATUS");
    if (status.type !== "error") return statusShowsPrimary(status, table);
    const error = this.serverError(status, "SHOW STATUS");
    if (error instanceof ChunkPermissionError) {
      throw new ChunkConnectionError(`multi-address discovery for table ${table} requires MONITOR or ADMIN on * for SHOW STATUS`, {
        phase: "auth", command: "SHOW STATUS", cause: error,
      });
    }
    throw error;
  }

  // HELLO is the first statement on every connection; with a user it starts
  // the SCRAM-SHA-256 login, which AUTH finishes. Both are written on the
  // login's own socket, outside the pipeline queue: no other statement is
  // written before the login ends.
  private async hello(socket: TransportSocket): Promise<ChunkServerInfo> {
    const user = this.options.user;
    let login: ScramLogin | null = null;
    let reply: ChunkReply;
    const parameters: ChunkParameter[] = [];
    let statement = `HELLO ${PROTOCOL_VERSION}`;
    if (user !== "") {
      login = startScramLogin(user, undefined, this.channelBindingOf(socket));
      parameters.push(Buffer.from(login.first, "utf8"));
      statement += ` USER ${user} $1`;
    }
    const options = Object.entries(this.options.helloOptions).map(([name, value]) => `${name} = ${formatLiteral(value)}`);
    for (const [name, value] of Object.entries(this.options.helloOptionParameters)) {
      parameters.push(value);
      options.push(`${name} = $${parameters.length}`);
    }
    if (this.positions.carry && !Object.hasOwn(this.options.helloOptions, "positions")) options.push("positions = TRUE");
    if (options.length !== 0) statement += " WITH " + options.join(", ");
    reply = await this.handshake(socket, statement, parameters, "HELLO");
    if (reply.type === "error") {
      // Judged by the code and keys alone: every error of a protocol 3
      // server carries `reason`, so PROTOCOL without one comes from an older
      // protocol, and a 1.x server does not know HELLO.
      const keyless = parseErrorFields(reply.message).keys.reason === undefined;
      if ((reply.code === "PROTOCOL" && keyless) || reply.code === "UNKNOWN_COMMAND") {
        const speaks = reply.code === "UNKNOWN_COMMAND" ? "an older protocol (chunkdb 1.x)" : "an older protocol";
        throw new ChunkProtocolError(
          `the server speaks ${speaks}; this client needs a chunkdb server of protocol ${PROTOCOL_VERSION}`,
          { phase: "protocol", command: "HELLO", cause: this.serverError(reply, "HELLO") },
        );
      }
      throw this.serverError(reply, "HELLO");
    }
    let expected: ScramFinal | null = null;
    if (login !== null) {
      if (reply.type !== "simple" || !reply.value.startsWith("SCRAM ")) {
        throw new ChunkProtocolError(`expected +SCRAM from HELLO, got ${reply.type}`, { phase: "protocol", command: "HELLO" });
      }
      try {
        expected = await finishScramLogin(login, this.options.password, reply.value.slice("SCRAM ".length));
      } catch (error) {
        throw new ChunkProtocolError(error instanceof Error ? error.message : String(error), {
          phase: "protocol",
          command: "HELLO",
          cause: error,
        });
      }
      reply = await this.handshake(socket, "AUTH $1", [Buffer.from(expected.message, "utf8")], "AUTH");
      if (reply.type === "error") {
        throw this.serverError(reply, "AUTH");
      }
    }
    const info = parseServerInfo(reply);
    if (info.protocol !== PROTOCOL_VERSION) {
      throw new ChunkProtocolError(`the server answered protocol ${info.protocol}, expected ${PROTOCOL_VERSION}`, {
        phase: "protocol",
        command: "HELLO",
      });
    }
    // The signature proves the server holds the user's verifier: a server
    // that does not could otherwise pose as the real one.
    if (expected !== null && (info.serverSignature === null || !scramSignatureMatches(expected.serverSignature, info.serverSignature))) {
      throw new ChunkConnectionError(
        "the server could not prove it knows the password (SCRAM server signature mismatch)",
        { phase: "auth", command: "AUTH" },
      );
    }
    if (expected !== null) this.loginVerifier = { salt: expected.salt, iterations: expected.iterations };
    return info;
  }

  // One login statement on the login's socket. A socket that closed after
  // the previous reply fails the login instead of reconnecting.
  private handshake(socket: TransportSocket, statement: string, parameters: readonly ChunkParameter[], command: string): Promise<ChunkReply> {
    if (this.socket !== socket) {
      return Promise.reject(new ChunkConnectionError(
        "connection closed; check the server log and that chunk:// uses plaintext and chunks:// uses TLS",
        { phase: "connect", command },
      ));
    }
    let wire: Buffer;
    try {
      wire = encodeStatement(statement, parameters);
    } catch (error) {
      return Promise.reject(error instanceof ChunkProtocolError ? new ChunkProtocolError(error.message, { phase: "request", command }) : error);
    }
    return this.writeRequest(socket, wire, command, false);
  }

  // The data that binds the login to this connection, read after the TLS
  // handshake and before HELLO; none on plain TCP or with channelBinding "off".
  // A failed bound login is never retried unbound.
  private channelBindingOf(socket: TransportSocket): ScramChannelBinding | undefined {
    if (!(socket instanceof tls.TLSSocket) || this.options.channelBinding === "off") {
      return undefined;
    }
    try {
      return tlsChannelBinding(socket);
    } catch (error) {
      throw error instanceof ChunkTlsError ? error : this.wrapTransportError(error, "tls", "HELLO");
    }
  }

  private serverError(reply: ErrorReply, command: string): ChunkError {
    if (reply.code === "AUTH_FAILED" || reply.code === "AUTH_REQUIRED") {
      return new ChunkAuthError(reply.code, reply.message, {
        phase: HANDSHAKE.has(command) ? "auth" : "response",
        command,
      });
    }
    if (reply.code === "PERMISSION_DENIED") {
      return new ChunkPermissionError(reply.code, reply.message, { phase: "response", command });
    }
    const fields = parseErrorFields(reply.message).keys;
    const current = fields.current;
    if (reply.code === "VERSION_MISMATCH" || reply.code === "SCHEMA_MISMATCH") {
      if (!/^[0-9]+$/.test(current ?? "") || BigInt(current) > (1n << 64n) - 1n) {
        return new ChunkProtocolError(`unexpected ${reply.code} metadata: ${reply.message}`, { phase: "protocol", command });
      }
      return reply.code === "VERSION_MISMATCH"
        ? new ChunkVersionMismatchError(reply.message, BigInt(current), { phase: "response", command })
        : new ChunkSchemaMismatchError(reply.message, BigInt(current), { phase: "response", command });
    }
    if (reply.code === "CONFLICT") {
      return new ChunkConflictError(reply.message, fields.reason ?? "conflict", { phase: "response", command });
    }
    const classes: Record<string, typeof ChunkServerError> = {
      CONDITION_FAILED: ChunkConditionFailedError, BUSY: ChunkBusyError, DISK_FULL: ChunkDiskFullError,
      RATE_LIMITED: ChunkRateLimitedError, OUTCOME_UNKNOWN: ChunkOutcomeUnknownError,
      MIGRATION_MISMATCH: ChunkMigrationMismatchError, SLOT_BUSY: ChunkSlotBusyError,
      CHECK_FAILED: ChunkCheckFailedError, CANCELLED: ChunkCancelledError,
      TIMEOUT: ChunkStatementTimeoutError, KILLED: ChunkKilledError, UNKNOWN_COMMAND: ChunkUnknownCommandError,
      PROTOCOL: ChunkServerProtocolError, BAD_REQUEST: ChunkBadRequestError, SYNTAX: ChunkSyntaxError,
      INVALID_ARGUMENT: ChunkInvalidArgumentError, OUT_OF_RANGE: ChunkOutOfRangeError, NO_TABLE: ChunkNoTableError,
      TABLE_EXISTS: ChunkTableExistsError, SLOT_LOST: ChunkSlotLostError, RESYNC_REQUIRED: ChunkResyncRequiredError,
      INTERNAL: ChunkInternalError,
    };
    const ErrorClass = Object.hasOwn(classes, reply.code) ? classes[reply.code] : undefined;
    if (ErrorClass !== undefined) return new ErrorClass(reply.code, reply.message, { phase: "response", command });
    return new ChunkServerError(reply.code, reply.message, { phase: "response", command });
  }

  // One statement; an error reply rejects. `main` is false for a statement
  // an operation sends before its own (a DESCRIBE), which keeps its turn.
  private async run(
    statement: string,
    parameters: readonly ChunkParameter[],
    command: string,
    main = true,
  ): Promise<ChunkReply> {
    const reply = await this.send(statement, parameters, command, main);
    if (reply.type === "error") {
      throw this.serverError(reply, command);
    }
    return reply;
  }

  private areaReplyLimits(shape?: ReplyLimits["shape"], limit?: number): ReplyLimits {
    const info = this.info;
    if (info === null || !Number.isSafeInteger(info.maxResponseBytes) || info.maxResponseBytes <= 0 || !Number.isSafeInteger(info.maxAreaChunks) || info.maxAreaChunks <= 0) {
      throw requestError("the server did not advertise positive GET AREA reply limits", "GET AREA");
    }
    for (const [key, value] of [["max_area_chunks", info.maxAreaChunks], ["max_area_response_bytes", info.maxResponseBytes]] as const) {
      if (info.limits?.[key] !== undefined && info.limits[key] !== value) throw requestError("the server advertised inconsistent GET AREA reply limits", "GET AREA");
    }
    return { maxBytes: info.maxResponseBytes, maxAreaChunks: Math.min(limit ?? info.maxAreaChunks, info.maxAreaChunks), shape };
  }

  private async send(
    statement: string,
    parameters: readonly ChunkParameter[],
    command: string,
    main = true,
    areaShape?: ReplyLimits["shape"] | ReplyLimits,
    areaLimit?: number,
    onConnection?: (socket: TransportSocket, expiresAt: number) => void,
  ): Promise<ChunkReply> {
    const turn = this.sendTurns.getStore();
    if (turn?.explain && command !== EXPLAIN && command !== "DESCRIBE") {
      throw new ExplainedRead(parseReadPlan(await this.run(`${EXPLAIN} ${statement}`, parameters, EXPLAIN)));
    }
    // Checked before connecting: nothing is sent for a statement that
    // cannot be framed.
    if (this.options.addresses !== undefined) checkRoutedStatement(statement, command, this.singleTable);
    let wire: Buffer;
    try {
      wire = encodeStatement(statement, parameters);
    } catch (error) {
      if (error instanceof ChunkProtocolError) {
        throw new ChunkProtocolError(error.message, { phase: "request", command });
      }
      throw error;
    }
    if (wire.length > this.options.pipelineBytes) {
      throw requestError(`the framed request takes ${wire.length} bytes, pipelineBytes allows ${this.options.pipelineBytes}`, command);
    }
    if (turn !== undefined) {
      await turn.previous;
    }
    const tx = turn?.tx;
    const endsRawTransaction = tx === undefined && this.rawTransaction !== null &&
      (command === "COMMIT" || command === "ROLLBACK") && RAW_TRANSACTION_END.test(statement);
    const socket = await this.ensureConnected(command, endsRawTransaction);
    if (this.socket !== socket) {
      const failure = turn?.connection?.failure;
      if (failure !== undefined) throw connectionFailureFor(failure, command);
      throw (tx === undefined
        ? new ChunkConnectionError("connection closed before the request was written", { phase: "request", command })
        : transactionLost(command));
    }
    if (this.watchStarted && command !== "UNWATCH" && command !== "WATCH AREA") {
      throw requestError("a WATCH connection only accepts UNWATCH, WATCH AREA and slot ACK", command);
    }
    if (tx !== undefined && command === "BEGIN") {
      tx.socket = socket;
    }
    const { clause, latest } = this.afterClause(command, turn);
    if (clause !== "") wire = Buffer.concat([Buffer.from(clause, "utf8"), wire]);
    // A longer line, or more frames, make the server close the connection.
    if (this.info !== null) {
      const lineBytes = Buffer.byteLength(clause + statement, "utf8") + 2;
      if (lineBytes > this.info.maxLineBytes) {
        throw requestError(`the statement takes ${lineBytes} bytes, the server takes at most ${this.info.maxLineBytes}`, command);
      }
      if (parameters.length > this.info.maxParameters) {
        throw requestError(`the statement has ${parameters.length} parameters, the server takes at most ${this.info.maxParameters}`, command);
      }
    }

    while (wire.length > this.options.pipelineBytes - this.pendingBytes) {
      if (this.capacityWait === null) {
        let wake!: () => void;
        const ready = new Promise<void>((resolve) => { wake = resolve; });
        this.capacityWait = { ready, wake };
      }
      await this.capacityWait.ready;
      if (this.socket !== socket) {
        const failure = turn?.connection?.failure;
        if (failure !== undefined) throw connectionFailureFor(failure, command);
        throw new ChunkConnectionError("connection closed before the request was written", { phase: "request", command });
      }
    }

    let replyLimits: ReplyLimits | undefined;
    if (typeof areaShape === "object") {
      replyLimits = areaShape;
    } else if (areaShape !== undefined || /^\s*GET\s+AREA\b/i.test(statement)) {
      if (areaShape === undefined) { const raw = rawAreaReplyOptions(statement); areaShape = raw.shape; areaLimit = raw.limit; }
      replyLimits = this.areaReplyLimits(areaShape, areaLimit);
    }
    const timeoutMs = TRANSFER.test(statement) ? Math.max(this.options.commandTimeoutMs, TRANSFER_TIMEOUT_MS) : this.options.commandTimeoutMs;
    onConnection?.(socket, performance.now() + timeoutMs);
    // Before COMMIT a transaction's statements roll back with the connection.
    const mayApply = command === "COMMIT" || (tx === undefined && this.rawTransaction === null && command !== "BEGIN");
    const write = mayApply && !isRead(command);
    const written = this.writeRequest(socket, wire, command, mayApply,
      this.watchAreaTimer === undefined ? timeoutMs : undefined, replyLimits, endsRawTransaction);
    const replyPromise = this.positions.carry && (write || latest) ? this.positions.follow(written, write) : written;
    if (main && turn?.release !== undefined) {
      turn.release();
      turn.release = undefined;
    }
    if (!endsRawTransaction) return replyPromise;
    try {
      return await replyPromise;
    } finally {
      // The caller has already attempted to end the transaction. A lost
      // connection ends its session even when the COMMIT outcome is unknown.
      if (this.rawTransaction === "lost") this.rawTransaction = null;
    }
  }

  // Writes one framed statement on `socket` and waits for its reply, for at
  // most `timeoutMs` when given. A request that `mayApply` fails with an
  // unknown outcome when its connection is lost before the reply.
  private writeRequest(socket: TransportSocket, wire: Buffer, command: string, mayApply: boolean, timeoutMs?: number,
    replyLimits?: ReplyLimits, endsRawTransaction = false): Promise<ChunkReply> {
    const replyPromise = new Promise<ChunkReply>((resolve, reject) => {
      const timer: NodeJS.Timeout | undefined = timeoutMs === undefined ? undefined : setTimeout(() => {
        const index = this.pendingQueue.findIndex((pending) => pending.timer === timer);
        if (index !== -1) {
          this.pendingQueue.splice(index, 1);
        }
        // The reply may still come: the connection cannot be used further.
        if (this.socket === socket) {
          this.clearConnectionState(
            new ChunkConnectionError(`connection closed after a ${command} timeout`, { phase: "timeout", command }),
          );
        }
        socket.destroy();
        const error = new ChunkTimeoutError(`${command} command timeout after ${timeoutMs}ms; check the server and network, then adjust commandTimeoutMs if needed`, {
          phase: "timeout",
          command,
        });
        reject(mayApply ? outcomeUnknown(error, command) : error);
      }, timeoutMs);
      this.pendingQueue.push({ timer, resolve, reject, replyLimits, command, mayApply, bytes: wire.length, endsRawTransaction });
      this.pendingBytes += wire.length;
    });

    socket.write(wire, (error) => {
      if (error && this.socket === socket) {
        this.failSocket(socket, this.wrapTransportError(error, "request", command));
      }
    });
    return replyPromise;
  }

  private drainReplies(): void {
    while (!this.watchPaused || (this.pendingQueue.length > 0 && this.watchAreaReply === null)) {
      let reply: ChunkReply | null;
      try {
        reply = this.reader.next(this.pendingQueue[0]?.replyLimits, this.watchMessages, this.watchFeedWire);
        if (reply !== null && this.reader.attribute !== null) {
          const group = this.info?.replication?.group;
          const position = positionOf(this.reader.attribute, group?.state === "bootstrapped" ? group.groupId : "");
          if (position !== undefined) this.positions.observe(position);
        }
      } catch (error) {
        // The stream cannot be read further.
        const socket = this.socket;
        if (socket !== null) this.failSocket(socket, error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (reply === null) {
        return;
      }
      if (reply.type === "push") {
        const head = reply.items[0];
        const kind = head?.type === "bulk" ? head.value.toString("utf8") : head?.type === "simple" ? head.value : null;
        if (kind !== null && !isWatchPushKind(kind)) continue;
        if (this.watchReceiver === null) continue;
        if (!this.watchStarted) {
          const socket = this.socket;
          this.clearConnectionState(new ChunkProtocolError("WATCH push preceded its start reply", { phase: "protocol", command: "WATCH" }));
          socket?.destroy();
          return;
        }
        if (kind === "rebalance") this.watchStarted = false;
        this.watchReceiver(reply, kind === "rebalance");
        continue;
      }
      const reason = reply.type === "error" ? parseErrorFields(reply.message).keys.reason : undefined;
      // not_leader ends an open slot watch. No ACK is refused with it.
      const moved = this.watchStarted && reply.type === "error" && reply.code === "INVALID_ARGUMENT" && reason === "not_leader";
      if (moved) this.options.managedGroup?.invalidate(this.groupGeneration);
      const terminal = reply.type === "error" && (moved || closesConnection(reply.code, reason));
      if (reply.type === "error" && !terminal && this.unconfirmedWatchAcks > 0 && this.watchAckError !== null &&
          (reply.code === "INVALID_ARGUMENT" || (reply.code === "BUSY" && reason === "user_admission_memory") || (reply.code === "RATE_LIMITED" &&
          (reason === undefined || reason === "rate_limited" || reason === "statements_per_sec")))) {
        // ACK success is silent. UNWATCH +OK delimits the outstanding ACKs.
        this.unconfirmedWatchAcks -= 1;
        this.watchAckError(this.serverError(reply, "ACK"));
        continue;
      }
      if (this.pendingQueue.length === 0) {
        const error = reply.type === "error" ? this.serverError(reply, "WATCH") :
          new ChunkProtocolError("unexpected non-push WATCH reply", { phase: "protocol", command: "WATCH" });
        const socket = this.socket;
        if (socket !== null) this.failSocket(socket, error);
        return;
      }
      const pending = this.pendingQueue.shift()!;
      this.pendingBytes -= pending.bytes;
      clearTimeout(pending.timer);
      if (this.watchAreaReply !== null && pending.command === "WATCH AREA") {
        try {
          if (reply.type !== "error") this.watchAreaReply(reply);
          else if (terminal || (reply.code === "NO_TABLE" && (reason === undefined || reason === "no_table")) ||
              (reply.code === "INTERNAL" && (reason === undefined || reason === "internal"))) {
            throw this.serverError(reply, "WATCH");
          }
        } catch (error) {
          const socket = this.socket;
          const failure = error instanceof Error ? error : new Error(String(error));
          this.clearConnectionState(failure);
          socket?.destroy();
          pending.reject(failure);
          return;
        }
      }
      const ok = reply.type === "simple" && reply.value === "OK";
      if (pending.command === "WATCH" && reply.type !== "error") this.watchStarted = true;
      if (pending.command === "UNWATCH" && ok) {
        this.watchStarted = false;
        this.unconfirmedWatchAcks = 0;
      }
      if (pending.command === "BEGIN" && ok && this.holder === null) this.rawTransaction = "open";
      const rawEndFailed = pending.endsRawTransaction && reply.type === "error" &&
        !(pending.command === "COMMIT" && (reply.code === "CONFLICT" || reply.code === "OUTCOME_UNKNOWN"));
      if (pending.endsRawTransaction) this.rawTransaction = null;
      const group = this.options.managedGroup;
      const leaderRefusal = reply.type === "error" && reply.code === "INVALID_ARGUMENT" && reason !== undefined && LEADER_REFUSALS.has(reason);
      if (group && this.connected && reply.type === "error" && (leaderRefusal || reply.code === "OUTCOME_UNKNOWN" ||
          (reply.code === "INVALID_ARGUMENT" && reason === "replication_fenced"))) {
        // Check the leader before the next operation. A pipeline drains first:
        // the server still answers every request it has already received.
        group.invalidate(this.groupGeneration);
      }
      if ((group ? leaderRefusal && this.pendingQueue.length === 0 : reason === "follower") &&
          reply.type === "error" && reply.code === "INVALID_ARGUMENT" && this.connected && this.options.addresses !== undefined) {
        const refused = this.serverError(reply, pending.command);
        const socket = this.socket!;
        if (group && refused instanceof ChunkInvalidArgumentError &&
            (refused.keys.applied === undefined || refused.keys.applied === "false") &&
            group.maxReconnectAttempts > 0 && !this.pipelined &&
            !this.groupLease && !this.watchMember && !this.watchStarted && !this.holder && !this.rawTransaction &&
            !pending.endsRawTransaction && !RAW_SESSION_STATEMENT.test(pending.command)) {
          retryableRefusals.add(refused);
        }
        // The refusal proves only this request was refused. Later requests
        // already on the wire still have to be treated as uncertain. Calls
        // that have not started can wait for the next leader of a group.
        this.clearConnectionState(new ChunkConnectionError(`connection retired after a ${reason} refusal`, {
          phase: "response", command: pending.command, cause: refused,
        }), group !== undefined);
        socket.destroy();
        pending.reject(refused);
        return;
      }
      const killedSelf = pending.command === "KILL CONNECTION" && reply.type === "map" &&
        reply.entries.some(([key, value]) => replyText(key) === "killed" && value.type === "boolean" && value.value) &&
        reply.entries.some(([key, value]) => replyText(key) === "reason" && replyText(value) === "self_kill");
      if ((terminal && this.connected) || killedSelf || rawEndFailed) {
        const socket = this.socket;
        const rejected = reply.type === "error" ? this.serverError(reply, pending.command) : undefined;
        const failure = terminal || killedSelf
          ? requestNotExecuted(rejected ?? new ChunkConnectionError(pending.command, { phase: "response", command: pending.command }))
          : new ChunkConnectionError(`connection closed after ${pending.command}`, {
            phase: "response", command: pending.command, cause: rejected,
          });
        // Retire the stream before waking anyone waiting for send capacity.
        this.clearConnectionState(failure);
        socket?.destroy();
        if (rejected !== undefined) pending.reject(rejected);
        else pending.resolve(reply);
        return;
      }
      this.notifyCapacity();
      pending.resolve(reply);
    }
  }

  private async openSocket(address: Endpoint): Promise<TransportSocket> {
    const timeoutMs = this.options.connectTimeoutMs;
    return await new Promise<TransportSocket>((resolve, reject) => {
      let socket: TransportSocket | null = null;

      const onError = (error: Error) => {
        cleanup();
        reject(this.wrapTransportError(error, this.options.secure ? "tls" : "connect", undefined, address));
      };

      const timer = setTimeout(() => {
        cleanup();
        socket?.destroy();
        reject(new ChunkTimeoutError(`connection timeout after ${timeoutMs}ms to ${address.host}:${address.port}; check the address, firewall and chunk:// versus chunks://, then adjust connectTimeoutMs if needed`, { phase: "timeout", command: "CONNECT" }));
      }, timeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
        socket?.off("error", onError);
        if (this.connectAbort === abort) this.connectAbort = null;
      };

      const abort = () => {
        cleanup();
        socket?.destroy();
        reject(new ChunkConnectionError("connection closed while connecting", { phase: "connect" }));
      };
      this.connectAbort = abort;

      try {
        socket = this.options.secure
          ? tls.connect(
              {
                host: address.host,
                port: address.port,
                rejectUnauthorized: !this.options.tlsInsecure,
                servername: resolveTlsServerName(this.options, address.host),
                ca: this.options.ca,
                cert: this.options.cert,
                key: this.options.key,
              },
              () => {
                cleanup();
                resolve(socket!);
              },
            )
          : net.connect({ host: address.host, port: address.port }, () => {
              cleanup();
              resolve(socket!);
            });
      } catch (error) {
        cleanup();
        reject(this.wrapTransportError(error, this.options.secure ? "tls" : "connect", undefined, address));
        return;
      }

      socket.setNoDelay(true);
      socket.once("error", onError);
    });
  }

  private async ensureConnected(command: string, endsRawTransaction = false): Promise<TransportSocket> {
    const turn = this.sendTurns.getStore();
    if (turn?.tx?.socket != null) {
      if (this.socket !== turn.tx.socket) throw transactionLost(command);
      return turn.tx.socket;
    }
    if (turn?.connection?.failure !== undefined) throw connectionFailureFor(turn.connection.failure, command);
    if (this.rawTransaction === "lost") {
      if (endsRawTransaction) this.rawTransaction = null;
      throw transactionLost(command);
    }
    // Connecting (HELLO) is not one of the operations being ordered, and an
    // earlier operation may be waiting for it.
    if (!this.connected) await this.sendTurns.exit(() => this.connect());
    if (turn?.connection?.failure !== undefined) throw connectionFailureFor(turn.connection.failure, command);
    if (this.socket === null) {
      throw new ChunkConnectionError("connection is not available", { phase: "connect", command });
    }
    return this.socket;
  }

  private notifyCapacity(): void {
    const waiter = this.capacityWait;
    if (waiter !== null) {
      this.capacityWait = null;
      waiter.wake();
    }
  }

  // A transport loss leaves written requests uncertain unless the server
  // confirmed that the pipeline stopped ahead of them.
  private failAllPending(error: Error): void {
    const queue = this.pendingQueue.splice(0);
    this.pendingBytes = 0;
    const outcomeUncertain = !unsent.has(error) && (isTransportError(error) || error instanceof ChunkProtocolError);
    for (const pending of queue) {
      clearTimeout(pending.timer);
      pending.reject(pending.mayApply && outcomeUncertain
        ? outcomeUnknown(error, pending.command) : connectionFailureFor(error, pending.command));
    }
    this.notifyCapacity();
  }

  // Resets the connection. Operations still waiting to start are rejected
  // unless `keepWaiters` is set: a new connection is about to serve them.
  private clearConnectionState(error?: Error, keepWaiters = false): void {
    const failed = this.watchFailure;
    this.watchReceiver = null;
    this.watchFailure = null;
    this.watchAckError = null;
    this.watchMessages = false;
    this.watchFeedWire = false;
    this.unconfirmedWatchAcks = 0;
    this.watchAreaReply = null;
    this.watchPaused = false;
    this.watchStarted = false;
    if (failed !== null && error !== undefined) this.disposed = true;
    this.reader.clear();
    if (this.options.managedGroup && this.connected && error !== undefined) this.groupReconnect = true;
    this.connected = false;
    this.socket = null;
    this.candidateSocket = null;
    const connErr = error ?? new ChunkConnectionError("connection closed", { phase: "connect" });
    if (error !== undefined) {
      this.connection.failure = error;
      this.connection = {};
      this.schemaFetches.clear();
      if (this.options.addresses !== undefined) {
        this.schemas.clear();
        this.info = null;
      }
      if (this.rawTransaction === "open") this.rawTransaction = "lost";
    }
    // Reject enqueue waiters that haven't started yet
    if (!keepWaiters) {
      const waiters = this.opWaiters.splice(0);
      for (const w of waiters) w.reject(connErr);
    }
    if (error !== undefined) {
      this.failAllPending(error);
      failed?.(error);
    }
  }

  private wrapTransportError(error: unknown, phase: "connect" | "request" | "tls", command?: string, address: Endpoint = this.options): ChunkError {
    const original = error instanceof Error ? error.message : String(error);
    const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
    const message = code === "ECONNREFUSED"
      ? `connection refused at ${address.host}:${address.port}; start the server and check its listen address and port (${original})`
      : code === "ECONNRESET" && phase === "connect"
        ? `connection reset by ${address.host}:${address.port}; check that chunk:// uses plaintext and chunks:// uses TLS, and the server log (${original})`
        : phase === "tls"
          ? `TLS connection failed; use chunks:// with a TLS-enabled server and check the CA certificate and server name (${original})`
          : `${original}; check the server address, network and server log`;
    if (phase === "tls") {
      return new ChunkTlsError(message, { phase, command, code, cause: error });
    }
    return new ChunkConnectionError(message, { phase, command, code, cause: error });
  }
}

export async function connect(options: ChunkClientOptions = {}): Promise<ChunkClient> {
  const client = new ChunkClient(options);
  await client.connect();
  return client;
}

export async function connectUri(uri: string, overrides: Partial<ChunkClientOptions> = {}): Promise<ChunkClient> {
  if (typeof uri !== "string" || uri === "") {
    throw new ChunkConnectionError(
      `connectUri needs a chunk URI, got ${uri === "" ? "an empty string" : uri === null ? "null" : typeof uri}; check the variable or setting that holds it, for example chunk://user:password@host:4242/table`,
      { phase: "connect" },
    );
  }
  return await connect({ ...overrides, uri });
}
