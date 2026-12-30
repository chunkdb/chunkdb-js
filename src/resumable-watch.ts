import timers from "node:timers/promises";
import type { ChunkClient } from "./client.js";
import { ChunkConnectionError, ChunkInternalError, ChunkOutcomeUnknownError, ChunkServerError, ChunkSlotBusyError, ChunkTimeoutError, ChunkTlsError } from "./errors.js";
import { refusedByLeader } from "./managed-group.js";
import type { ChunkPosition, ChunkReplicationWatchOptions, ChunkResumableWatchOptions, ChunkResumableWatchPositionOptions, ChunkWatchAreas, ChunkWatchEvent, ChunkWatchOptions } from "./types.js";
import { requestError } from "./values.js";
import { ChunkWatch, copyWatchAreas, kWatchAck, kWatchArea, kWatchCleanup, kWatchProjection, kWatchReplicationDimensions, kWatchSession, kWatchSlotFloors, STEADY_WATCH_MS } from "./watch.js";

export interface ReconnectPolicy { attempts: number; initialMs: number; maxMs: number }
type ResumableMode = "table" | "catalog" | "replication";

export function reconnectPolicy(options: ChunkResumableWatchPositionOptions): ReconnectPolicy {
  const attempts = options.maxReconnectAttempts ?? 8;
  const initialMs = options.initialReconnectDelayMs ?? 50;
  const maxMs = options.maxReconnectDelayMs ?? 2000;
  if (!Number.isSafeInteger(attempts) || attempts < 0 || !Number.isSafeInteger(initialMs) || initialMs < 1 ||
    !Number.isSafeInteger(maxMs) || maxMs < initialMs || maxMs > 0x7fff_ffff) {
    throw requestError("WATCH reconnect needs a nonnegative attempt limit and positive ordered delays in milliseconds", "WATCH");
  }
  return { attempts, initialMs, maxMs };
}


/** `moves` marks a slot in a managed group, which the next leader delivers too. */
export function shouldReconnect(error: unknown, attached: boolean, moves = false): boolean {
  if (connectionLost(error)) return true;
  // The first owner of a slot is an entry of the log. Asking again for the same watch changes nothing else.
  if (moves && (refusedByLeader(error) || !attached && error instanceof ChunkOutcomeUnknownError && error.stage === "replication_quorum")) return true;
  if (attached) return error instanceof ChunkInternalError && error.command === "WATCH";
  return error instanceof ChunkServerError && (error.retryClass === "backoff" || error instanceof ChunkSlotBusyError);
}

/** Joins a slot group again on the leader of a managed group until `limitMs` is over. That also ends an attempt that hangs. */
export async function untilMoved(join: (signal: AbortSignal) => Promise<ChunkWatch>, idle: number, limitMs: number, signal?: AbortSignal): Promise<ChunkWatch> {
  const deadline = performance.now() + limitMs;
  const pause = (attempt: number) => Math.min(50 * 2 ** attempt, 2000);
  if (idle > 1) await timers.setTimeout(pause(idle - 2), undefined, { signal });
  let last: unknown;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    let joined: ChunkWatch;
    const over = new AbortController();
    const abort = () => { over.abort(); };
    const timer = setTimeout(abort, Math.max(deadline - performance.now(), 0));
    signal?.addEventListener("abort", abort, { once: true });
    try {
      joined = await join(over.signal);
    } catch (error) {
      signal?.throwIfAborted();
      // An attempt that was cut short says less than the one before.
      if (over.signal.aborted) {
        throw last ?? new ChunkTimeoutError(`no leader delivered the slot within ${limitMs}ms`, { phase: "timeout", command: "WATCH", cause: error });
      }
      if (!shouldReconnect(error, false, true)) throw error;
      last = error;
      const retryAfter = error instanceof ChunkServerError ? Number(error.retryAfterMs ?? 0n) : 0;
      const wait = Math.max(pause(attempt), retryAfter);
      if (performance.now() + wait >= deadline) throw error;
      await timers.setTimeout(wait, undefined, { signal });
      continue;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
    if (signal?.aborted) await joined.close();
    signal?.throwIfAborted();
    return joined;
  }
}

