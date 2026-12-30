import {
  ChunkConnectionError,
  ChunkTimeoutError,
  isTransportError,
} from "./errors.js";
import { ChunkClient, kGroupLease, kPoolReusable, kPoolSchemaChanges, kReadPositions } from "./client.js";
import { managedGroup } from "./managed-group.js";
import { copyAreaPageArguments } from "./area-page.js";
import { cutAfter, ReadPositions } from "./read-positions.js";
import { scanAllChunks, scanAllChunks3D } from "./chunk-scan.js";
import type { ChunkWatch } from "./watch.js";
import type { ChunkAreaSubscription } from "./area-subscription.js";
import type { ChunkResumableWatch } from "./resumable-watch.js";
import { ChunkRowMapper, kRowLayout, type ChunkRowDescription } from "./row-mapper.js";
import type { ChunkParameter, ChunkReply } from "./protocol.js";
import type { TableLayout } from "./schema.js";
import type { ChunkExpr } from "./conditions.js";
import { RAW_BACKUP_STREAM, RAW_PEER_STATEMENT, RAW_SESSION_STATEMENT, schemaChanges, unsupportedBackupStream, unsupportedPeerStatement } from "./statements.js";
import { requestError } from "./values.js";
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
  ChunkBatchWriteOptions,
  ChunkBlockEdit,
  ChunkBlockPoint,
  ChunkBlockRange,
  ChunkBlockRangeOptions,
  ChunkCondition,
  ChunkTableStats,
  ChunkUserLimits,
  ChunkAggregateOptions,
  ChunkReturningOptions,
  ChunkWriteResult,
  ChunkTableOption,
  ChunkConnectionInfo,
  ChunkAxis,
  ChunkArea3D,
  ChunkAreaReadOptions,
  ChunkAreaCopyOptions,
  ChunkAreaMoveOptions,
  ChunkAreaWriteOptions,
  ChunkAreaWriteResult,
  ChunkAreaWriteSelector,
  ChunkCommitRecord,
  ChunkCommitResult,
  ChunkReplacement,
  ChunkReplaceOptions,
  ChunkArea2D,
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
  ChunkClientOptions,
  ChunkCoord,
  ChunkCreateUserOptions,
  ChunkExplain,
  ChunkPoolOptions,
  ChunkReadOptions,
  ChunkReadPosition,
  ChunkRight,
  ChunkRow,
  ChunkScanOptions,
  ChunkScanPage,
  ChunkSlot,
  ChunkSlotOptions,
  ChunkDropSlotOptions,
  ChunkPosition,
  ChunkState,
  ChunkStateInput,
  ChunkTableChange,
  ChunkTableDefinition,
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
} from "./types.js";

interface ResolvedPoolOptions {
  maxConnections: number;
  minConnections: number;
  acquireTimeoutMs: number;
}

interface Waiter {
  exclusive: boolean;
  timer: NodeJS.Timeout;
  resolve: (client: ChunkClient) => void;
  reject: (error: Error) => void;
}

const DEFAULT_TIMEOUT_MS = 5000;
const kWarmPool = Symbol("warmPool");

function requireInteger(name: string, value: number, { allowZero }: { allowZero: boolean }): number {
  if (!Number.isInteger(value) || value < 0 || (!allowZero && value === 0)) {
    throw new TypeError(`${name} must be ${allowZero ? ">= 0" : "> 0"}`);
  }
  return value;
}

function resolvePoolOptions(options: ChunkPoolOptions): ResolvedPoolOptions {
  const maxConnections = requireInteger("maxConnections", options.maxConnections, { allowZero: false });
  const minConnections = requireInteger("minConnections", options.minConnections ?? 0, { allowZero: true });
  if (minConnections > maxConnections) {
    throw new TypeError("minConnections must be <= maxConnections");
  }

  return {
    maxConnections,
    minConnections,
    acquireTimeoutMs: requireInteger(
      "acquireTimeoutMs",
      options.acquireTimeoutMs ?? options.commandTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      { allowZero: false },
    ),
  };
}

function toClientOptions(options: ChunkPoolOptions): ChunkClientOptions {
  return {
    host: options.host,
    port: options.port,
    addresses: options.addresses?.map((address) => ({ ...address })),
    managedGroup: managedGroup(options.managedGroup),
    uri: options.uri,
    user: options.user,
    password: options.password,
    verifierIterations: options.verifierIterations,
    connectTimeoutMs: options.connectTimeoutMs,
    commandTimeoutMs: options.commandTimeoutMs,
    tls: options.tls,
    tlsInsecure: options.tlsInsecure,
    tlsServerName: options.tlsServerName,
    ca: options.ca,
    cert: options.cert,
    key: options.key,
    channelBinding: options.channelBinding,
    pipelineDepth: options.pipelineDepth,
    pipelineBytes: options.pipelineBytes,
    table: options.table,
    readOwnWrites: options.readOwnWrites,
    positionWaitMs: options.positionWaitMs,
    helloOptions: options.helloOptions,
    helloOptionParameters: options.helloOptionParameters,
  };
}

