import type { ChunkClient } from "./client.js";
import { ChunkConnectionError, ChunkInternalError, ChunkNoTableError, ChunkPermissionError, ChunkProtocolError, ChunkSlotAckUnconfirmedError, ChunkSlotRebalancedError, ChunkTimeoutError, ChunkTlsError } from "./errors.js";
import { refusedByLeader } from "./managed-group.js";
import { isWatchPushKind, watchMessageIndex, type ChunkReply, type PushReply } from "./protocol.js";
import { decodeReplication, replicationSteps, transactionTables } from "./replication.js";
import { checksOf, epochOf, indexesOf, int64Of, integerOf, isInt64, mapOf, parseColumns, parseDescribe, parsePosition, schemaVersionOf, textOf, uint64Of, type TableLayout } from "./schema.js";
import { parseUser } from "./statements.js";
import { parseSlotFilters, parseSlotOwner, parseSlotAssignment, slotMemberClause, slotName, watchPartitions } from "./slots.js";
import type {
  ChunkChangeEvent,
  ChunkChunksEvent,
  ChunkColumn,
  ChunkPosition,
  ChunkReplicationWatchOptions,
  ChunkRebalanceEvent,
  ChunkSlotAssignment,
  ChunkSlot,
  ChunkRow,
  ChunkWatchCoordinate,
  ChunkWatchAreas,
  ChunkWatchEvent,
  ChunkWatchOptions,
  ChunkSchemaVersion,
  ChunkWatchMessage,
} from "./types.js";
import { ChunkBits, checkChannel, checkInt64Coordinate, checkName, requestError, valueFromReply } from "./values.js";

// Internal stream access; ordinary operations never switch their connection to WATCH.
export const kWatchStream = Symbol("watchStream");
export const kWatchSibling = Symbol("watchSibling");
export const kWatchPeer = Symbol("watchPeer");
export const kWatchSession = Symbol("watchSession");
export const kWatchSlotFloors = Symbol("watchSlotFloors");
export const kWatchPause = Symbol("watchPause");
export const kWatchAck = Symbol("watchAck");
export const kWatchCleanup = Symbol("watchCleanup");
export const kWatchArea = Symbol("watchArea");
export const kWatchProjection = Symbol("watchProjection");
export const kWatchReplicationDimensions = Symbol("watchReplicationDimensions");
export const kWatchRejoin = Symbol("watchRejoin");

interface WatchProjection { epoch: string; names: readonly string[]; ids: readonly number[] }
interface ReplicationDimensions { epoch: string; dims: 2 | 3 }
interface WatchSchema { columns: ChunkColumn[]; chunkColumns: ChunkColumn[]; dims: number }
interface SlotResume { position: ChunkPosition; floors?: readonly bigint[] }
type WatchMode = "table" | "catalog" | "replication";
/** Shared by the consecutive watches of one slot member in a managed group. `idle` counts moves without a change. */
interface MemberMoves { idle: number }

// A member watch whose connections keep failing before a change reports the failure in the end.
const MAX_IDLE_MOVES = 8;
/** A connection that lasted this long did not fail at once. */
export const STEADY_WATCH_MS = 60_000;

// The next leader, or a new connection, can deliver the slot after these.
function leaderLost(error: Error): boolean {
  return refusedByLeader(error) || error instanceof ChunkConnectionError && error.phase !== "auth" || error instanceof ChunkTimeoutError ||
    error instanceof ChunkTlsError || error instanceof ChunkInternalError && error.command === "WATCH";
}

const MAX_UINT64 = (1n << 64n) - 1n;
const SCHEMA_HISTORY = 8;

function checkSlotStart(start: ChunkPosition, saved: ChunkPosition): void {
  if (start.epoch !== saved.epoch.toLowerCase() || start.revision > saved.revision) {
    const issue = start.epoch !== saved.epoch.toLowerCase()
      ? "changed table epoch from " + saved.epoch + " to " + start.epoch
      : "advanced beyond the saved revision " + saved.revision + " to " + start.revision;
    throw new ChunkProtocolError("slot watch " + issue + ". Rebuild state and open a new slot watch", {
      phase: "protocol", command: "WATCH",
    });
  }
}

// The WATCH start reports the lowest selected ACK. A faster partition can
// skip changes independently, even when that minimum has not moved.
function checkSlotPartitions(slot: ChunkSlot | undefined, start: ChunkPosition, selected?: readonly number[], saved?: SlotResume): bigint[] {
  if (!slot?.partitions || slot.epoch !== start.epoch || slot.lost ||
      (saved?.floors !== undefined && saved.floors.length !== slot.partitions.length)) {
    throw malformed("slot partitions changed or are unavailable. Rebuild state before resuming");
  }
  for (const index of selected ?? slot.partitions.keys()) {
    const partition = slot.partitions[index];
    if (!partition?.attached) throw malformed("slot partition is no longer attached");
    if (saved !== undefined && partition.acked > (saved.floors?.[index] ?? 0n)) {
      checkSlotStart({ epoch: start.epoch, revision: partition.acked }, saved.position);
    }
  }
  return slot.partitions.map(({ acked }) => acked);
}

function malformed(message: string): ChunkProtocolError {
  return new ChunkProtocolError(`malformed WATCH event: ${message}`, { phase: "protocol", command: "WATCH" });
}

function unsigned(reply: ChunkReply, what: string): bigint {
  return uint64Of(reply, what, "WATCH");
}

