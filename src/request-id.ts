import { ChunkConflictError, ChunkError, ChunkInvalidArgumentError, ChunkServerError, isTransportError } from "./errors.js";
import { LEADER_REFUSALS } from "./managed-group.js";
import type { ChunkServerInfo } from "./types.js";
import { requestError } from "./values.js";

const MAX_ID_BYTES = 64;
const MAX_PAUSE_MS = 2000;
// The server's default, for a server that does not report its window.
const DEFAULT_WINDOW_MS = 600_000;

/** The bytes of a request ID, copied so that a repeat sends the same ones. */
export function requestIdBytes(id: string | Uint8Array, command: string): Buffer {
  if (typeof id !== "string" && !(id instanceof Uint8Array)) throw requestError("ID takes text or bytes", command);
  const bytes = Buffer.from(id as Uint8Array);
  if (bytes.length < 1 || bytes.length > MAX_ID_BYTES) throw requestError(`ID takes 1 through ${MAX_ID_BYTES} bytes`, command);
  return bytes;
}

/** Checks the ID options before anything is sent. Returns the number of repeats allowed. */
export function idRetriesOf(options: { id?: string | Uint8Array; idRetries?: number }, command: string): number {
  if (options.id !== undefined) requestIdBytes(options.id, command);
  const retries = options.idRetries ?? 0;
  if (!Number.isSafeInteger(retries) || retries < 0) throw requestError("idRetries must be a non-negative integer", command);
  if (retries > 0 && options.id === undefined) throw requestError("idRetries needs an id: a write without one can apply twice", command);
  return retries;
}

/** How long the server keeps the result of an ID. Past it, a repeat is a new request. */
export function requestIdWindowMs(info: ChunkServerInfo | null): number {
  return info?.limits?.request_id_window_ms ?? DEFAULT_WINDOW_MS;
}

export function isUnknownOutcome(error: unknown): error is ChunkError {
  return error instanceof ChunkError && error.retryClass === "unknown_outcome";
}

/**
 * The server looks an ID up before it checks the write. These refusals of a
 * repeat show that the ID has no commit, so the earlier attempt did not apply.
 */
export function refusesNewId(error: unknown): boolean {
  if (!(error instanceof ChunkServerError)) return false;
  return ["VERSION_MISMATCH", "CONDITION_FAILED", "SCHEMA_MISMATCH", "CHECK_FAILED"].includes(error.serverCode) ||
    ["id_reused", "id_result_too_large", "archive_enabled", "transaction_recovery"].includes(error.reason ?? "") ||
    error.reason === "feature_disabled" && error.keys.feature === "commit_groups";
}

/** Whether a repeat that failed this way can be sent again after a pause. */
export function repeatable(error: unknown): boolean {
  return isUnknownOutcome(error) || isTransportError(error) ||
    error instanceof ChunkServerError && error.retryClass === "backoff" ||
    error instanceof ChunkConflictError && error.reason === "duration" ||
    error instanceof ChunkInvalidArgumentError && (LEADER_REFUSALS.has(error.reason ?? "") || error.reason === "replication_fenced");
}

/** Doubles from 50 ms to two seconds, or longer when the server asks for it. */
export function repeatPause(repeats: number, error: unknown): number {
  const asked = error instanceof ChunkServerError ? Number(error.retryAfterMs ?? 0n) : 0;
  return Math.max(Math.min(50 * 2 ** repeats, MAX_PAUSE_MS), asked);
}