export class ChunkPool {
  private readonly options: ResolvedPoolOptions;
  private readonly clientOptions: ChunkClientOptions;
  private readonly clients = new Set<ChunkClient>();
  private readonly positions: ReadPositions;
  private readonly idleClients: ChunkClient[] = [];
  private readonly waiters: Waiter[] = [];
  private activeLeases = 0;
  private exclusiveLease = false;
  private drainingCloses = 0;
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private closeResolve: (() => void) | null = null;

  constructor(options: ChunkPoolOptions) {
    this.options = resolvePoolOptions(options);
    this.clientOptions = toClientOptions(options);
    this.positions = new ReadPositions(options.readOwnWrites === true);
  }

  async [kWarmPool](): Promise<this> {
    if (this.options.minConnections === 0) {
      return this;
    }

    const warmedClients: ChunkClient[] = [];
    try {
      for (let i = 0; i < this.options.minConnections; i += 1) {
        const client = this.createClient();
        warmedClients.push(client);
      }
      await Promise.all(warmedClients.map(async (client) => {
        await client.connect();
      }));
      this.idleClients.push(...warmedClients);
      return this;
    } catch (error) {
      for (const client of warmedClients) {
        this.clients.delete(client);
        await this.drainClient(client);
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }

    this.closing = true;
    const closeError = new ChunkConnectionError("pool is closing", { phase: "connect" });
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(closeError);
    }

    const idleClients = this.idleClients.splice(0);
    for (const client of idleClients) {
      this.clients.delete(client);
    }

    this.closePromise = (async () => {
      await Promise.all(idleClients.map(async (client) => {
        await this.drainClient(client);
      }));

      if (this.activeLeases === 0 && this.clients.size === 0 && this.drainingCloses === 0) {
        return;
      }

      await new Promise<void>((resolve) => {
        this.closeResolve = resolve;
        this.maybeFinishClose();
      });
    })();

    return this.closePromise;
  }

  withClient<T>(fn: (client: ChunkClient) => Promise<T>, options?: { schemaChanges?: boolean }): Promise<T> {
    if (options?.schemaChanges) return this.tableStatement(undefined, fn, true);
    return this.withLease(fn, false, true);
  }

  private async withLease<T>(fn: (client: ChunkClient) => Promise<T>, exclusive = false, explicit = false): Promise<T> {
    const client = await this.acquire(exclusive);
    const pin = explicit && this.clientOptions.managedGroup !== undefined;
    let discard = false;
    try {
      if (pin) await client[kGroupLease](true);
      return await fn(client);
    } catch (error) {
      discard = isTransportError(error);
      throw error;
    } finally {
      // Unfinished work stays bound to the leased session until the pool closes it.
      if (pin && client[kPoolReusable]()) await client[kGroupLease](false);
      if (exclusive) client[kPoolSchemaChanges](false);
      await this.release(client, discard);
    }
  }

  /** Executes one statement that can run on a shared connection. */
  async execute(statement: string, parameters: readonly ChunkParameter[] = []): Promise<ChunkReply> {
    const { statement: main } = cutAfter(statement);
    if (RAW_BACKUP_STREAM.test(main)) throw unsupportedBackupStream();
    if (RAW_PEER_STATEMENT.test(main)) throw unsupportedPeerStatement();
    if (RAW_SESSION_STATEMENT.test(main)) {
      throw requestError("pool.execute requires a standalone statement; use a dedicated client for session statements", "EXECUTE");
    }
    const changed = schemaChanges(main);
    const execute = (client: ChunkClient) => client.execute(statement, parameters);
    if (changed === null) return this.withLease(execute);
    return this.tableStatement(changed === "*" ? undefined : [changed], execute);
  }

  describe(table?: string): Promise<ChunkTableSchema> {
    return this.withLease(async (client) => await client.describe(table));
  }

  rowMapper<const S extends ChunkRowDescription>(table: string, description: S): Promise<ChunkRowMapper<S>> {
    return ChunkRowMapper.open(this, table, description);
  }

  /** @internal */
  [kRowLayout](table: string): Promise<TableLayout> {
    return this.withLease((client) => client[kRowLayout](table));
  }

  /** A dedicated watch, independent of pooled leases; close it separately. */
  watch(table: string, options: ChunkWatchOptions = {}): Promise<ChunkWatch> {
    if (this.closing) return Promise.reject(new ChunkConnectionError("pool is closing", { phase: "connect" }));
    return new ChunkClient(this.clientOptions).watch(table, options);
  }