function messagesOf(reply: ChunkReply): ChunkWatchMessage[] {
  if (reply.type !== "array") throw malformed("messages is not an array");
  return reply.items.map((item) => {
    if (item.type !== "array" || item.items.length < 2) throw malformed("invalid message entry");
    const [channel, payload] = item.items;
    if (payload.type !== "bulk") throw malformed("message payload is not bytes");
    return { channel: textOf(channel, "message channel", "WATCH"), payload: payload.value };
  });
}

export function copyWatchAreas(options: ChunkWatchAreas): ChunkWatchAreas {
  return {
    area: options.area === undefined ? undefined : { ...options.area },
    area3D: options.area3D === undefined ? undefined : { ...options.area3D },
    areas: options.areas?.map((area) => ({ ...area })),
    areas3D: options.areas3D?.map((area) => ({ ...area })),
  };
}

function copyColumns(columns: readonly ChunkColumn[]): ChunkColumn[] {
  return columns.map((column) => ({
    ...column,
    type: { ...column.type },
    default: column.default instanceof ChunkBits ? new ChunkBits(column.default.length, column.default.toBytes()) :
      column.default instanceof Uint8Array ? Buffer.from(column.default) : column.default,
  }));
}

function projectedColumns(layout: TableLayout, ids: readonly number[] | undefined): ChunkColumn[] {
  if (ids === undefined) return layout.schema.columns;
  return ids.map((id) => {
    const index = layout.ids.indexOf(id);
    if (index === -1) throw malformed(`projected column ${id} is unavailable; re-read state before resuming`);
    return layout.schema.columns[index];
  });
}

function columnIdsOf(columns: ChunkReply): number[] {
  if (columns.type !== "array") throw malformed("schema columns are not an array");
  return columns.items.map((column) => integerOf(mapOf(column, "WATCH").get("id")!, "column id", "WATCH"));
}

function coordinate(reply: ChunkReply): ChunkWatchCoordinate {
  if (reply.type === "integer" && isInt64(reply.value)) {
    return reply.value;
  }
  if (reply.type === "array" && reply.items.length >= 2) {
    const [chunk, local] = reply.items;
    if (chunk.type === "integer" && isInt64(chunk.value)) {
      const offset = unsigned(local, "coordinate offset");
      if (offset <= 0xffff_ffffn) {
        return { chunk: chunk.value, offset: Number(offset) };
      }
    }
  }
  throw malformed("coordinate is not int64 or [chunk, offset]");
}

function statementOf(table: string, options: ChunkWatchOptions, mode: WatchMode = "table"): string {
  const after = afterClause(options.after);
  if (mode === "catalog") return `WATCH CATALOG${after}`;
  let statement = `WATCH ${checkName(table, "a table name")}`;
  if (mode === "replication") return `${statement} REPLICATION${after}`;
  if (options.slot !== undefined) statement += ` SLOT ${slotName(options.slot)}`;
  statement += watchPartitions(options.partitions, options.slot);
  if (options.takeover) {
    if (options.slot === undefined) throw requestError("TAKEOVER requires a slot", "WATCH");
    statement += " TAKEOVER";
  }
  statement += filterClause(options);
  if (options.ackTimeoutMs !== undefined) {
    if (options.slot === undefined || !Number.isSafeInteger(options.ackTimeoutMs) || options.ackTimeoutMs <= 0) {
      throw requestError("ACK TIMEOUT requires a slot and positive milliseconds", "WATCH");
    }
    statement += ` ACK TIMEOUT ${options.ackTimeoutMs}`;
  }
  return statement + after;
}

function afterClause(after: ChunkPosition | undefined): string {
  if (after === undefined) return "";
  const { epoch, revision } = after;
  if (!/^[0-9a-f]{32}$/i.test(epoch) || typeof revision !== "bigint" || revision < 0n || revision > MAX_UINT64) {
    throw requestError("WATCH after needs a 32-digit hex epoch and uint64 revision", "WATCH");
  }
  return ` AFTER ${epoch} ${revision}`;
}

export function filterClause(options: Pick<ChunkWatchOptions, "area" | "area3D" | "areas" | "areas3D" | "columns" | "noBefore" | "chunks" | "channels">): string {
  const given = [options.area, options.area3D, options.areas, options.areas3D].filter((value) => value !== undefined).length;
  if (given > 1) throw requestError("AREA needs either two or three dimensions: pass one of area, area3D, areas or areas3D", "WATCH");
  const areas = options.areas ?? (options.area === undefined ? undefined : [options.area]);
  const areas3D = options.areas3D ?? (options.area3D === undefined ? undefined : [options.area3D]);
  for (const list of [areas, areas3D]) {
    if (list !== undefined && (list.length === 0 || list.length > 64)) throw requestError("WATCH takes from 1 through 64 areas", "WATCH");
  }
  const clauses: string[] = [];
  for (const area of areas3D ?? []) {
    const values = [area.cx0, area.cy0, area.cz0, area.cx1, area.cy1, area.cz1].map((value) => checkInt64Coordinate(value, "area coordinate"));
    if (values[0] > values[3] || values[1] > values[4] || values[2] > values[5]) throw requestError("WATCH area bounds are reversed", "WATCH");
    clauses.push(` AREA ${values.slice(0, 3).join(" ")} TO ${values.slice(3).join(" ")}`);
  }
  for (const area of areas ?? []) {
    const values = [area.cx0, area.cy0, area.cx1, area.cy1].map((value) => checkInt64Coordinate(value, "area coordinate"));
    if (values[0] > values[2] || values[1] > values[3]) {
      throw requestError("WATCH area bounds are reversed", "WATCH");
    }
    clauses.push(` AREA ${values[0]} ${values[1]} TO ${values[2]} ${values[3]}`);
  }
  let statement = clauses.join(",");
  if (options.columns !== undefined) {
    if (options.columns.length === 0) throw requestError("COLUMNS requires at least one column", "WATCH");
    statement += " COLUMNS " + options.columns.map((name) => checkName(name, "a column name")).join(", ");
  }
  if (options.noBefore) statement += " NO BEFORE";
  if (options.chunks) statement += " CHUNKS";
  if (options.channels !== undefined) {
    if (options.channels.length === 0 || options.channels.length > 64) throw requestError("CHANNEL takes 1 through 64 names", "WATCH");
    statement += " CHANNEL " + options.channels.map((channel) => `'${checkChannel(channel, "CHANNEL", "WATCH")}'`).join(", ");
  }
  return statement;
}

