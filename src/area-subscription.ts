import timers from "node:timers/promises";
import type { ChunkClient } from "./client.js";
import { areaBoxes, areaKey, AreaState, comparePoints, type AreaBox, type AreaForm, type AreaPage, type AreaPoint } from "./area-state.js";
import { kScanForms } from "./chunk-scan.js";
import { ChunkAreaCacheError, ChunkConnectionError, ChunkInvalidArgumentError, ChunkProtocolError, ChunkResyncRequiredError, ChunkSchemaMismatchError, ChunkServerError, isTransportError } from "./errors.js";
import { reconnectPolicy, shouldReconnect, type ReconnectPolicy } from "./resumable-watch.js";
import type { TableLayout } from "./schema.js";
import { decodeSectionedChunk } from "./sectioned-chunk.js";
import type { ChunkAreaChange, ChunkAreaCoord, ChunkAreaEvent, ChunkAreaResetEvent, ChunkAreaSubscriptionOptions, ChunkAxis, ChunkChunksEvent, ChunkPosition, ChunkState, ChunkWatchAreas, ChunkWatchEvent } from "./types.js";
import { checkInt64Coordinate, requestError, StaleSchemaError } from "./values.js";
import { ChunkWatch, copyWatchAreas, filterClause, kWatchArea, kWatchCleanup, kWatchPeer, kWatchProjection, kWatchSession, kWatchSibling } from "./watch.js";

const COMMAND = "SUBSCRIBE AREA";
const DEFAULT_CACHE_BYTES = 256 * 1024 * 1024;
const DEFAULT_PAGE_SIZE = 256;
const MAX_PAGE_SIZE = 1024;
// Keep the connection that reads pages for the next move, but not for long.
const READER_IDLE_MS = 5000;
const NEEDED_FEATURES = ["scan_area", "watch_area_replace", "feed_progress"];

interface Target { areas: ChunkWatchAreas; clause: string; boxes: AreaBox[] }
interface Decoding { layout: TableLayout; indexes: readonly number[] }
interface LoadedPage extends AreaPage { decoding: Decoding }
type Message = () => ChunkAreaEvent | null;

/** The page comes from another table epoch or another server than the watch. */
class SourceChangedError extends ChunkProtocolError {}

/** A chunk of an area subscription at one version. */
export class ChunkAreaChunk implements ChunkAreaCoord {
  readonly cx: bigint;
  readonly cy: bigint;
  readonly cz?: bigint;
  private readonly decoding: Decoding;

  /** @internal */
  constructor(point: AreaPoint, dims: 2 | 3, readonly version: bigint, readonly form: Buffer, decoding: Decoding) {
    [this.cx, this.cy] = point;
    if (dims === 3) this.cz = point[2];
    this.decoding = decoding;
  }

  /** The blocks and chunk columns. Each call decodes the form again. */
  decode(): ChunkState {
    return decodeSectionedChunk(this.decoding.layout, this.form, this.decoding.indexes);
  }
}

function targetOf(areas: ChunkWatchAreas): Target & { dims: 2 | 3 } {
  const copy = copyWatchAreas(areas), clause = filterClause(copy);
  if (clause === "") throw requestError("a subscription needs an area", COMMAND);
  return { areas: copy, clause, ...areaBoxes(copy) };
}

function integerOption(value: number | undefined, fallback: number, max: number, name: string): number {
  const chosen = value ?? fallback;
  if (!Number.isSafeInteger(chosen) || chosen < 1 || chosen > max) throw requestError(`${name} must be an integer from 1 to ${max}`, COMMAND);
  return chosen;
}

function scanBox({ first, last }: AreaBox, dims: 2 | 3) {
  const flat = { cx0: first[0], cy0: first[1], cx1: last[0], cy1: last[1] };
  return dims === 2 ? flat : { ...flat, cz0: first[2], cz1: last[2] };
}

function done(): IteratorResult<ChunkAreaEvent> { return { done: true, value: undefined }; }

/**
 * The chunks of an area and their later changes. The cache holds the state
 * after the last event that next() returned. Read the events to keep it
 * current: the subscription works while next() waits.
 */