  watchSlotMember(table: string, slot: string, member: string, options: ChunkSlotMemberOptions): Promise<ChunkWatch> {
    if (this.closing) return Promise.reject(new ChunkConnectionError("pool is closing", { phase: "connect" }));
    return new ChunkClient(this.clientOptions).watchSlotMember(table, slot, member, options);
  }

  watchCatalog(options: ChunkWatchPositionOptions = {}): Promise<ChunkWatch> {
    if (this.closing) return Promise.reject(new ChunkConnectionError("pool is closing", { phase: "connect" }));
    return new ChunkClient(this.clientOptions).watchCatalog(options);
  }

  /** A dedicated resumable catalog watch, independent of pooled leases. */
  watchCatalogResumable(options: ChunkResumableWatchPositionOptions = {}): Promise<ChunkResumableWatch> {
    if (this.closing) return Promise.reject(new ChunkConnectionError("pool is closing", { phase: "connect" }));
    return new ChunkClient(this.clientOptions).watchCatalogResumable(options);
  }

  watchReplication(table: string, options: ChunkReplicationWatchOptions = {}): Promise<ChunkWatch> {
    if (this.closing) return Promise.reject(new ChunkConnectionError("pool is closing", { phase: "connect" }));
    return new ChunkClient(this.clientOptions).watchReplication(table, options);
  }

  /** A dedicated replication watch that resumes after connection loss. Close it separately. */
  watchReplicationResumable(table: string, options: ChunkResumableReplicationWatchOptions = {}): Promise<ChunkResumableWatch> {
    if (this.closing) return Promise.reject(new ChunkConnectionError("pool is closing", { phase: "connect" }));
    return new ChunkClient(this.clientOptions).watchReplicationResumable(table, options);
  }

  /** A dedicated resumable watch, independent of pooled leases; close it separately. */
  watchResumable(table: string, options: ChunkResumableWatchOptions = {}): Promise<ChunkResumableWatch> {
    if (this.closing) return Promise.reject(new ChunkConnectionError("pool is closing", { phase: "connect" }));
    return new ChunkClient(this.clientOptions).watchResumable(table, options);
  }

  /** A dedicated area subscription, independent of pooled leases; close it separately. */
  subscribeArea(table: string, options: ChunkAreaSubscriptionOptions): Promise<ChunkAreaSubscription> {
    if (this.closing) return Promise.reject(new ChunkConnectionError("pool is closing", { phase: "connect" }));
    return new ChunkClient(this.clientOptions).subscribeArea(table, options);
  }

  /** The highest position that any client of the pool has seen. See `ChunkClient.readPosition`. */
  readPosition(): ChunkReadPosition | undefined {
    return this.positions.last;
  }

  /** Forgets cached schemas on every pooled connection. */
  clearSchemaCache(table?: string): void {
    for (const client of this.clients) {
      client.clearSchemaCache(table);
    }
  }

  listTables(): Promise<string[]> {
    return this.withLease(async (client) => await client.listTables());
  }

  enableFeature(name: string): Promise<void> { return this.withLease((client) => client.enableFeature(name)); }

  showStatus(): Promise<ChunkStatus> { return this.withLease((client) => client.showStatus()); }

  showReplicationGroup(options: ChunkReplicationGroupOptions = {}): Promise<ChunkReplicationGroup> {
    return this.withLease((client) => client.showReplicationGroup(options));
  }

  getBlockWithMetadata(x: number, y: number, options: ChunkReadOptions = {}): Promise<ChunkBlockMetadata> {
    return this.withLease((client) => client.getBlockWithMetadata(x, y, options));
  }

