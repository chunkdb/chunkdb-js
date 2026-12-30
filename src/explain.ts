import { ChunkProtocolError } from "./errors.js";
import type { ChunkReply } from "./protocol.js";
import { booleanOf, field, integerOf, mapOf, textOf } from "./schema.js";
import type { ChunkIndexBound, ChunkIndexRange, ChunkReadPlan, ChunkReadPlanIndex } from "./types.js";

export const EXPLAIN = "EXPLAIN";

/** Ends a read whose statement was explained instead of run. */
export class ExplainedRead extends Error {
  constructor(readonly plan: ChunkReadPlan) {
    super("the read was explained");
  }
}

function malformed(what: string): ChunkProtocolError {
  return new ChunkProtocolError(`malformed ${EXPLAIN} reply: ${what}`, { phase: "protocol", command: EXPLAIN });
}

function textField(fields: Map<string, ChunkReply>, key: string): string {
  return textOf(field(fields, key, EXPLAIN), key, EXPLAIN);
}

function optionalText(fields: Map<string, ChunkReply>, key: string): string | null {
  return field(fields, key, EXPLAIN).type === "null" ? null : textField(fields, key);
}

function flag(fields: Map<string, ChunkReply>, key: string): boolean {
  return booleanOf(field(fields, key, EXPLAIN), key, EXPLAIN);
}

function bound(fields: Map<string, ChunkReply>, key: string): ChunkIndexBound | null {
  const reply = field(fields, key, EXPLAIN);
  switch (reply.type) {
    case "null":
      return null;
    case "integer":
    case "double":
    case "boolean":
    case "bulk":
      return reply.value;
    default:
      throw malformed(`${key} is not a value`);
  }
}

function rangeOf(reply: ChunkReply): ChunkIndexRange {
  const fields = mapOf(reply, EXPLAIN);
  return {
    low: bound(fields, "low"), includeLow: flag(fields, "include_low"),
    high: bound(fields, "high"), includeHigh: flag(fields, "include_high"),
  };
}

function indexOf(reply: ChunkReply): ChunkReadPlanIndex | null {
  if (reply.type === "null") return null;
  const fields = mapOf(reply, EXPLAIN);
  const prefix = field(fields, "prefix", EXPLAIN), ranges = field(fields, "ranges", EXPLAIN);
  if (ranges.type !== "array") throw malformed("ranges is not an array");
  return {
    name: textField(fields, "name"),
    column: textField(fields, "column"),
    prefix: prefix.type === "null" ? null : integerOf(prefix, "prefix", EXPLAIN),
    ranges: ranges.items.map(rangeOf),
  };
}

export function parseReadPlan(reply: ChunkReply): ChunkReadPlan {
  const fields = mapOf(reply, EXPLAIN);
  const plan: ChunkReadPlan = {
    statement: textField(fields, "statement"),
    table: textField(fields, "table"),
    access: textField(fields, "access"),
    index: indexOf(field(fields, "index", EXPLAIN)),
    residual: optionalText(fields, "residual"),
    reason: optionalText(fields, "reason"),
    detail: optionalText(fields, "detail"),
    allowScan: textField(fields, "allow_scan"),
    refused: flag(fields, "refused"),
  };
  if (plan.access === "index" && plan.index === null) throw malformed("an indexed read without an index");
  return plan;
}