export class ChunkAreaSubscription implements AsyncIterableIterator<ChunkAreaEvent> {
  private readonly stop = new AbortController();
  private nextTurn: Promise<void> = Promise.resolve();
  private closePromise: Promise<void> | null = null;
  private failure?: { error: unknown };
  private readonly inbox: Message[] = [];
  private wake: (() => void) | null = null;

  // One attachment of the watch. Results of tasks from an earlier one are ignored.
  private session = new AbortController();
  private watch: ChunkWatch | null = null;
  private released: Promise<void> = Promise.resolve();
  private receiving = false;
  // A new target is on its way to the server: with WATCH AREA or a new watch.
  private moving = false;
  private attaching = false;
  // A second event of the same step. It changes the cache when it is returned.
  private followUp?: () => ChunkAreaEvent | null;
  // Identifies the page being read. A reset or an overflow starts another one.
  private page: object | null = null;
  private reader: ChunkClient | null = null;
  private readerTimer?: NodeJS.Timeout;

  private source = "";
  private epoch = "";
  private decoding?: Decoding;
  private names?: readonly string[];
  private projection: ReturnType<ChunkWatch[typeof kWatchProjection]>;
  private state: AreaState;
  private readonly cached = new Map<string, ChunkAreaChunk>();
  // The caller holds chunks from this state, so a reset must be reported.
  private exposed = false;
  private target: Target;
  private wanted?: Target;

  // Set after a loss that the feed cannot continue from.
  private restart?: ChunkAreaResetEvent["reason"];
  private loss: unknown;
  private attempts = 0;
  private restarts = 0;
  private overflows = 0;

  private constructor(
    private readonly factory: () => () => ChunkClient,
    private readonly table: string,
    private readonly dims: 2 | 3,
    target: Target,
    private readonly columns: readonly string[] | undefined,
    private readonly policy: ReconnectPolicy,
    private readonly maxCacheBytes: number,
    private readonly pageSize: number,
    private readonly describeOnStream: boolean,
  ) {
    this.target = target;
    this.state = new AreaState(target.boxes, 0n);
  }

  /** @internal */
  static async open(factory: () => () => ChunkClient, table: string, options: ChunkAreaSubscriptionOptions, describeOnStream: boolean): Promise<ChunkAreaSubscription> {
    const { dims, ...target } = targetOf(options);
    const subscription = new ChunkAreaSubscription(factory, table, dims, target, options.columns?.slice(), reconnectPolicy(options),
      integerOption(options.maxCacheBytes, DEFAULT_CACHE_BYTES, Number.MAX_SAFE_INTEGER, "maxCacheBytes"),
      integerOption(options.pageSize, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, "pageSize"), describeOnStream);
    const { signal } = options;
    signal?.throwIfAborted();
    // An unfinished subscription ends at once, without the reply to UNWATCH.
    const abandon = () => {
      subscription.stop.abort();
      void subscription.watch?.[kWatchSession]().close();
      subscription.wake?.();
    };
    signal?.addEventListener("abort", abandon, { once: true });
    try {
      const watch = await subscription.openWatch(target);
      const features = watch[kWatchSession]().serverInfo()?.features ?? [];
      const missing = NEEDED_FEATURES.find((name) => !features.includes(name));
      subscription.attach(watch, target, undefined);
      if (missing !== undefined) throw requestError(`the server does not support ${missing}`, COMMAND);
      while (!subscription.complete) {
        await subscription.step();
        signal?.throwIfAborted();
      }
      subscription.exposed = true;
      return subscription;
    } catch (error) {
      abandon();
      await subscription.close();
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener("abort", abandon);
    }
  }

  /** The areas that the cached chunks belong to. */
  get areas(): ChunkWatchAreas { return copyWatchAreas(this.target.areas); }

  /** The table epoch and the last revision that the feed passed. */
  get position(): ChunkPosition { return { epoch: this.epoch, revision: this.state.revision }; }

  /** False while chunks of the area remain to be loaded. */
  get complete(): boolean { return this.watch !== null && this.state.complete; }