  getAreaWithSchema(area: ChunkArea, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaMetadata<ChunkAreaEntry>> {
    return this.withLease((client) => client.getAreaWithSchema(area, options));
  }

  getAreaRawWithSchema(area: ChunkArea, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaMetadata<ChunkAreaRawEntry>> {
    return this.withLease((client) => client.getAreaRawWithSchema(area, options));
  }

  createSlot(table: string, name: string, options: ChunkSlotOptions = {}): Promise<void> {
    return this.withLease((client) => client.createSlot(table, name, options));
  }

  dropSlot(table: string, name: string, options: ChunkDropSlotOptions = {}): Promise<void> {
    return this.withLease((client) => client.dropSlot(table, name, options));
  }

  listSlots(table?: string, prefix?: string): Promise<ChunkSlot[]> {
    return this.withLease((client) => client.listSlots(table, prefix));
  }

  createTable(name: string, definition: ChunkTableDefinition | Omit<ChunkTableDefinition, "chunk">): Promise<void> {
    return this.tableStatement([name], (client) => client.createTable(name, definition));
  }

  alterTable(name: string, change: ChunkTableChange): Promise<void> {
    const captured = { ...change };
    return this.tableStatement(captured.kind === "renameTable" ? [name, captured.to] : [name], (client) => client.alterTable(name, captured));
  }

  dropTable(name: string, options: { ifExists?: boolean } = {}): Promise<void> {
    return this.tableStatement([name], (client) => client.dropTable(name, options));
  }

  recoverTable(name: string): Promise<void> {
    return this.tableStatement([name], (client) => client.recoverTable(name));
  }

  swapTables(first: string, second: string): Promise<void> {
    return this.tableStatement([first, second], (client) => client.swapTables(first, second));
  }

  createIndex(table: string, name: string, column: string, options: { ifNotExists?: boolean; prefix?: number } = {}): Promise<void> {
    return this.tableStatement([table], (client) => client.createIndex(table, name, column, options));
  }

  dropIndex(table: string, name: string, options: { ifExists?: boolean } = {}): Promise<void> {
    return this.tableStatement([table], (client) => client.dropIndex(table, name, options));
  }

  promoteTable(table: string): Promise<ChunkPromotionResult> {
    return this.tableStatement([table], (client) => client.promoteTable(table));
  }

  tableStats(name: string): Promise<ChunkTableStats> {
    return this.withLease(async (client) => await client.tableStats(name));
  }

  checkTable(name: string, selector?: ChunkCheckTableSelector): Promise<ChunkCheckTableResult> {
    return this.withLease((client) => client.checkTable(name, selector));
  }

  compactTombstones(name: string, before: bigint): Promise<bigint> {
    return this.withLease(async (client) => await client.compactTombstones(name, before));
  }

  aggregate(selector: ChunkAggregateSelector, functions: readonly ChunkAggregateFunction[], options: ChunkAggregateOptions = {}): Promise<ChunkAggregateResult> {
    return this.withLease(async (client) => await client.aggregate(selector, functions, options));
  }

  aggregateByChunk(selector: ChunkAggregateSelector, functions: readonly ChunkAggregateFunction[], options: ChunkAggregateOptions = {}): Promise<ChunkAggregateRow[]> {
    return this.withLease(async (client) => await client.aggregateByChunk(selector, functions, options));
  }

  getBlock(x: number, y: number, options: ChunkReadOptions = {}): Promise<ChunkRow | null> {
    return this.withLease(async (client) => await client.getBlock(x, y, options));
  }

  setBlock(x: number, y: number, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.withLease(async (client) => await client.setBlock(x, y, values, options));
  }

  deleteBlock(x: number, y: number, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.withLease(async (client) => await client.deleteBlock(x, y, options));
  }

  getChunk(cx: number, cy: number, options: ChunkReadOptions = {}): Promise<ChunkState | null> {
    return this.withLease(async (client) => await client.getChunk(cx, cy, options));
  }

  getChunkRaw(cx: number, cy: number, options: ChunkReadOptions = {}): Promise<Buffer | null> {
    return this.withLease(async (client) => await client.getChunkRaw(cx, cy, options));
  }

  setChunk(cx: number, cy: number, state: ChunkStateInput, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.withLease(async (client) => await client.setChunk(cx, cy, state, options));
  }

  getBlock3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, options: ChunkReadOptions = {}): Promise<ChunkRow | null> {
    return this.withLease(async (client) => client.getBlock3D(x, y, z, options));
  }

  getBlock3DWithMetadata(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, options: ChunkReadOptions = {}): Promise<ChunkBlockMetadata> {
    return this.withLease(async (client) => client.getBlock3DWithMetadata(x, y, z, options));
  }

  setBlockReturning(x: number, y: number, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options: ChunkReturningOptions = {}): Promise<ChunkWriteResult> {
    return this.withLease(async (client) => await client.setBlockReturning(x, y, values, options));
  }

  deleteBlockReturning(x: number, y: number, options: ChunkReturningOptions = {}): Promise<ChunkWriteResult> {
    return this.withLease(async (client) => await client.deleteBlockReturning(x, y, options));
  }

  setBlock3DReturning(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options: ChunkReturningOptions = {}): Promise<ChunkWriteResult> {
    return this.withLease((client) => client.setBlock3DReturning(x, y, z, values, options));
  }

  deleteBlock3DReturning(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, options: ChunkReturningOptions = {}): Promise<ChunkWriteResult> {
    return this.withLease((client) => client.deleteBlock3DReturning(x, y, z, options));
  }

  setBlock3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.withLease(async (client) => client.setBlock3D(x, y, z, values, options));
  }

