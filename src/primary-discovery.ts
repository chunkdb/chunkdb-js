import { ChunkConnectionError, ChunkProtocolError, ChunkTimeoutError, ChunkTlsError } from "./errors.js";
import { EXPLAIN } from "./explain.js";
import type { ChunkReply } from "./protocol.js";
import { parseStatus } from "./schema.js";
import { requestError } from "./values.js";

/**
 * Check both raw statements and the final CQL assembled by typed operations.
 * Primary discovery selects a server for one table. A managed group has one
 * leader and one history for the whole directory, so it passes no table.
 */
export function checkRoutedStatement(statement: string, command: string, table?: string): void {
  // Keep quoted literals and identifiers opaque. CQL allows tokens such as
  // ')', a parameter or a decimal such as 1e2 immediately before the next keyword.
  const tokens = statement.match(/'(?:''|[^'])*(?:'|$)|"(?:""|[^"])*(?:"|$)|[a-z_][a-z_0-9]*|\$\d+|-?\d(?:[\d.]|e[-+]?)*|[^ \t]/gi) ?? [];
  if (tokens[0]?.toUpperCase() === EXPLAIN) tokens.shift();
  const verb = tokens[0]?.toUpperCase(), subject = tokens[1]?.toUpperCase();
  if (verb === "CANCEL" || verb === "KILL" || verb === "PROMOTE") {
    throw requestError(command + " requires a direct, single-address connection", command);
  }
  if (table === undefined) return;
  let target: string | undefined;
  if (verb === "COPY" || verb === "MOVE") {
    const index = tokens.findIndex((word) => word.toUpperCase() === (verb === "COPY" ? "FROM" : "IN"));
    target = tokens[index + 1];
    if (index < 0 || verb === "COPY" && tokens[index + 2]?.toUpperCase() !== "INTO") {
      throw requestError("cannot verify the table for multi-address discovery", command);
    }
    if (verb === "COPY" && target === table) target = tokens[index + 3] ?? "";
  } else if (verb === "SET" || verb === "DELETE" || verb === "GET" || verb === "SCAN" || verb === "AGGREGATE") {
    const keyword = verb === "SET" ? "IN" : "FROM";
    const index = tokens.findIndex((word) => word.toUpperCase() === keyword);
    if (index < 0) throw requestError("cannot verify the table for multi-address discovery", command);
    target = tokens[index + 1];
    if ((verb === "SET" || verb === "DELETE") && tokens.some((word, i) =>
      word.toUpperCase() === "IF" && tokens[i + 1]?.toUpperCase() === "VERSION" && /^[$-]?\d/.test(tokens[i + 2]))) {
      throw requestError("IF VERSION requires a direct, single-address connection", command);
    }
  } else if (verb === "DESCRIBE" || (verb === "WATCH" && subject !== "CATALOG" && command !== "WATCH AREA")) {
    target = tokens[1];
  }
  if (target !== undefined && target !== table) throw requestError("multi-address operations must use the configured table " + table, command);
}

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