  /**
   * True when the cached chunks equal the area on the server at `position`.
   * Loaded chunks can be newer than the feed. The value is then false until
   * the feed passes them, which a progress event reports.
   */
  get consistent(): boolean { return this.watch !== null && this.state.consistent; }

  /** The number of cached chunks. */
  get size(): number { return this.cached.size; }

  /** The bytes that count toward `maxCacheBytes`. */
  get cacheBytes(): number { return this.state.bytes + this.state.waitingBytes; }

  /** The cached chunk, or undefined if it has no data or is not loaded. */
  get(cx: ChunkAxis, cy: ChunkAxis, cz?: ChunkAxis): ChunkAreaChunk | undefined {
    if ((cz !== undefined) !== (this.dims === 3)) throw requestError(`this subscription takes ${this.dims} chunk coordinates`, COMMAND);
    return this.cached.get(areaKey([checkInt64Coordinate(cx, "cx"), checkInt64Coordinate(cy, "cy"), cz === undefined ? 0n : checkInt64Coordinate(cz, "cz")]));
  }

  /** The cached chunks, in no particular order. */
  chunks(): IterableIterator<ChunkAreaChunk> { return this.cached.values(); }

  /**
   * Moves the subscription to new areas. The call returns at once. A `move`
   * event then lists the chunks that left, and `load` events bring the new
   * ones. Chunks inside both areas stay. Only the last of several calls counts,
   * and a move to the current areas changes nothing.
   */
  move(areas: ChunkWatchAreas): void {
    if (this.stop.signal.aborted) throw new ChunkConnectionError("subscription is closed", { phase: "request", command: COMMAND });
    if (this.failure !== undefined) throw this.failure.error;
    const { dims, ...target } = targetOf(areas);
    if (dims !== this.dims) throw requestError(`this subscription takes areas of ${this.dims} dimensions`, COMMAND);
    // A call for the current areas only takes back an earlier one, unless that
    // one is on its way to the server.
    this.wanted = !this.moving && !this.attaching && target.clause === this.target.clause ? undefined : target;
    this.post(this.session, () => null);
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<ChunkAreaEvent> { return this; }

  next(): Promise<IteratorResult<ChunkAreaEvent>> {
    const next = this.nextTurn.then(() => this.readNext());
    this.nextTurn = next.then(() => {}, () => {});
    return next;
  }

  async return(): Promise<IteratorResult<ChunkAreaEvent>> {
    await this.close();
    return done();
  }

  /** Ends the subscription and closes its connections. The cached chunks stay readable. */
  close(): Promise<void> {
    return this.closePromise ??= (async () => {
      this.stop.abort();
      this.detach();
      this.wake?.();
      await Promise.all([this.nextTurn, this.released]);
    })();
  }

  private async readNext(): Promise<IteratorResult<ChunkAreaEvent>> {
    const { signal } = this.stop;
    while (!signal.aborted) {
      if (this.failure !== undefined) throw this.failure.error;
      try {
        const event = await this.step();
        if (event !== null && !signal.aborted) return { done: false, value: event };
      } catch (error) {
        if (signal.aborted) break;
        this.failure = { error };
        this.detach();
        throw error;
      }
    }
    return done();
  }

  // Starts what can run and handles one result, so that the caller sees
  // every state between two events.
  private async step(): Promise<ChunkAreaEvent | null> {
    const { followUp } = this;
    if (followUp !== undefined) {
      this.followUp = undefined;
      return followUp();
    }
    if (this.watch === null) return this.reattach();
    this.receive(this.watch);
    this.requestMove(this.watch);
    this.readPage();
    while (this.inbox.length === 0 && !this.stop.signal.aborted) {
      await new Promise<void>((resolve) => { this.wake = resolve; });
      this.wake = null;
    }
    return this.inbox.shift()?.() ?? null;
  }

  private post(session: AbortController, message: Message): void {
    this.inbox.push(() => session === this.session ? message() : null);
    this.wake?.();
  }

  // Posts the result of a task to the attachment that started it.
  private run<T>(task: Promise<T>, handle: (value: T) => ChunkAreaEvent | null, failed: (error: unknown) => ChunkAreaEvent | null): void {
    const session = this.session;
    task.then((value) => this.post(session, () => handle(value)), (error: unknown) => this.post(session, () => failed(error)));
  }

  private receive(watch: ChunkWatch): void {
    if (this.receiving) return;
    this.receiving = true;
    this.run(watch.next(), (result) => {
      this.receiving = false;
      if (result.done) return this.lost(new ChunkConnectionError("the watch ended", { phase: "response", command: "WATCH" }));
      return this.handleEvent(result.value);
    }, (error) => this.lost(error));
  }

  private handleEvent(event: ChunkWatchEvent): ChunkAreaEvent | null {
    this.attempts = 0;
    if (event.kind === "resync") {
      return this.reset(event.position.epoch === this.epoch ? "resync" : "epoch", event.position);
    }
    if (event.kind === "schema") {
      if (this.names !== undefined) this.names = event.columns.map(({ name }) => name);
      // A page can be ahead of the feed and already follow this version.
      if (this.decoding !== undefined && BigInt(this.decoding.layout.schema.version) === BigInt(event.version)) return this.passed(event.position.revision);
      return this.reset("schema", event.position);
    }
    if (event.kind === "progress") {
      const moved = event.position.revision > this.state.revision;
      return this.passed(event.position.revision) ?? (moved ? this.progress() : null);
    }
    return event.kind === "chunks" ? this.handleChunks(event) : null;
  }

  private handleChunks(event: ChunkChunksEvent): ChunkAreaEvent | null {
    const consistent = this.consistent;
    const pushes = event.chunks.map(({ cx, cy, cz, version, form }) => ({ point: [cx, cy, cz ?? 0n] as const, version, form }));
    const changed = this.state.push(event.position.revision, pushes);
    if (changed.some(({ form }) => form !== null) && BigInt(this.decoding!.layout.schema.version) !== BigInt(event.schemaVersion)) {
      return this.lost(new ChunkProtocolError("a chunk follows another schema version than the loaded area", { phase: "protocol", command: "WATCH" }));
    }
    const chunks = changed.map(({ point, version, form }): ChunkAreaChange => {
      const chunk = form === null ? null : this.keep({ point, version, form });
      if (form === null) this.cached.delete(areaKey(point));
      return { ...this.coord(point), version, chunk };
    });
    this.checkCache();
    if (this.state.bytes + this.state.waitingBytes > this.maxCacheBytes) {
      // Too many changes arrived during this page. A new page includes them.
      this.overflows += 1;
      if (this.overflows > this.policy.attempts) throw new ChunkAreaCacheError(this.cacheBytes, this.maxCacheBytes);
      this.state.cancel();
      this.page = null;
    }
    if (chunks.length === 0) return !consistent && this.consistent ? this.progress() : null;
    const { commitTimeMs, user, tag, txn } = event;
    return { kind: "change", position: this.position, commitTimeMs, user, tag, txn, chunks };
  }

  private passed(revision: bigint): ChunkAreaEvent | null {
    const consistent = this.consistent;
    this.state.advance(revision);
    return !consistent && this.consistent ? this.progress() : null;
  }

  private progress(): ChunkAreaEvent { return { kind: "progress", position: this.position }; }

  // Drops every chunk and loads the area again from the open watch.
  private reset(reason: ChunkAreaResetEvent["reason"], position: ChunkPosition): ChunkAreaEvent | null {
    if (position.epoch !== this.epoch) this.names = this.columns;
    this.epoch = position.epoch;
    this.state = new AreaState(this.target.boxes, position.revision);
    this.cached.clear();
    this.page = null;
    this.decoding = undefined;
    this.reader?.clearSchemaCache();
    const exposed = this.exposed;
    this.exposed = false;
    return exposed ? { kind: "reset", position: this.position, reason } : null;
  }

  private requestMove(watch: ChunkWatch): void {
    const target = this.wanted;
    if (target === undefined || this.moving) return;
    this.moving = true;
    const { session } = this;
    // The move happens at its place in the stream. Every push before it is of
    // the old areas, and a push after it says nothing about chunks that left.
    const reached = () => this.post(session, () => {
      this.moving = false;
      return this.moved(target);
    });
    this.run(this.retry(session.signal, () => watch[kWatchArea](target.areas, undefined, reached), () => false),
      () => null, (error) => this.lost(error));
  }

  // The watch covers the new areas before any of their pages is read.
  private moved(target: Target): ChunkAreaEvent {
    if (this.wanted?.clause === target.clause) this.wanted = undefined;
    this.target = target;
    const released = this.state.move(target.boxes);
    for (const point of released) this.cached.delete(areaKey(point));
    this.exposed = true;
    return { kind: "move", position: this.position, areas: copyWatchAreas(target.areas), released: released.map((point) => this.coord(point)) };
  }

  private readPage(): void {
    if (this.page !== null) return;
    const request = this.state.next();
    if (request === undefined) return;
    const page = {};
    this.page = page;
    clearTimeout(this.readerTimer);
    const { signal } = this.session;
    const floor = this.state.revision;
    this.run(this.retry(signal, () => this.load(request.box, request.after, floor), (error) => this.canRereadPage(error)), (loaded) => {
      if (page !== this.page) return null;
      this.page = null;
      return this.loaded(loaded);
    }, (error) => {
      if (page !== this.page) return null;
      if (error instanceof SourceChangedError) return this.lost(error);
      throw error;
    });
  }

  private loaded(page: LoadedPage): ChunkAreaEvent | null {
    this.attempts = 0;
    this.overflows = 0;
    if (this.decoding !== undefined && this.decoding.layout.schema.version !== page.decoding.layout.schema.version && this.cached.size !== 0) {
      // The table changed between two pages. Its schema event is on the way.
      return this.reset("schema", this.position);
    }
    this.decoding = page.decoding;
    if (this.names !== undefined && this.projection?.epoch !== this.epoch) {
      this.projection = { epoch: this.epoch, names: this.names, ids: page.decoding.indexes.map((index) => page.decoding.layout.ids[index]) };
    }
    const chunks = this.state.finish(page).map((form) => this.keep(form));
    this.checkCache();
    if (this.state.complete) {
      this.restarts = 0;
      this.readerTimer = setTimeout(() => this.closeReader(), READER_IDLE_MS);
      this.readerTimer.unref();
    }
    if (chunks.length === 0 && !this.state.complete) return null;
    this.exposed = true;
    return { kind: "load", position: this.position, chunks, complete: this.state.complete };
  }

  // Reads one page and then what changed since its position. The second scan
  // gives the versions of chunks that the page does not list because they are
  // empty, so an older push cannot bring them back.
  private async load(box: AreaBox, after: AreaPoint | undefined, floor: bigint): Promise<LoadedPage> {
    const area = scanBox(box, this.dims), names = this.names;
    const { page, layout } = await this.scan({ table: this.table, area, limit: this.pageSize, withData: true, columns: names }, after);
    if (page.position === null) throw requestError("a read-only server has no position for its pages; subscribe on the writer", COMMAND);
    if (page.epoch !== this.epoch || page.position < floor) {
      throw new SourceChangedError("the page and the watch come from different tables or servers. Connect to one server directly", { phase: "protocol", command: "SCAN CHUNKS" });
    }
    const forms = page.chunks.map(({ cx, cy, cz, version, form }): AreaForm => ({ point: [cx, cy, cz], version, form: form! }));
    const last = page.more ? forms.at(-1)!.point : undefined;
    let through = page.position;
    for (const { version } of forms) if (version > through) through = version;
    const changed = new Map<string, bigint>();
    for (let from = after; ;) {
      const { page: later } = await this.scan({ table: this.table, area, since: page.position, limit: MAX_PAGE_SIZE }, from);
      if (later.epoch !== page.epoch) throw new SourceChangedError("the table was replaced while its area was loading", { phase: "protocol", command: "SCAN CHUNKS" });
      for (const { cx, cy, cz, version } of later.chunks) {
        from = [cx, cy, cz];
        if (last !== undefined && comparePoints(from, last) > 0) break;
        changed.set(areaKey(from), version);
        if (version > through) through = version;
      }
      if (!later.more || last !== undefined && comparePoints(from!, last) >= 0) break;
    }
    return { forms, last, position: page.position, changed, through, decoding: this.decodingOf(layout, names) };
  }

  // The columns of the watch by ID: a renamed column keeps its place.
  private decodingOf(layout: TableLayout, names: readonly string[] | undefined): Decoding {
    const { columns, epoch } = layout.schema;
    if (names === undefined) return { layout, indexes: columns.map((_, index) => index) };
    const byName = names.map((name) => columns.findIndex((column) => column.name === name));
    const ids = this.projection !== undefined && this.projection.epoch === epoch ? this.projection.ids : byName.map((index) => layout.ids[index]);
    if (ids.some((id, at) => layout.ids[byName[at]] !== id)) {
      throw new StaleSchemaError("the projected columns were renamed", { phase: "protocol", command: "SCAN CHUNKS" });
    }
    return { layout, indexes: byName };
  }

  private canRereadPage(error: unknown): boolean {
    if (error instanceof SourceChangedError) return false;
    if (isTransportError(error)) {
      this.closeReader();
      return shouldReconnect(error, false);
    }
    if (this.names !== undefined && (error instanceof ChunkInvalidArgumentError || error instanceof ChunkSchemaMismatchError)) {
      // A projected column was renamed. The schema event brings its new name.
      this.reader?.clearSchemaCache();
      return true;
    }
    // Tombstones were compacted after the page, or the schema changed under it.
    // Malformed replies and unknown columns come back and end the attempts.
    return error instanceof ChunkResyncRequiredError || error instanceof ChunkProtocolError;
  }

  // Reads from the server of the watch: positions of two servers do not
  // compare. The check follows the reply, since a client can reconnect.
  private async scan(options: Parameters<ChunkClient[typeof kScanForms]>[0], after: AreaPoint | undefined) {
    const reader = this.reader ??= this.watch![kWatchSession]()[kWatchSibling]();
    const result = await reader[kScanForms](options, this.dims, after?.slice(0, this.dims));
    const peer = reader[kWatchPeer]();
    if (peer === undefined) throw new ChunkConnectionError("connection closed after a page", { phase: "response", command: "SCAN CHUNKS" });
    if (peer !== this.source) {
      throw new SourceChangedError("the server of the watch was replaced. Its pages cannot be compared with the feed", { phase: "protocol", command: "SCAN CHUNKS" });
    }
    return result;
  }

  private closeReader(): void {
    clearTimeout(this.readerTimer);
    const reader = this.reader;
    this.reader = null;
    void reader?.close();
  }

  // Repeats a statement that the server refused for now, with the delays of a reconnect.
  private async retry<T>(signal: AbortSignal, run: () => Promise<T>, repeatable: (error: unknown) => boolean): Promise<T> {
    let delay = this.policy.initialMs;
    for (let attempt = 0; ; attempt += 1) {
      signal.throwIfAborted();
      try {
        return await run();
      } catch (error) {
        const refused = error instanceof ChunkServerError && error.retryClass === "backoff";
        const pause = Math.max(delay, refused ? Number(error.retryAfterMs ?? 0n) : 0);
        if (signal.aborted || attempt === this.policy.attempts || pause > this.policy.maxMs || !(refused || repeatable(error))) throw error;
        await timers.setTimeout(pause, undefined, { signal });
        delay = Math.min(delay * 2, this.policy.maxMs);
      }
    }
  }

  private lost(error: unknown): ChunkAreaEvent | null {
    this.noteLoss(error, true);
    this.detach();
    return null;
  }

  // Throws an error that another attachment cannot repair.
  private noteLoss(error: unknown, attached: boolean): void {
    if (error instanceof ChunkProtocolError && error.phase === "protocol") {
      // The stream or its pages cannot be continued. Attach without a position.
      if (this.restarts === this.policy.attempts) throw error;
      this.restarts += 1;
      this.restart = "resync";
    } else if (!shouldReconnect(error, attached)) throw error;
    this.loss = error;
  }

  private detach(): void {
    this.session.abort();
    this.session = new AbortController();
    this.receiving = this.moving = false;
    this.page = null;
    this.state.cancel();
    this.closeReader();
    const watch = this.watch;
    if (watch === null) return;
    this.watch = null;
    this.projection = watch[kWatchProjection]();
    // Every result of the old stream is already ignored, its errors included.
    this.released = watch[kWatchCleanup]().catch(() => {});
  }

  private async reattach(): Promise<ChunkAreaEvent | null> {
    const { signal } = this.stop;
    await this.released;
    const hint = this.loss instanceof ChunkServerError ? Number(this.loss.retryAfterMs ?? 0n) : 0;
    if (this.attempts === this.policy.attempts || hint > this.policy.maxMs) throw this.loss;
    const delay = Math.min(this.policy.initialMs * 2 ** this.attempts, this.policy.maxMs);
    await timers.setTimeout(Math.max(delay, hint), undefined, { signal });
    this.attempts += 1;
    const target = this.wanted ?? this.target;
    const after = this.restart === undefined ? this.position : undefined;
    let watch: ChunkWatch;
    this.attaching = true;
    try {
      watch = await this.openWatch(target, after);
    } catch (error) {
      this.noteLoss(error, false);
      return null;
    } finally {
      this.attaching = false;
    }
    if (signal.aborted) {
      await watch.close();
      return null;
    }
    return this.attach(watch, target, after);
  }

  private openWatch(target: Target, after?: ChunkPosition): Promise<ChunkWatch> {
    return ChunkWatch.open(this.factory(), this.table, { ...target.areas, columns: this.columns, chunks: true, after },
      { signal: this.stop.signal, projection: this.projection }, "table", this.describeOnStream);
  }

  // Continues the state when the new stream follows it without a gap: the
  // same server, the same epoch and the position of the last event.
  private attach(watch: ChunkWatch, target: Target, after: ChunkPosition | undefined): ChunkAreaEvent | null {
    this.watch = watch;
    this.projection = watch[kWatchProjection]();
    if (this.projection !== undefined) this.names = this.projection.names;
    const source = watch[kWatchSession]()[kWatchPeer]() ?? this.source;
    const sameSource = source === this.source;
    this.source = source;
    if (after !== undefined && !sameSource) {
      // The position belongs to the previous server. Watch this one from its own.
      if (this.restarts === this.policy.attempts) throw this.loss;
      this.restarts += 1;
      this.attempts = 0;
      this.restart = "server";
      this.detach();
      return null;
    }
    const restart = this.restart;
    this.restart = undefined;
    const moved = target.clause === this.target.clause ? null : this.moved(target);
    if (this.wanted?.clause === this.target.clause) this.wanted = undefined;
    if (after !== undefined && watch.start.epoch === after.epoch) return moved;
    const reason = !sameSource || restart === "server" ? "server" : watch.start.epoch !== this.epoch ? "epoch" : restart ?? "resync";
    const { names } = this;
    const reset = () => {
      const event = this.reset(reason, watch.start);
      this.names = names;
      return event;
    };
    if (moved === null) return reset();
    // The caller hears of the move first, with the chunks that left.
    this.followUp = reset;
    return moved;
  }

  private keep(form: AreaForm): ChunkAreaChunk {
    const chunk = new ChunkAreaChunk(form.point, this.dims, form.version, form.form, this.decoding!);
    this.cached.set(areaKey(form.point), chunk);
    return chunk;
  }

  private coord([cx, cy, cz]: AreaPoint): ChunkAreaCoord { return this.dims === 3 ? { cx, cy, cz } : { cx, cy }; }

  private checkCache(): void {
    if (this.state.bytes > this.maxCacheBytes) throw new ChunkAreaCacheError(this.state.bytes, this.maxCacheBytes);
  }
}