/** A dedicated change stream. Close it explicitly, or break out of for-await. */
export class ChunkWatch implements AsyncIterableIterator<ChunkWatchEvent> {
  readonly start: ChunkPosition;
  /** @internal */
  readonly [kWatchSlotFloors]?: readonly bigint[];
  private readonly schemas = new Map<string, WatchSchema>();
  private readonly queued: Array<PushReply | Error | (() => void)> = [];
  private queuedAreaCuts = 0;
  private wake: (() => void) | null = null;
  private failure: Error | null = null;
  private closing = false;
  private ended = false;
  private closePromise: Promise<void> | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private rebalance: ChunkRebalanceEvent | null = null;
  private closingStream?: Promise<void>;
  private requestedAck: bigint | null = null;
  private nextTurn: Promise<void> = Promise.resolve();
  private description: ChunkClient | null = null;
  private available: bigint | null;
  private currentEpoch: string;

  private constructor(
    private readonly stream: ChunkClient,
    private readonly createClient: () => ChunkClient,
    private readonly table: string,
    start: ChunkPosition,
    private readonly mode: WatchMode,
    private readonly slot: boolean,
    private readonly receivesMessages: boolean,
    private readonly slotAssignment?: ChunkSlotAssignment,
    floors?: readonly bigint[],
    private readonly moves?: MemberMoves,
  ) {
    this.start = start;
    this[kWatchSlotFloors] = floors;
    this.available = start.revision;
    this.currentEpoch = start.epoch;
  }
  /** The current assignment returned when this iterator joined a slot as a member. */
  get assignment(): ChunkSlotAssignment | undefined { return this.slotAssignment; }

  /** @internal */
  [kWatchRejoin]?: (signal?: AbortSignal) => Promise<ChunkWatch>;

  /**
   * Joins the slot group again under the same name after a `rebalance` event and resolves the new
   * watch with its own assignment. In a managed group it connects to the leader. It tries for up to
   * 30 seconds and one `ackTimeoutMs`, because the server keeps the place of a lost member for that
   * long. It can be called again after an error.
   */
  async rejoin(options: { signal?: AbortSignal } = {}): Promise<ChunkWatch> {
    const join = this[kWatchRejoin];
    if (join === undefined || this.rebalance === null) throw requestError("rejoin requires a slot member watch that ended with a rebalance event", "WATCH");
    return join(options.signal);
  }

  private readonly openedAt = performance.now();
  private projection?: WatchProjection;
  private replicationDimensions?: ReplicationDimensions;

  /** @internal */
  [kWatchReplicationDimensions](): ReplicationDimensions | undefined {
    return this.replicationDimensions;
  }

  private bindReplicationDimensions(dims: 2 | 3): void {
    const known = this.replicationDimensions;
    if (known?.epoch === this.currentEpoch && known.dims !== dims) throw malformed("replication changed table dimensions");
    this.replicationDimensions = { epoch: this.currentEpoch, dims };
  }

  private async describeReplicationDimensions(): Promise<2 | 3> {
    try {
      const { schema } = await this.describe();
      if (schema.epoch !== this.currentEpoch) throw malformed("replication DESCRIBE did not identify the watched epoch");
      const dims = schema.dims ?? 2;
      if (dims !== 2 && dims !== 3) throw malformed("invalid replication table dimensions");
      this.bindReplicationDimensions(dims);
      return dims;
    } catch (error) {
      if (!(error instanceof ChunkPermissionError || error instanceof ChunkNoTableError)) throw error;
      throw new ChunkProtocolError("WATCH REPLICATION needs the table dimensions to decode collect; pass dims or grant READ on the table",
        { phase: "protocol", command: "WATCH", cause: error });
    }
  }