function connectionLost(error: unknown): boolean {
  return error instanceof ChunkConnectionError && error.phase !== "auth" || error instanceof ChunkTimeoutError ||

    error instanceof ChunkTlsError && error.code !== undefined &&
      ["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "ERR_SSL_UNEXPECTED_EOF_WHILE_READING"].includes(error.code);
}

function done(): IteratorResult<ChunkWatchEvent> { return { done: true, value: undefined }; }

function covers(position: ChunkPosition | undefined, cut: ChunkPosition): boolean {
  return position !== undefined && position.epoch.toLowerCase() === cut.epoch && position.revision >= cut.revision;
}

/** A dedicated watch that reconnects as the application reads it. */
export class ChunkResumableWatch implements AsyncIterableIterator<ChunkWatchEvent> {
  readonly start: ChunkPosition;
  private readonly stop = new AbortController();
  private nextTurn: Promise<void> = Promise.resolve();
  private closePromise: Promise<void> | null = null;
  private failure?: { error: unknown };
  private current: ChunkWatch | null;
  private position: ChunkPosition | undefined;
  private areas: ChunkWatchAreas;
  private pendingCut: ChunkPosition | null = null;
  private projection: ReturnType<ChunkWatch[typeof kWatchProjection]>;
  private replicationDimensions: ReturnType<ChunkWatch[typeof kWatchReplicationDimensions]>;
  private readonly slotStart?: { position: ChunkPosition; floors?: readonly bigint[] };
  private applied: ChunkPosition | null = null;
  private sentAck: bigint;
  /** The last revision that the present connection has delivered, and the highest of all connections. */
  private delivered: bigint;
  private newest: bigint;
  /** Consecutive moves without anything new. */
  private idleMoves = 0;
  private attachedAt = performance.now();

  private constructor(
    private readonly createClient: () => ChunkClient,
    private readonly table: string,
    private readonly options: ChunkWatchOptions & ChunkReplicationWatchOptions,
    private readonly policy: ReconnectPolicy,
    private readonly mode: ResumableMode,
    private readonly describeOnStream: boolean,
    private readonly moves: boolean,
    initial: ChunkWatch,
  ) {
    this.start = { ...initial.start };
    // A start reply can precede a resync or catalog snapshot. Keep the
    // caller's cut until a push establishes a new one.
    this.position = options.after ?? (mode !== "catalog" ? { ...initial.start } : undefined);
    this.current = initial;
    this.areas = copyWatchAreas(options);
    if (options.slot !== undefined) this.slotStart = { position: { ...initial.start }, floors: initial[kWatchSlotFloors] };
    this.sentAck = this.delivered = this.newest = initial.start.revision;
  }

  /** @internal */
  static async open(createClient: () => ChunkClient, table: string, options: ChunkResumableWatchOptions & ChunkReplicationWatchOptions,
    mode: ResumableMode = "table", describeOnStream = false, moves = false): Promise<ChunkResumableWatch> {
    const policy = reconnectPolicy(options);
    const after = options.after === undefined ? undefined : { ...options.after };
    const captured = mode !== "table" ? { after, dims: options.dims } : { ...options, ...copyWatchAreas(options), columns: options.columns?.slice(),
      partitions: options.partitions?.slice(), channels: options.channels?.slice(), after };
    const initial = await ChunkWatch.open(createClient, table, captured, undefined, mode, describeOnStream);
    return new ChunkResumableWatch(createClient, table, captured, policy, mode, describeOnStream, moves, initial);
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<ChunkWatchEvent> { return this; }

  next(): Promise<IteratorResult<ChunkWatchEvent>> {
    const next = this.nextTurn.then(() => this.readNext());
    this.nextTurn = next.then(() => {}, () => {});
    return next;
  }

  async return(): Promise<IteratorResult<ChunkWatchEvent>> {
    await this.close();
    return done();
  }

  /**
   * Marks a slot position as applied and sends ACK. Completion means a socket write.
   * If a slot watch in a managed group has lost its leader, the position is kept and sent to the
   * next leader once that leader has delivered the changes up to it again.
   */
  ack(position: ChunkPosition): Promise<void> {
    const watch = this.current;
    if (this.moves && !this.stop.signal.aborted && this.failure === undefined) return this.ackOnLeader(watch, position);
    if (watch === null || this.stop.signal.aborted) return Promise.reject(this.unavailable("ACK"));
    if (position.epoch !== watch.start.epoch || position.revision < this.sentAck) {
      return Promise.reject(requestError("ACK needs a position in the current slot epoch at or above its last ACK", "ACK"));
    }
    return watch[kWatchAck](position.revision, () => {
      this.sentAck = position.revision;
      if (this.applied?.epoch !== position.epoch || this.applied.revision < position.revision) this.applied = { ...position };
    });
  }

  private async ackOnLeader(watch: ChunkWatch | null, position: ChunkPosition): Promise<void> {
    const { epoch, revision } = position;
    if (epoch !== this.start.epoch || typeof revision !== "bigint" || revision < this.sentAck || revision > this.newest) {
      throw requestError("ACK needs a returned position in the current slot epoch at or above its last ACK", "ACK");
    }
    const keep = () => {
      if (this.applied === null || this.applied.revision < revision) this.applied = { epoch, revision };
    };
    if (watch === null || revision > this.delivered) return keep();
    try {
      await watch[kWatchAck](revision, () => { this.sentAck = revision; keep(); });
    } catch (error) {
      if (!shouldReconnect(error, true, true)) throw error;
      keep();
    }
  }

  /** Replaces the areas and returns the cut. Keep reading while the command drains earlier pushes. */
  replaceAreas(areas: ChunkWatchAreas): Promise<ChunkPosition> {
    const watch = this.current;
    if (watch === null || this.stop.signal.aborted) return Promise.reject(this.unavailable("WATCH AREA"));
    const captured = copyWatchAreas(areas);
    return watch[kWatchArea](captured, (position) => {
      this.areas = captured;
      this.pendingCut = { ...position };
    });
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.stop.abort();
    const stream = this.current;
    this.closePromise = (async () => {
      try {
        await stream?.close();
        if (this.applied !== null && (stream === null || this.applied.epoch !== stream.start.epoch || this.applied.revision > this.sentAck)) {
          throw new ChunkConnectionError("UNWATCH could not confirm the slot acknowledgment on a replacement connection", {
            phase: "response", command: "UNWATCH", cause: this.failure?.error,
          });
        }
      }
      finally { await this.nextTurn; }
    })();
    return this.closePromise;
  }

  private unavailable(command: string): ChunkConnectionError {
    return new ChunkConnectionError("watch connection is not available", { phase: "request", command });
  }

  private async readNext(): Promise<IteratorResult<ChunkWatchEvent>> {
    const signal = this.stop.signal;
    if (signal.aborted) return done();
    if (this.failure !== undefined) throw this.failure.error;
    let attempts = 0, wait = Math.min(this.policy.initialMs * 2 ** this.idleMoves, this.policy.maxMs);
    let loss: unknown;
    while (!signal.aborted) {
      try {
        if (this.current === null) {
          if (attempts === this.policy.attempts) break;
          const retryAfter = loss instanceof ChunkServerError ? loss.retryAfterMs ?? 0n : 0n;
          if (retryAfter > BigInt(this.policy.maxMs)) break;
          await timers.setTimeout(Math.max(wait, Number(retryAfter)), undefined, { signal });
          attempts += 1;
          wait = Math.min(wait * 2, this.policy.maxMs);
          const cut = this.pendingCut;
          const areaGap = cut !== null && !covers(this.position, cut) ? cut : null;
          const options = this.mode === "catalog" ? {} : this.options.slot === undefined
            ? { ...this.options, ...this.areas, after: areaGap ?? this.position }
            : { slot: this.options.slot, partitions: this.options.partitions, ackTimeoutMs: this.options.ackTimeoutMs };
          const slot = this.slotStart === undefined ? undefined :
            { ...this.slotStart, position: this.applied ?? this.slotStart.position };
          const watch = await ChunkWatch.open(this.createClient, this.table, options,
            { signal, projection: this.projection, slot, replicationDimensions: this.replicationDimensions }, this.mode, this.describeOnStream);
          if (signal.aborted) { await watch.close(); return done(); }
          this.current = watch;
          this.sentAck = this.delivered = watch.start.revision;
          this.pendingCut = null;
          if (this.moves) {
            this.idleMoves += 1;
            this.attachedAt = performance.now();
            const group = watch[kWatchSession]().serverInfo()?.replication?.group;
            return { done: false, value: { kind: "resumed", position: { ...watch.start }, memberId: group?.state === "bootstrapped" ? group.memberId : "" } };
          }
          if (this.mode === "catalog" && this.position !== undefined) {
            // A catalog cursor carries no proof that this login sees the same view.
            this.position = undefined;
            return { done: false, value: { kind: "resync", position: { ...watch.start }, parentEpoch: null, forkRevision: null } };
          }
          if (areaGap !== null) {
            // The new filter cannot replay the missing old-area prefix.
            this.position = areaGap;
            return { done: false, value: { kind: "resync", position: { ...areaGap } } };
          }
        }
        const watch = this.current;
        const result = await watch.next();
        if (signal.aborted || result.done) return done();
        const event = result.value;
        if (this.options.slot !== undefined) {
          const output = await this.slotEvent(watch, event);
          if (signal.aborted) return done();
          if (output === null) continue;
          return { done: false, value: output };
        }
        if (this.mode === "catalog" && event.kind === "resync") {
          // The resync position is only usable after receiving the snapshot.
          this.position = undefined;
        } else if (event.kind === "catalog" || event.kind === "change" || event.kind === "chunks" || event.kind === "resync" ||
            (event.kind === "schema" && this.mode !== "catalog") || event.kind === "replication" || event.kind === "collect" || event.kind === "compact" ||
            event.kind === "progress" && this.position !== undefined) {
          this.position = { ...event.position };
          const cut = this.pendingCut;
          if (cut !== null && (covers(this.position, cut) || event.kind === "resync" && event.position.epoch !== cut.epoch)) {
            this.pendingCut = null;
          }
        }
        return result;
      } catch (error) {
        if (signal.aborted) return done();
        const watch = this.current;
        // Only rejections attributed to a written ACK enter the iterator's queue.
        if (error instanceof ChunkServerError && error.command === "ACK") throw error;
        if (!shouldReconnect(error, watch !== null, this.moves)) {
          this.failure = { error };
          throw error;
        }
        loss = error;
        if (watch !== null && this.moves) {
          if (performance.now() - this.attachedAt > STEADY_WATCH_MS) this.idleMoves = 0;
          // Every connection failed before it delivered anything new.
          if (this.idleMoves >= this.policy.attempts) {
            this.failure = { error };
            throw error;
          }
        }
        if (watch !== null) {
          this.projection = this.options.slot === undefined ? watch[kWatchProjection]() : undefined;
          this.replicationDimensions = watch[kWatchReplicationDimensions]();
          this.current = null;
          await watch[kWatchCleanup]();
        }
      }
    }
    if (signal.aborted) return done();
    this.failure = { error: loss };
    throw loss;
  }

  private async slotEvent(watch: ChunkWatch, event: ChunkWatchEvent): Promise<ChunkWatchEvent | null> {
    if (event.kind === "resync") this.applied = null;
    if (event.kind !== "change" && event.kind !== "chunks" && event.kind !== "progress") return event;
    if (event.position.revision > this.delivered) this.delivered = event.position.revision;
    if (event.position.revision > this.newest) {
      this.newest = event.position.revision;
      this.idleMoves = 0;
    }
    const applied = this.applied?.epoch === event.position.epoch ? this.applied.revision : watch.start.revision;
    const covered = applied > watch.start.revision ? applied : watch.start.revision;
    const eligible = event.position.revision < covered ? event.position.revision : covered;
    if (eligible > this.sentAck) {
      // The application already requested this ACK. Retry it only once the
      // replacement connection has delivered a position that permits it.
      await watch[kWatchAck](eligible, () => { this.sentAck = eligible; });
    }
    if (event.kind === "progress") return event;
    if (event.position.revision <= covered) return null;
    if (event.kind === "chunks" && covered > watch.start.revision) {
      return { ...event, chunks: event.chunks.filter((chunk) => chunk.version > covered) };
    }
    return event;
  }
}