  deleteBlock3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.withLease(async (client) => client.deleteBlock3D(x, y, z, options));
  }

  getChunk3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, options: ChunkReadOptions = {}): Promise<ChunkState | null> {
    return this.withLease(async (client) => client.getChunk3D(x, y, z, options));
  }

  getChunkRaw3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, options: ChunkReadOptions = {}): Promise<Buffer | null> {
    return this.withLease(async (client) => client.getChunkRaw3D(x, y, z, options));
  }

  setChunk3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, state: ChunkStateInput, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.withLease(async (client) => client.setChunk3D(x, y, z, state, options));
  }

  setChunkRaw3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, form: Uint8Array, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.withLease(async (client) => client.setChunkRaw3D(x, y, z, form, options));
  }

  setChunkColumns(x: number, y: number, columns: readonly string[], state: ChunkStateInput, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.withLease(async (client) => client.setChunkColumns(x, y, columns, state, options));
  }

  setChunkColumns3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, columns: readonly string[], state: ChunkStateInput, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.withLease(async (client) => client.setChunkColumns3D(x, y, z, columns, state, options));
  }

  setChunkMetadata(x: number, y: number, values: Readonly<ChunkRow>, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.withLease(async (client) => client.setChunkMetadata(x, y, values, options));
  }

  setChunkMetadata3D(x: ChunkAxis, y: ChunkAxis, z: ChunkAxis, values: Readonly<ChunkRow>, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.withLease(async (client) => client.setChunkMetadata3D(x, y, z, values, options));
  }

  getArea3D(area: ChunkArea3D, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaEntry3D[]> {
    return this.withLease(async (client) => client.getArea3D(area, options));
  }

  async getAreaPage(area: ChunkArea2D, options: ChunkAreaPageOptions = {}): Promise<ChunkAreaPage> {
    const input = copyAreaPageArguments(area, options);
    return this.withLease((client) => client.getAreaPage(input.area, input.options));
  }

  async getAreaRawPage(area: ChunkArea2D, options: ChunkAreaPageOptions = {}): Promise<ChunkAreaRawPage> {
    const input = copyAreaPageArguments(area, options);
    return this.withLease((client) => client.getAreaRawPage(input.area, input.options));
  }

  async getAreaPage3D(area: ChunkArea3D, options: ChunkAreaPageOptions3D = {}): Promise<ChunkAreaPage3D> {
    const input = copyAreaPageArguments(area, options);
    return this.withLease((client) => client.getAreaPage3D(input.area, input.options));
  }

  async getAreaRawPage3D(area: ChunkArea3D, options: ChunkAreaPageOptions3D = {}): Promise<ChunkAreaRawPage3D> {
    const input = copyAreaPageArguments(area, options);
    return this.withLease((client) => client.getAreaRawPage3D(input.area, input.options));
  }

  getAreaRaw3D(area: ChunkArea3D, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaRawEntry3D[]> {
    return this.withLease(async (client) => client.getAreaRaw3D(area, options));
  }

  getArea3DWithSchema(area: ChunkArea3D, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaMetadata<ChunkAreaEntry3D>> {
    return this.withLease(async (client) => client.getArea3DWithSchema(area, options));
  }

  getAreaRaw3DWithSchema(area: ChunkArea3D, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaMetadata<ChunkAreaRawEntry3D>> {
    return this.withLease(async (client) => client.getAreaRaw3DWithSchema(area, options));
  }

  setChunkRaw(cx: number, cy: number, form: Uint8Array, options: ChunkWriteOptions = {}): Promise<bigint> {
    return this.withLease(async (client) => await client.setChunkRaw(cx, cy, form, options));
  }

  getArea(area: ChunkArea, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaEntry[]> {
    return this.withLease(async (client) => await client.getArea(area, options));
  }

  getAreaRaw(area: ChunkArea, options: ChunkAreaReadOptions = {}): Promise<ChunkAreaRawEntry[]> {
    return this.withLease(async (client) => await client.getAreaRaw(area, options));
  }

  /**
   * `ChunkClient.transaction` on one pooled connection, which the
   * transaction holds until it ends; other calls use other connections.
   */
  setChunkBlocks(chunk: ChunkBlockPoint, edits: readonly ChunkBlockEdit[], options: ChunkBatchWriteOptions = {}): Promise<bigint> {
    return this.withLease((client) => client.setChunkBlocks(chunk, edits, options));
  }

  getBlockAt(point: ChunkBlockPoint, options: ChunkBlockPointsOptions = {}): Promise<ChunkBlockReadResult> {
    return this.withLease((client) => client.getBlockAt(point, options));
  }

  getBlocksAt(points: readonly ChunkBlockPoint[], options: ChunkBlockPointsOptions = {}): Promise<ChunkBlockPointsResult> {
    return this.withLease((client) => client.getBlocksAt(points, options));
  }

  getBlocksInRangeUnpaged(range: ChunkBlockRange, where?: ChunkCondition,
    options: Omit<ChunkBlockRangeOptions, "limit" | "after"> = {}): Promise<ChunkAreaMetadata<ChunkAreaPageEntry | ChunkAreaEntry3D>> {
    return this.withLease((client) => client.getBlocksInRangeUnpaged(range, where, options));
  }

  getBlocksInRange(range: ChunkBlockRange, where?: ChunkCondition, options: ChunkBlockRangeOptions = {}): Promise<ChunkAreaPage | ChunkAreaPage3D> {
    return this.withLease((client) => client.getBlocksInRange(range, where, options));
  }

  /** `ChunkClient.explain` on a pooled connection. */
  readonly explain: ChunkExplain = {
    getBlocksByValue: (where, options) => this.withLease((client) => client.explain.getBlocksByValue(where, options)),
    getBlocksInRange: (range, where, options) => this.withLease((client) => client.explain.getBlocksInRange(range, where, options)),
    getBlocksInRangeUnpaged: (range, where, options) => this.withLease((client) => client.explain.getBlocksInRangeUnpaged(range, where, options)),
    getArea: (area, options) => this.withLease((client) => client.explain.getArea(area, options)),
    getArea3D: (area, options) => this.withLease((client) => client.explain.getArea3D(area, options)),
    getAreaPage: (area, options) => this.withLease((client) => client.explain.getAreaPage(area, options)),
    getAreaPage3D: (area, options) => this.withLease((client) => client.explain.getAreaPage3D(area, options)),
    scanChunks: (options) => this.withLease((client) => client.explain.scanChunks(options)),
    scanChunks2D: (options) => this.withLease((client) => client.explain.scanChunks2D(options)),
    scanChunks3D: (options) => this.withLease((client) => client.explain.scanChunks3D(options)),
    aggregate: (selector, functions, options) => this.withLease((client) => client.explain.aggregate(selector, functions, options)),
    aggregateByChunk: (selector, functions, options) => this.withLease((client) => client.explain.aggregateByChunk(selector, functions, options)),
  };

  getBlocksByValue(where: ChunkCondition, options: ChunkBlockLookupOptions = {}): Promise<ChunkBlockLookupPage> {
    return this.withLease((client) => client.getBlocksByValue(where, options));
  }

  transaction(fn: (tx: ChunkTransaction) => unknown, options: ChunkTransactionOptions = {}): Promise<bigint | null> {
    return this.withLease(async (client) => await client.transaction(fn, options));
  }

  transactionWithResult(fn: (tx: ChunkTransaction) => unknown, options: ChunkTransactionOptions = {}): Promise<ChunkCommitResult | null> {
    return this.withLease((client) => client.transactionWithResult(fn, options));
  }

  showCommit(id: string | Uint8Array): Promise<ChunkCommitRecord | null> {
    return this.withLease((client) => client.showCommit(id));
  }

  setArea(selector: ChunkAreaWriteSelector, values: Readonly<Record<string, ChunkValue | ChunkExpr>>, options: ChunkAreaWriteOptions = {}): Promise<ChunkAreaWriteResult> {
    return this.withLease((client) => client.setArea(selector, values, options));
  }

  deleteArea(selector: ChunkAreaWriteSelector, options: ChunkAreaWriteOptions = {}): Promise<ChunkAreaWriteResult> {
    return this.withLease((client) => client.deleteArea(selector, options));
  }

  copyArea(selector: ChunkAreaWriteSelector, at: ChunkBlockPoint, options: ChunkAreaCopyOptions = {}): Promise<ChunkAreaWriteResult> {
    return this.withLease((client) => client.copyArea(selector, at, options));
  }

  moveArea(selector: ChunkAreaWriteSelector, at: ChunkBlockPoint, options: ChunkAreaMoveOptions = {}): Promise<ChunkAreaWriteResult> {
    return this.withLease((client) => client.moveArea(selector, at, options));
  }

  setChunks(chunks: readonly ChunkReplacement[], options: ChunkReplaceOptions = {}): Promise<ChunkAreaWriteResult> {
    return this.withLease((client) => client.setChunks(chunks, options));
  }

  addReplicationMember(memberId: string, options: ChunkMemberChangeOptions = {}): Promise<void> {
    return this.withLease((client) => client.addReplicationMember(memberId, options));
  }

  removeReplicationMember(memberId: string, options: ChunkMemberChangeOptions = {}): Promise<void> {
    return this.withLease((client) => client.removeReplicationMember(memberId, options));
  }

  replaceReplicationMember(memberId: string, options: ChunkReplaceMemberOptions = {}): Promise<void> {
    return this.withLease((client) => client.replaceReplicationMember(memberId, options));
  }

  transferReplicationLeadership(memberId?: string): Promise<ChunkLeadershipTransfer> {
    return this.withLease((client) => client.transferReplicationLeadership(memberId));
  }

  scanChunks(options: ChunkScanOptions = {}): Promise<ChunkScanPage> {
    return this.withLease(async (client) => await client.scanChunks(options));
  }

  scanChunksWithOptions(options: ChunkScanDataOptions = {}): Promise<ChunkScanDataPage> {
    return this.withLease(async (client) => client.scanChunksWithOptions(options));
  }

  scanChunks2D(options: ChunkScanOptions2D = {}): Promise<ChunkScanPage2D> {
    return this.withLease((client) => client.scanChunks2D(options));
  }

  scanChunks3D(options: ChunkScanOptions3D = {}): Promise<ChunkScanPage3D> {
    return this.withLease(async (client) => client.scanChunks3D(options));
  }

  scanAllChunks3D(options: Omit<ChunkScanOptions3D, "after" | "since" | "withData" | "columns" | "where" | "blocks"> = {}): AsyncGenerator<ChunkCoord3D, void, undefined> {
    return scanAllChunks3D(this, options);
  }

  /** Every chunk that has a present block, one pooled call per page. */
  scanAllChunks(options: Omit<ChunkScanOptions, "after"> = {}): AsyncGenerator<ChunkCoord, void, undefined> {
    return scanAllChunks(this, options);
  }

  ping(): Promise<"PONG"> {
    return this.withLease(async (client) => await client.ping());
  }

  showConnections(): Promise<ChunkConnectionInfo[]> {
    return this.withLease(async (client) => await client.showConnections());
  }

  cancel(id: bigint): Promise<boolean> {
    return this.withLease(async (client) => await client.cancel(id));
  }

  killConnection(id: bigint): Promise<boolean> {
    return this.withLease(async (client) => await client.killConnection(id));
  }

  flushWal(): Promise<void> {
    return this.withLease(async (client) => await client.flushWal());
  }

  metrics(): Promise<string> {
    return this.withLease(async (client) => await client.metrics());
  }

  backup(destination: string, options: ChunkBackupOptions = {}): Promise<ChunkBackupResult> {
    return this.withLease((client) => client.backup(destination, options));
  }

  applyReplication(wire: Uint8Array): Promise<"applied" | "skipped"> {
    return this.withLease((client) => client.applyReplication(wire));
  }

  applyReplicationGroup(wires: readonly Uint8Array[]): Promise<"applied" | "skipped"> {
    return this.withLease((client) => client.applyReplicationGroup(wires));
  }

  applyCatalog(wire: Uint8Array): Promise<ChunkPosition> {
    return this.tableStatement(undefined, (client) => client.applyCatalog(wire));
  }

  showAppliedCatalog(): Promise<ChunkPosition | null> {
    return this.withLease((client) => client.showAppliedCatalog());
  }

  restoreTable(table: string, backup: string, options: { as?: string; allowSplit?: boolean } = {}): Promise<ChunkRestoreResult> {
    const { as, allowSplit } = options;
    return this.tableStatement([as ?? table], (client) => client.restoreTable(table, backup, { as, allowSplit }));
  }

  reloadTls(): Promise<void> {
    return this.withLease(async (client) => await client.reloadTls());
  }

  setUserLimits(name: string, limits: ChunkUserLimits): Promise<void> {
    return this.withLease(async (client) => await client.setUserLimits(name, limits));
  }

  listMigrations(): Promise<ChunkMigrationRecord[]> {
    return this.withLease(async (client) => await client.listMigrations());
  }

  createUser(name: string, password: string, options: ChunkCreateUserOptions = {}): Promise<void> {
    return this.withLease(async (client) => await client.createUser(name, password, options));
  }

  setPassword(name: string, password: string): Promise<void> {
    return this.withLease(async (client) => await client.setPassword(name, password));
  }

  setManagesUsers(name: string, managesUsers: boolean): Promise<void> {
    return this.withLease(async (client) => await client.setManagesUsers(name, managesUsers));
  }

  setRequiresChannelBinding(name: string, requiresChannelBinding: boolean): Promise<void> {
    return this.withLease(async (client) => await client.setRequiresChannelBinding(name, requiresChannelBinding));
  }

  dropUser(name: string, options: { ifExists?: boolean } = {}): Promise<void> {
    return this.withLease(async (client) => await client.dropUser(name, options));
  }

  addVerifier(name: string, verifier: string): Promise<void> {
    return this.withLease(async (client) => await client.addVerifier(name, verifier));
  }

  dropOldVerifier(name: string): Promise<void> {
    return this.withLease(async (client) => await client.dropOldVerifier(name));
  }

  grant(right: ChunkRight | readonly ChunkRight[], table: string, user: string): Promise<void> {
    return this.withLease(async (client) => await client.grant(right, table, user));
  }

  revoke(right: ChunkRight | readonly ChunkRight[], table: string, user: string): Promise<void> {
    return this.withLease(async (client) => await client.revoke(right, table, user));
  }

  listUsers(): Promise<ChunkUser[]> {
    return this.withLease(async (client) => await client.listUsers());
  }

  // Drain older leases before the mutation and invalidate before admitting later leases.
  private tableStatement<T>(tables: readonly string[] | undefined, statement: (client: ChunkClient) => Promise<T>, explicit = false): Promise<T> {
    return this.withLease(async (client) => {
      try {
        return await statement(client);
      } finally {
        if (tables === undefined) this.clearSchemaCache();
        else for (const table of tables) this.clearSchemaCache(table);
      }
    }, true, explicit);
  }

  private createClient(): ChunkClient {
    const client = new ChunkClient(this.clientOptions);
    client[kPoolSchemaChanges](false);
    client[kReadPositions](this.positions);
    this.clients.add(client);
    return client;
  }

  private async acquire(exclusive: boolean): Promise<ChunkClient> {
    if (this.closing) {
      throw new ChunkConnectionError("pool is closing", { phase: "connect" });
    }

    if (this.waiters.length === 0) {
      const client = this.availableClient(exclusive);
      if (client !== undefined) return this.activateClient(client, exclusive);
    }

    return await this.enqueueWaiter(exclusive);
  }

  private availableClient(exclusive: boolean): ChunkClient | undefined {
    if (this.exclusiveLease || (exclusive && (this.activeLeases !== 0 || this.drainingCloses !== 0))) return undefined;
    return this.idleClients.shift() ?? (this.clients.size < this.options.maxConnections ? this.createClient() : undefined);
  }

  private async activateClient(client: ChunkClient, exclusive: boolean): Promise<ChunkClient> {
    this.activeLeases += 1;
    this.exclusiveLease = exclusive;
    try {
      // Group methods choose a route at the start of the operation. An
      // explicit withClient lease selects and pins its leader before entry.
      if (!this.clientOptions.managedGroup) await client.connect();
      if (exclusive) client[kPoolSchemaChanges](true);
      return client;
    } catch (error) {
      this.activeLeases -= 1;
      this.exclusiveLease = false;
      this.clients.delete(client);
      await this.drainClient(client);
      throw error;
    }
  }

  private async enqueueWaiter(exclusive: boolean): Promise<ChunkClient> {
    return await new Promise<ChunkClient>((resolve, reject) => {
      const waiter: Waiter = {
        exclusive,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index !== -1) {
            this.waiters.splice(index, 1);
          }
          reject(
            new ChunkTimeoutError(
              `pool acquire timeout after ${this.options.acquireTimeoutMs}ms`,
              { phase: "timeout", command: "ACQUIRE" },
            ),
          );
          this.pumpWaiters();
        }, this.options.acquireTimeoutMs),
        resolve,
        reject,
      };

      this.waiters.push(waiter);
      this.pumpWaiters();
    });
  }

  private pumpWaiters(): void {
    if (this.closing) {
      return;
    }

    while (this.waiters.length > 0) {
      const client = this.availableClient(this.waiters[0].exclusive);
      if (client === undefined) return;

      const waiter = this.waiters.shift()!;
      clearTimeout(waiter.timer);
      void this.activateClient(client, waiter.exclusive).then(waiter.resolve, waiter.reject);
    }
  }

  private async release(client: ChunkClient, discard: boolean): Promise<void> {
    this.activeLeases -= 1;
    this.exclusiveLease = false;

    if (!this.clients.has(client)) {
      this.maybeFinishClose();
      return;
    }

    if (discard || this.closing || !client[kPoolReusable]()) {
      this.clients.delete(client);
      const drained = this.drainClient(client);
      this.pumpWaiters();
      await drained;
      return;
    }

    this.idleClients.push(client);
    this.pumpWaiters();
    this.maybeFinishClose();
  }

  private maybeFinishClose(): void {
    if (this.closeResolve === null) {
      return;
    }
    if (this.activeLeases !== 0 || this.clients.size !== 0 || this.drainingCloses !== 0) {
      return;
    }

    const resolve = this.closeResolve;
    this.closeResolve = null;
    resolve();
  }

  private async closeClientQuietly(client: ChunkClient): Promise<void> {
    try {
      await client.close();
    } catch {
      // Ignore close failures while draining the pool.
    }
  }

  private async drainClient(client: ChunkClient): Promise<void> {
    this.drainingCloses += 1;
    try {
      await this.closeClientQuietly(client);
    } finally {
      this.drainingCloses -= 1;
      this.maybeFinishClose();
      this.pumpWaiters();
    }
  }
}

export async function connectPool(options: ChunkPoolOptions): Promise<ChunkPool> {
  const pool = new ChunkPool(options);
  return await pool[kWarmPool]();
}
