import { ChunkConnectionError, ChunkProtocolError, ChunkTimeoutError, ChunkTlsError } from "./errors.js";
import type { ChunkReply } from "./protocol.js";
import { parseStatus } from "./schema.js";

export function unavailableEndpoint(error: unknown): boolean {
  return error instanceof ChunkTimeoutError ||
    error instanceof ChunkConnectionError && error.phase !== "auth" ||
    error instanceof ChunkTlsError && error.code !== undefined &&
      ["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN",
       "ERR_SSL_UNEXPECTED_EOF_WHILE_READING"].includes(error.code);
}

export function statusShowsPrimary(reply: ChunkReply, table: string): boolean {
  const status = parseStatus(reply);
  const matches = status.tables.filter(({ name }) => name === table);
  if (matches.length > 1) throw new ChunkProtocolError(`duplicate SHOW STATUS entry for ${table}`, {
    phase: "protocol", command: "SHOW STATUS",
  });
  const target = matches[0];
  return status.readOnly === false && !status.activationPending && !status.fenced?.some(({ name }) => name === table) &&
    target?.state === "ok" && target.role === "primary" && target.epoch !== undefined;
}