  static async open(createClient: () => ChunkClient, table: string, options: ChunkWatchOptions & ChunkReplicationWatchOptions,
    resume?: { signal: AbortSignal; projection?: WatchProjection; slot?: SlotResume; replicationDimensions?: ReplicationDimensions }, mode: WatchMode = "table",
    describeOnStream = false, member?: { slot: string; member: string; moves?: MemberMoves }): Promise<ChunkWatch> {
    const replicationDims = mode === "replication" ? options.dims : undefined;
    if (replicationDims !== undefined && replicationDims !== 2 && replicationDims !== 3) {
      throw requestError("WATCH REPLICATION dims must be 2 or 3", "WATCH");
    }
    let statement = member === undefined ? statementOf(table, options, mode) :
      `WATCH ${checkName(table, "a table name")}${slotMemberClause(member.slot, member.member, options.ackTimeoutMs)}${filterClause(options)}`;
    let columnNames = options.columns === undefined ? undefined : [...options.columns];
    const slot = options.slot, partitions = options.partitions?.slice();
    const saved: SlotResume | undefined = resume?.slot ?? (slot !== undefined && options.after !== undefined ? { position: { ...options.after } } : undefined);
    const stream = createClient();
    const descriptions = mode === "table" ? (describeOnStream || columnNames !== undefined ? stream : createClient()) : null;
    let verification: ChunkClient | undefined;
    let watch: ChunkWatch | null = null;
    const early: Array<{ frame: PushReply | Error; rebalance?: boolean }> = [];
    let earlyFailure: Error | null = null;
    const closeDescriptions = () => descriptions !== stream ? descriptions?.close() : undefined;
    const abort = () => { void Promise.all([stream.close(), closeDescriptions(), verification?.close()]); };
    resume?.signal.addEventListener("abort", abort, { once: true });
    try {
      resume?.signal.throwIfAborted();
      const layout = descriptions === null ? undefined : parseDescribe(await descriptions.execute(`DESCRIBE ${table}`));
      if (layout !== undefined && resume?.projection !== undefined && resume.projection.epoch === layout.schema.epoch) {
        columnNames = projectedColumns(layout, resume.projection.ids).map((column) => column.name);
        statement = statementOf(table, { ...options, columns: columnNames });
      }
      // Ordinary connections occupy statement workers; release this one before WATCH.
      await closeDescriptions();
      if (member !== undefined) {
        await stream.connect();
        if (!stream.serverInfo()?.features?.includes("slot_members")) throw requestError("the server does not support slot_members", "WATCH");
      }
      const reply = await stream[kWatchStream](statement, (push, rebalance) => {
        if (watch === null) {
          early.push({ frame: push, rebalance });
          if (early.length >= 64) stream[kWatchPause](true);
        } else {
          watch.receive(push, rebalance);
        }
      }, (error) => {
        if (watch === null) earlyFailure = error;
        else watch.fail(error);
      }, slot === undefined ? undefined : (error) => {
        if (watch === null) early.push({ frame: error });
        else watch.receive(error);
      }, mode !== "table");
      const start = parsePosition(reply, "WATCH");
      if (saved !== undefined) checkSlotStart(start, saved.position);
      let floors: bigint[] | undefined;
      let inheritedIds: number[] | undefined;
      // No pushes or ACKs are visible to the caller until setup is verified.
      if (slot !== undefined && member === undefined &&
          (partitions !== undefined || saved?.floors !== undefined || stream.serverInfo()?.features?.includes("slot_partitions"))) {
        verification = stream[kWatchSibling]();
        const listing = (await verification.listSlots(table, slot)).find((entry) => entry.table === table && entry.name === slot);
        floors = checkSlotPartitions(listing, start, partitions, saved);
        if (columnNames === undefined && listing?.filters?.columnIds) {
          inheritedIds = listing.filters.columnIds.map(Number);
          columnNames = projectedColumns(layout!, inheritedIds).map(({ name }) => name);
        }
      }
      if (layout !== undefined && columnNames !== undefined) {
        verification ??= stream[kWatchSibling]();
        const current = await verification.describe(table);
        const before = layout.schema;
        if (before.epoch === undefined || before.epoch !== current.epoch || before.version !== current.version ||
            (before.epoch !== start.epoch && start.epoch !== options.after?.epoch.toLowerCase())) {
          throw malformed("projected schema changed during WATCH setup. Re-read state before resuming");
        }
      }
      await verification?.close();
      resume?.signal.throwIfAborted();
      const receivesMessages = stream.serverInfo()?.features?.includes("messages") ?? false;
      const assignment = member === undefined ? undefined : parseSlotAssignment(reply);
      watch = new ChunkWatch(stream, () => stream[kWatchSibling](), table, start, mode, slot !== undefined, receivesMessages, assignment, floors, member?.moves);
      if (replicationDims !== undefined && resume === undefined &&
          (options.after === undefined || options.after.epoch.toLowerCase() === start.epoch)) {
        watch.bindReplicationDimensions(replicationDims);
      } else if (resume?.replicationDimensions?.epoch === start.epoch) {
        watch.replicationDimensions = resume.replicationDimensions;
      }
      if (layout !== undefined) {
        const schema = layout.schema, epoch = schema.epoch ?? start.epoch;
        // A name accepted by WATCH but missing in DESCRIBE was added between the two.
        const ids = inheritedIds ?? columnNames?.map((name) => {
          const index = schema.columns.findIndex((column) => column.name === name);
          if (index === -1) throw malformed(`projected column ${name} is unavailable; re-read state before resuming`);
          return layout.ids[index];
        });
        if (ids !== undefined) watch.projection = { epoch, names: columnNames!, ids };
        watch.rememberSchema(epoch, schema.version, {
          columns: projectedColumns(layout, ids), chunkColumns: schema.chunkColumns ?? [], dims: schema.dims ?? 2,
        });
      }
      for (const { frame, rebalance } of early) watch.receive(frame, rebalance);
      if (earlyFailure !== null) watch.fail(earlyFailure);
      return watch;
    } catch (error) {
      // A check of the setup says nothing once the stream has failed.
      const cause = (resume === undefined ? null : earlyFailure) ?? error;
      await Promise.all([stream.close(), closeDescriptions(), verification?.close()]);
      throw cause;
    } finally {
      resume?.signal.removeEventListener("abort", abort);
    }
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<ChunkWatchEvent> {
    return this;
  }

  next(): Promise<IteratorResult<ChunkWatchEvent>> {
    const next = this.nextTurn.then(() => this.readNext());
    this.nextTurn = next.then(() => {}, () => {});
    return next;
  }

  async return(): Promise<IteratorResult<ChunkWatchEvent>> {
    await this.close();
    return { done: true, value: undefined };
  }

  /**
   * Sends a slot ACK through the last returned change, chunks, progress or starting position.
   * Completion means written to the socket, not accepted or persisted.
   * The server validates ACK order; rejections are reported by next().
   * A member ACK fenced locally rejects with ChunkSlotRebalancedError.
   */
  ack(revision: bigint): Promise<void> {
    return this[kWatchAck](revision);
  }

  /** @internal */
  [kWatchAck](revision: bigint, applied?: () => void): Promise<void> {
    if (this.failure !== null) return Promise.reject(this.failure);
    if (this.rebalance !== null) return Promise.reject(new ChunkSlotRebalancedError(this.rebalance.position));
    if (this.closing || this.ended) return Promise.reject(new ChunkConnectionError("watch is closed", { phase: "request", command: "ACK" }));
    if (!this.slot) return Promise.reject(requestError("ACK requires a slot watch", "ACK"));
    if (typeof revision !== "bigint" || revision < 0n || revision > MAX_UINT64) {
      return Promise.reject(requestError("ACK needs a uint64 bigint revision", "ACK"));
    }
    if (this.available === null || revision > this.available) {
      return Promise.reject(requestError("ACK exceeds the last returned change, chunks, progress or starting position", "ACK"));
    }
    if (this.requestedAck === null || revision > this.requestedAck) this.requestedAck = revision;
    applied?.();
    return this.stream[kWatchAck](revision, this.slotAssignment?.generation).catch((error: Error) => {
      if (this.rebalance === null) this.fail(error); // This can end a member's assignment.
      if (this.rebalance !== null && error instanceof ChunkConnectionError) throw new ChunkSlotRebalancedError(this.rebalance.position);
      throw error;
    });
  }

  /** Replaces an ordinary watch's areas and returns the cut between the filters. */
  replaceAreas(areas: ChunkWatchAreas): Promise<ChunkPosition> {
    return this[kWatchArea](copyWatchAreas(areas));
  }

  /** @internal */
  async [kWatchArea](areas: ChunkWatchAreas, accepted?: (position: ChunkPosition) => void, reached?: () => void): Promise<ChunkPosition> {
    if (this.failure !== null) throw this.failure;
    if (this.closing || this.ended) throw new ChunkConnectionError("watch is closed", { phase: "request", command: "WATCH AREA" });
    if (this.slot) throw requestError("a slot watch keeps the areas of its slot", "WATCH AREA");
    if (this.mode !== "table") throw requestError("WATCH AREA requires an ordinary table watch", "WATCH AREA");
    const clause = filterClause(areas);
    if (clause === "") throw requestError("WATCH AREA needs at least one area", "WATCH AREA");
    if (!this.stream.serverInfo()?.features?.includes("watch_area_replace")) {
      throw requestError("the server does not support watch_area_replace", "WATCH AREA");
    }
    let cut: ChunkPosition | undefined;
    await this.stream[kWatchArea](`WATCH${clause}`, (reply) => {
      cut = parsePosition(reply, "WATCH");
      if ((accepted ?? reached) !== undefined && !this.closing && !this.ended) {
        accepted?.(cut);
        this.queuedAreaCuts += 1;
        // Runs when next() has returned every push of the old areas.
        this.receive(() => { this.queuedAreaCuts -= 1; reached?.(); });
      }
    }, reached !== undefined);
    return cut!;
  }

  /** @internal */
  [kWatchProjection](): WatchProjection | undefined { return this.projection; }

  /** @internal The stream's client. Its sibling reads from the same server. */
  [kWatchSession](): ChunkClient { return this.stream; }

  /**
   * Drains earlier pushes; for slots, UNWATCH persists accepted ACKs before OK.
   * Discards queued ACK rejections and those received while closing.
   * A member rebalance below a requested ACK rejects with ChunkSlotAckUnconfirmedError.
   */
  close(): Promise<void> {
    // The iterator can finish shutting down before a caller asks to confirm its ACK.
    return this.closePromise ??= this.finishClose(true).then(() => {
      if (this.rebalance !== null && this.requestedAck !== null && this.requestedAck > this.rebalance.position.revision) {
        throw new ChunkSlotAckUnconfirmedError(this.requestedAck, this.rebalance.position);
      }
    });
  }

  /** @internal Releases a failed stream before the resumable watch reattaches. */
  [kWatchCleanup](): Promise<void> {
    return this.finishClose(false);
  }

  private finishClose(confirmAck: boolean): Promise<void> {
    if (this.shutdownPromise !== null) return this.shutdownPromise;
    this.closing = true;
    this.queued.length = 0;
    this.queuedAreaCuts = 0;
    this.wake?.();
    this.stream[kWatchPause](false);
    this.shutdownPromise = (async () => {
      try {
        if (this.failure !== null) {
          if (this.closingStream !== undefined) throw this.failure;
          if (confirmAck && this.requestedAck !== null) {
            throw new ChunkConnectionError("UNWATCH could not confirm the slot acknowledgment", {
              phase: "response", command: "UNWATCH", cause: this.failure,
            });
          }
        } else if (!this.ended && this.rebalance === null) {
          const reply = await this.stream.execute("UNWATCH");
          if (reply.type !== "simple" || reply.value !== "OK") throw malformed("UNWATCH did not answer +OK");
        }
      } catch (error) {
        // The terminal position replaces UNWATCH as the confirmation when they race.
        if (this.closingStream !== undefined && this.failure !== null) throw this.failure;
        if (this.rebalance === null || !(error instanceof ChunkConnectionError)) throw error;
      } finally {
        this.ended = true;
        this.wake?.();
        await Promise.all([this.closingStream ?? this.stream.close(), this.description?.close()]);
      }
    })();
    return this.shutdownPromise;
  }

  private receive(push: PushReply | Error | (() => void), rebalance = false): void {
    if (this.ended || this.rebalance !== null) return;
    if (rebalance && typeof push !== "function" && !(push instanceof Error)) {
      try {
        if (this.slotAssignment === undefined || push.items.length < 3) throw malformed("unexpected or incomplete rebalance");
        const epoch = epochOf(push.items[1], "WATCH");
        if (epoch !== this.currentEpoch) throw malformed("rebalance changed its epoch");
        this.rebalance = { kind: "rebalance", position: { epoch, revision: unsigned(push.items[2], "revision") } };
      } catch (error) {
        if (!(error instanceof ChunkProtocolError)) throw error;
        if (this.closing) {
          this.failure ??= error;
          this.closingStream = this.stream.close();
        } else this.fail(error);
        return;
      }
      this.wake?.();
      if (this.closing) this.closingStream = this.stream.close();
      return;
    }
    if (this.closing) return;
    this.queued.push(push);
    // Leave subsequent frames in the reader/socket when the consumer is slow.
    if (this.queued.length >= 64) this.stream[kWatchPause](true);
    this.wake?.();
  }

  private fail(error: Error): void {
    if (this.ended || this.closing || this.rebalance !== null) return;
    // A quiet slot has no changes, so only the time shows that its connection worked.
    if (this.moves !== undefined && performance.now() - this.openedAt > STEADY_WATCH_MS) this.moves.idle = 0;
    if (this.moves !== undefined && this.failure === null && this.moves.idle < MAX_IDLE_MOVES && leaderLost(error)) {
      // The next leader assigns the partitions anew.
      this.moves.idle += 1;
      this.rebalance = { kind: "rebalance", position: { ...this.start } };
    } else this.failure ??= error;
    this.wake?.();
    // No automatic reconnect: the caller decides which position to resume after.
    void Promise.all([this.stream.close(), this.description?.close()]);
  }

  private async readNext(): Promise<IteratorResult<ChunkWatchEvent>> {
    while (true) {
      // When the server confirmed a replacement, the queue already contains
      // the old-filter prefix. Deliver it through the cut before reconnecting.
      if (this.failure !== null && this.queuedAreaCuts === 0) throw this.failure;
      if (this.closing || this.ended) return { done: true, value: undefined };
      const push = this.queued.shift();
      if (push !== undefined) {
        this.stream[kWatchPause](false);
        if (typeof push === "function") { push(); continue; }
        // A server-rejected ACK does not end a slot stream. It has no success
        // reply, so rejection is reported by next(), which may be called again.
        if (push instanceof Error) throw push;
        try {
          const value = await this.decode(push);
          if (this.closing || this.ended) return { done: true, value: undefined };
          if (value === null) continue;
          if (value.kind === "resync" && value.position.epoch !== this.currentEpoch) {
            if (this.slot) throw malformed("slot resync changed its epoch");
            this.currentEpoch = value.position.epoch;
            this.replicationDimensions = undefined;
            this.available = null;
          }
          if (value.kind === "change" || value.kind === "chunks" || value.kind === "progress") {
            if (this.moves !== undefined && value.kind !== "progress") this.moves.idle = 0;
            if (value.position.epoch !== this.currentEpoch) throw malformed("eligible event changed its epoch");
            if (this.available === null || value.position.revision > this.available) this.available = value.position.revision;
          }
          return { done: false, value };
        } catch (error) {
          if (this.closing) return { done: true, value: undefined };
          const failure = error instanceof Error ? error : new ChunkConnectionError(String(error), { phase: "protocol", command: "WATCH" });
          this.fail(failure);
          throw failure;
        }
      }
      if (this.rebalance !== null) {
        const value = this.rebalance;
        await this.finishClose(false);
        return { done: false, value: { kind: value.kind, position: { ...value.position } } };
      }
      await new Promise<void>((resolve) => { this.wake = resolve; });
      this.wake = null;
    }
  }

  private async decode(push: PushReply): Promise<ChunkWatchEvent | null> {
    const items = push.items;
    if (items.length === 0) throw malformed("missing kind");
    const kind = textOf(items[0], "kind", "WATCH");
    if (!isWatchPushKind(kind)) return null;
    if (kind === "schema") {
      if (items[1]?.type !== "map") throw malformed("missing schema map");
      const fields = mapOf(items[1], "WATCH");
      const field = (name: string): ChunkReply => fields.get(name) ?? (() => { throw malformed(`schema missing ${name}`); })();
      const position = { epoch: epochOf(field("epoch"), "WATCH"), revision: unsigned(field("revision"), "revision") };
      if (position.epoch !== this.currentEpoch) throw malformed("schema event changed its epoch");
      const version = schemaVersionOf(field("schema_version"), "WATCH");
      const dims = integerOf(field("dims"), "dims", "WATCH");
      if (version < 0 || (dims !== 2 && dims !== 3)) throw malformed("invalid schema version or dimensions");
      const columns = parseColumns(field("columns"), "WATCH");
      const chunkColumns = parseColumns(field("chunk_columns"), "WATCH", true);
      if (this.mode === "replication") {
        this.bindReplicationDimensions(dims);
        return { kind, position, version, dims, columns, chunkColumns,
          columnIds: columnIdsOf(field("columns")), chunkColumnIds: columnIdsOf(field("chunk_columns")),
          checks: checksOf(field("checks"), "WATCH"), step: replicationSteps(field("step")),
          ...(push.wire === undefined ? {} : { wire: push.wire }) };
      }
      this.bindProjectionSchema(position.epoch, field("columns"));
      this.rememberSchema(position.epoch, version, { columns: copyColumns(columns), chunkColumns: copyColumns(chunkColumns), dims });
      return { kind, position, version, dims, columns, chunkColumns };
    }
    if (items.length < 3) throw malformed("missing position");
    const position = { epoch: epochOf(items[1], "WATCH"), revision: unsigned(items[2], "revision") };
    if (kind === "replication" || kind === "collect" || kind === "compact") {
      if (this.mode !== "replication" || position.epoch !== this.currentEpoch) throw malformed("unexpected replication position");
      let dims = this.replicationDimensions?.dims;
      if (kind === "collect" && dims === undefined && items[3]?.type === "array" && items[3].items.length > 0) {
        dims = await this.describeReplicationDimensions();
      }
      const event = decodeReplication(kind, push, position, dims);
      if (event.kind === "replication" && dims === undefined && event.chunks.length > 0) {
        const firstDims = event.chunks[0].cz === undefined ? 2 : 3;
        if (event.chunks.some((chunk) => (chunk.cz === undefined ? 2 : 3) !== firstDims)) {
          throw malformed("replication commit mixes table dimensions");
        }
        this.bindReplicationDimensions(firstDims);
      }
      return event;
    }
    if ((kind === "change" || kind === "chunks" || kind === "progress") && position.epoch !== this.currentEpoch) {
      throw malformed("eligible event changed its epoch");
    }
    if (kind === "progress") return { kind, position, ...(push.wire === undefined ? {} : { wire: push.wire }) };
    if (kind === "resync") {
      if (items.length < 5) throw malformed("missing lineage");
      const parentEpoch = items[3].type === "null" ? null : epochOf(items[3], "WATCH");
      const forkRevision = items[4].type === "null" ? null : unsigned(items[4], "fork revision");
      if ((parentEpoch === null) !== (forkRevision === null)) throw malformed("partial lineage");
      return { kind, position, parentEpoch, forkRevision };
    }
    const nullableText = (reply: ChunkReply, name: string) => reply.type === "null" ? null : textOf(reply, name, "WATCH");
    const bytes = (reply: ChunkReply): Buffer | null => {
      if (reply.type === "null") return null;
      if (reply.type !== "bulk") throw malformed("tag/form is not bytes");
      return Buffer.from(reply.value);
    };
    const txn = (reply: ChunkReply) => reply.type === "null" ? null : unsigned(reply, "transaction id");
    if (kind === "catalog") {
      if (items.length < 7 || items[5].type !== "array") throw malformed("missing catalog fields");
      const events = items[5].items.map((item) => {
        const fields = mapOf(item, "WATCH");
        const required = (name: string) => fields.get(name) ?? (() => { throw malformed(`catalog missing ${name}`); })();
        const data = required("data");
        const kind = textOf(required("kind"), "catalog kind", "WATCH");
        const command = "WATCH CATALOG";
        const record = { kind, action: nullableText(required("action"), "action"), name: nullableText(required("name"), "name"),
          table: nullableText(required("table"), "table"), data: data.type === "null" ? null : data };
        if (data.type !== "map" || (kind !== "table" && kind !== "user" && kind !== "slot")) return record;
        const descriptor = mapOf(data, command);
        if (kind === "table") {
          const indexes = descriptor.get("indexes");
          const history = (key: string) => {
            const value = descriptor.get(key);
            if (value !== undefined && value.type !== "bulk") throw malformed(`${key} is not bytes`);
            return value?.value;
          };
          const tableSchema = descriptor.has("columns") ? parseDescribe(data, command).schema : undefined;
          const blockSchema = history("block_schema"), chunkSchema = history("chunk_schema");
          return { ...record,
            ...(indexes === undefined ? {} : { indexes: tableSchema?.indexes ?? indexesOf(indexes, command) }),
            ...(tableSchema === undefined ? {} : { tableSchema }),
            ...(blockSchema === undefined ? {} : { blockSchema }), ...(chunkSchema === undefined ? {} : { chunkSchema }) };
        }
        if (kind === "user" && descriptor.has("manages_users")) return { ...record, user: parseUser(data, command) };
        if (kind === "slot") {
          const owner = descriptor.get("owner"), filters = descriptor.get("filters");
          if (owner !== undefined && filters !== undefined) {
            return { ...record, slot: { owner: parseSlotOwner(owner, command), filters: parseSlotFilters(filters, command) } };
          }
        }
        return record;
      });
      if (this.mode === "catalog" && position.epoch !== this.currentEpoch) throw malformed("catalog event changed its epoch");
      const format = items[7];
      const markerReply = format?.type === "boolean" ? items[8] : format;
      if (this.mode === "catalog" && format !== undefined && format.type !== "boolean" && format.type !== "bulk" && format.type !== "simple") {
        throw malformed("invalid catalog whole flag or marker");
      }
      let marker: "snapshot" | "incomplete" | "delta" | undefined;
      if (markerReply !== undefined && this.mode === "catalog") {
        const value = textOf(markerReply, "catalog marker", "WATCH");
        if (value !== "snapshot" && value !== "incomplete" && value !== "delta") throw malformed("unknown catalog marker");
        if (format.type === "boolean" && format.value !== (value === "snapshot")) throw malformed("catalog whole flag disagrees with marker");
        marker = value;
      }
      return { kind, position, commitTimeMs: unsigned(items[3], "commit time"), user: nullableText(items[4], "user"), events,
        txn: txn(items[6]), ...(format?.type === "boolean" ? { whole: format.value } : {}),
        ...(marker === undefined ? {} : { marker }),
        ...(push.wire === undefined ? {} : { wire: push.wire }) };
    }
    if (this.mode !== "table") throw malformed("unexpected table change push");
    if (kind !== "change" && kind !== "chunks") throw malformed("unexpected table data push");
    const messageIndex = watchMessageIndex(kind)!;
    if (items.length < messageIndex || items[6].type !== "array") throw malformed("incorrect event length");
    const messages = this.receivesMessages && items[messageIndex] !== undefined ? messagesOf(items[messageIndex]) : undefined;
    // A cross-table transaction appends its tables after the messages.
    const txnTables = items[8].type === "null" || items[messageIndex + 1] === undefined ? undefined : transactionTables(items[messageIndex + 1]);
    const commitTimeMs = unsigned(items[3], "commit time");
    const user = nullableText(items[4], "user");
    const schemaVersion = schemaVersionOf(items[5], "WATCH");
    if (schemaVersion < 0) throw malformed("negative schema version");
    let schema = this.schemas.get(this.schemaKey(position.epoch, schemaVersion));
    if (schema === undefined) {
      const layout = await this.describe();
      const described = layout.schema;
      if (described.epoch !== undefined && described.epoch !== position.epoch) throw malformed("described schema changed its epoch");
      if (described.version !== schemaVersion) throw malformed(`schema version ${schemaVersion} is unavailable; re-read state before resuming`);
      if (this.projection !== undefined && this.projection.epoch !== position.epoch) {
        const ids = this.projection.names.map((name) => {
          const index = described.columns.findIndex((column) => column.name === name);
          if (index === -1) throw malformed(`projected column ${name} is unavailable in the new epoch`);
          return layout.ids[index];
        });
        this.projection = { ...this.projection, epoch: position.epoch, ids };
      }
      schema = { columns: projectedColumns(layout, this.projection?.ids), chunkColumns: described.chunkColumns ?? [], dims: described.dims ?? 2 };
      this.rememberSchema(position.epoch, schemaVersion, schema);
    }
    if (schema.dims !== 2 && schema.dims !== 3) throw malformed("unsupported dimensions");
    const dims = schema.dims;
    const row = (reply: ChunkReply, columns: ChunkColumn[]): ChunkRow | null => {
      if (reply.type === "null") return null;
      if (reply.type !== "array" || reply.items.length < columns.length) throw malformed("row does not match its schema");
      return Object.fromEntries(columns.map((column, index) => [column.name, valueFromReply(column, reply.items[index])]));
    };
    const chunkCoordinate = (reply: ChunkReply): bigint => int64Of(reply, "chunk coordinate", "WATCH");
    if (kind === "chunks") {
      const chunks = items[6].items.map((item) => {
        if (item.type !== "array" || item.items.length < dims + 2) throw malformed("invalid chunk entry");
        return { cx: chunkCoordinate(item.items[0]), cy: chunkCoordinate(item.items[1]),
          ...(dims === 3 ? { cz: chunkCoordinate(item.items[2]) } : {}),
          version: unsigned(item.items[dims], "chunk version"), form: bytes(item.items[dims + 1]) };
      });
      const event: ChunkChunksEvent = { kind, position, commitTimeMs, user, schemaVersion, chunks, tag: bytes(items[7]), txn: txn(items[8]) };
      if (messages !== undefined) event.messages = messages;
      if (txnTables !== undefined) event.txnTables = txnTables;
      return event;
    }
    const blocks = items[6].items.map((block) => {
      if (block.type !== "array" || block.items.length < dims + 2) throw malformed("invalid block entry");
      return { x: coordinate(block.items[0]), y: coordinate(block.items[1]),
        ...(dims === 3 ? { z: coordinate(block.items[2]) } : {}), before: row(block.items[dims], schema.columns), after: row(block.items[dims + 1], schema.columns) };
    });
    if (items[9].type !== "array") throw malformed("chunk changes is not an array");
    const chunkChanges = items[9].items.map((entry) => {
      if (entry.type !== "array" || entry.items.length < dims + 2) throw malformed("invalid chunk change");
      return { cx: chunkCoordinate(entry.items[0]), cy: chunkCoordinate(entry.items[1]),
        ...(dims === 3 ? { cz: chunkCoordinate(entry.items[2]) } : {}),
        before: row(entry.items[dims], schema.chunkColumns), after: row(entry.items[dims + 1], schema.chunkColumns) };
    });
    const event: ChunkChangeEvent = { kind, position, commitTimeMs, user, schemaVersion, blocks, tag: bytes(items[7]), txn: txn(items[8]), chunkChanges };
    if (messages !== undefined) event.messages = messages;
    if (txnTables !== undefined) event.txnTables = txnTables;
    return event;
  }

  private schemaKey(epoch: string, version: ChunkSchemaVersion): string {
    return epoch + ":" + version;
  }

  private rememberSchema(epoch: string, version: ChunkSchemaVersion, schema: WatchSchema): void {
    const key = this.schemaKey(epoch, version);
    this.schemas.delete(key);
    this.schemas.set(key, schema);
    // A miss must still match the exact epoch and version via DESCRIBE.
    if (this.schemas.size > SCHEMA_HISTORY) this.schemas.delete(this.schemas.keys().next().value!);
  }

  private bindProjectionSchema(epoch: string, columns: ChunkReply): void {
    if (this.projection === undefined || this.projection.epoch === epoch) return;
    // parseColumns has validated each ID; a new epoch owns its own projection.
    this.projection = { ...this.projection, epoch, ids: columnIdsOf(columns) };
  }

  private async describe(): Promise<TableLayout> {
    const client = this.createClient();
    this.description = client;
    try {
      return parseDescribe(await client.execute(`DESCRIBE ${checkName(this.table, "a table name")}`));
    } finally {
      await client.close();
      if (this.description === client) this.description = null;
    }
  }
}
