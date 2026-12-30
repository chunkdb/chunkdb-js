import timers from "node:timers/promises";
import type { ChunkClient } from "./client.js";
import { ChunkConnectionError, ChunkInternalError, ChunkServerError, ChunkSlotBusyError, ChunkStatementTimeoutError, ChunkTimeoutError, ChunkTlsError } from "./errors.js";
import type { ChunkPosition, ChunkReplicationWatchOptions, ChunkResumableWatchOptions, ChunkResumableWatchPositionOptions, ChunkWatchAreas, ChunkWatchEvent, ChunkWatchOptions } from "./types.js";
import { requestError } from "./values.js";
import { ChunkWatch, copyWatchAreas, kWatchAck, kWatchArea, kWatchCleanup, kWatchProjection, kWatchReplicationDimensions, kWatchSlotFloors } from "./watch.js";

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

export function shouldReconnect(error: unknown, attached: boolean): boolean {
  if (connectionLost(error)) return true;
  if (attached) return error instanceof ChunkInternalError && error.command === "WATCH";
  return error instanceof ChunkServerError && (error.retryClass === "backoff" || error instanceof ChunkSlotBusyError);
}

function connectionLost(error: unknown): boolean {
  return error instanceof ChunkConnectionError && error.phase !== "auth" || error instanceof ChunkTimeoutError ||
    error instanceof ChunkStatementTimeoutError && error.reason === "ack_timeout" ||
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

  private constructor(
    private readonly createClient: () => ChunkClient,
    private readonly table: string,
    private readonly options: ChunkWatchOptions & ChunkReplicationWatchOptions,
    private readonly policy: ReconnectPolicy,
    private readonly mode: ResumableMode,
    private readonly describeOnStream: boolean,
    initial: ChunkWatch,
  ) {
    this.start = { ...initial.start };
    // A start reply can precede a resync or catalog snapshot. Keep the
    // caller's cut until a push establishes a new one.
    this.position = options.after ?? (mode !== "catalog" ? { ...initial.start } : undefined);
    this.current = initial;
    this.areas = copyWatchAreas(options);
    if (options.slot !== undefined) this.slotStart = { position: { ...initial.start }, floors: initial[kWatchSlotFloors] };
    this.sentAck = initial.start.revision;
  }

  /** @internal */
  static async open(createClient: () => ChunkClient, table: string, options: ChunkResumableWatchOptions & ChunkReplicationWatchOptions,
    mode: ResumableMode = "table", describeOnStream = false): Promise<ChunkResumableWatch> {
    const policy = reconnectPolicy(options);
    const after = options.after === undefined ? undefined : { ...options.after };
    const captured = mode !== "table" ? { after, dims: options.dims } : { ...options, ...copyWatchAreas(options), columns: options.columns?.slice(),
      partitions: options.partitions?.slice(), channels: options.channels?.slice(), after };
    const initial = await ChunkWatch.open(createClient, table, captured, undefined, mode, describeOnStream);
    return new ChunkResumableWatch(createClient, table, captured, policy, mode, describeOnStream, initial);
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

  /** Marks a slot position as applied and sends ACK. Completion means a socket write. */
  ack(position: ChunkPosition): Promise<void> {
    const watch = this.current;
    if (watch === null || this.stop.signal.aborted) return Promise.reject(this.unavailable("ACK"));
    if (position.epoch !== watch.start.epoch || position.revision < this.sentAck) {
      return Promise.reject(requestError("ACK needs a position in the current slot epoch at or above its last ACK", "ACK"));
    }
    return watch[kWatchAck](position.revision, () => {
      this.sentAck = position.revision;
      if (this.applied?.epoch !== position.epoch || this.applied.revision < position.revision) this.applied = { ...position };
    });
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
    let attempts = 0, wait = this.policy.initialMs;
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
          this.sentAck = watch.start.revision;
          this.pendingCut = null;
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
        if (!shouldReconnect(error, watch !== null)) {
          this.failure = { error };
          throw error;
        }
        loss = error;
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
