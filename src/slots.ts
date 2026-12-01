import { isUtf8 } from "node:buffer";
import { ChunkProtocolError } from "./errors.js";
import type { ChunkReply } from "./protocol.js";
import { epochOf, int64Of, mapOf, textOf, uint64Of } from "./schema.js";
import type { ChunkSlot, ChunkSlotAssignment, ChunkSlotPartition } from "./types.js";
import { checkName, requestError } from "./values.js";

export function slotName(name: string): string {
  checkName(name, "a slot name");
  if (name.length > 63) throw requestError("a slot name takes at most 63 bytes");
  return `'${name}'`;
}

export function slotEpoch(epoch: string | undefined, command: string): string {
  if (epoch === undefined) return "";
  if (typeof epoch !== "string" || !/^[0-9a-f]{32}$/i.test(epoch)) throw requestError("IF EPOCH needs 32 hex digits", command);
  return ` IF EPOCH '${epoch}'`;
}

export function slotOwner(owner: string | undefined): string {
  return owner === undefined ? "" : ` OWNER ${checkName(owner, "a user name")}`;
}

const MAX_SLOT_PARTITIONS = 256;

export function slotPartitionCount(count: number | undefined): string {
  if (count === undefined) return "";
  if (!Number.isInteger(count) || count < 1 || count > MAX_SLOT_PARTITIONS) {
    throw requestError("PARTITIONS takes a count from 1 through 256", "CREATE SLOT");
  }
  return ` PARTITIONS ${count}`;
}

export function watchPartitions(partitions: readonly number[] | undefined, slot: string | undefined): string {
  if (partitions === undefined) return "";
  if (slot === undefined) throw requestError("PARTITION requires a slot", "WATCH");
  if (!Array.isArray(partitions) || partitions.length === 0 || partitions.length > MAX_SLOT_PARTITIONS ||
      new Set(partitions).size !== partitions.length ||
      Array.from(partitions).some((partition) => !Number.isInteger(partition) || partition < 0 || partition >= MAX_SLOT_PARTITIONS)) {
    throw requestError("PARTITION takes distinct partition numbers from 0 through 255", "WATCH");
  }
  return ` PARTITION ${partitions.join(", ")}`;
}

export function slotMemberClause(slot: string, member: string, timeout: number | undefined): string {
  if (timeout === undefined || !Number.isInteger(timeout) || timeout < 1 || timeout > 2147483647) {
    throw requestError("a slot member needs ackTimeoutMs from 1 to 2147483647", "WATCH");
  }
  return ` SLOT ${slotName(slot)} MEMBER ${slotName(member)} ACK TIMEOUT ${timeout}`;
}

export function parseSlotAssignment(reply: ChunkReply): ChunkSlotAssignment {
  const fields = mapOf(reply, "WATCH");
  const token = fields.get("generation"), assignment = fields.get("partitions");
  const invalid = () => new ChunkProtocolError("malformed WATCH slot member assignment", { phase: "protocol", command: "WATCH" });
  if (token?.type !== "bulk" || token.value.length === 0 || !isUtf8(token.value) ||
      assignment?.type !== "array" || assignment.items.length === 0) throw invalid();
  const generation = token.value.toString("utf8");
  if (/[\r\n]/.test(generation)) throw invalid();
  let previous = -1n;
  const partitions = assignment.items.map((item) => {
    const value = uint64Of(item, "partition", "WATCH");
    if (value <= previous || value >= MAX_SLOT_PARTITIONS) throw invalid();
    previous = value;
    return Number(value);
  });
  return Object.freeze({ generation, partitions: Object.freeze(partitions) });
}

export function parseSlotFilters(reply: ChunkReply, command: string): NonNullable<ChunkSlot["filters"]> {
  const malformed = (what: string): never => { throw new ChunkProtocolError(`malformed ${command} reply: ${what}`, { phase: "protocol", command }); };
  const filters = mapOf(reply, command);
  const required = (key: string): ChunkReply => filters.get(key) ?? malformed(`missing filter ${key}`);
  const list = <T>(key: string, read: (item: ChunkReply) => T): T[] | null => {
    const value = required(key);
    if (value.type === "null") return null;
    if (value.type !== "array") return malformed(`filter ${key} is not an array`);
    return value.items.map(read);
  };
  const readArea = (item: ChunkReply): bigint[] => {
    if (item.type !== "array" || (item.items.length !== 4 && item.items.length !== 6)) return malformed("area needs lower and upper axes");
    const bounds = item.items.map((axis) => int64Of(axis, "area coordinate", command));
    const dims = bounds.length / 2;
    if (bounds.some((value, i) => i < dims && value > bounds[i + dims])) return malformed("area bounds reversed");
    return bounds;
  };
  const legacyArea = required("area");
  const area = legacyArea.type === "null" ? null : readArea(legacyArea);
  const columns = list("columns", (item) => item.type === "null" ? null : textOf(item, "column name", command));
  const columnIds = list("column_ids", (item) => uint64Of(item, "column id", command));
  if ((columns === null) !== (columnIds === null) || columns?.length !== columnIds?.length) return malformed("column names and ids do not align");
  const bool = (key: string) => { const value = required(key); if (value.type !== "boolean") return malformed(`${key} is not boolean`); return value.value; };
  const result: NonNullable<ChunkSlot["filters"]> = { area, columns, columnIds, noBefore: bool("no_before"), chunks: bool("chunks") };
  if (filters.has("channels")) result.channels = list("channels", (item) => textOf(item, "channel name", command));
  if (filters.has("areas")) {
    const wire = required("areas");
    if (wire.type !== "null" && (wire.type !== "array" || wire.items.length === 0 || wire.items.length > 64)) {
      return malformed("invalid area list");
    }
    const areas = wire.type === "array" ? wire.items.map(readArea) : null;
    if (areas !== null && areas.some((bounds) => bounds.length !== areas[0].length)) {
      return malformed("invalid area list");
    }
    const only = areas?.length === 1 ? areas[0] : null;
    if (area === null ? only !== null : only === null || area.length !== only.length || area.some((axis, i) => axis !== only[i])) {
      return malformed("area and areas disagree");
    }
    result.areas = areas;
  }
  return result;
}

export function parseSlotOwner(reply: ChunkReply, command: string): string | null {
  const owner = reply.type === "null" ? null : textOf(reply, "owner", command);
  if (owner !== null && !/^[a-z_][a-z0-9_]*$/.test(owner)) {
    throw new ChunkProtocolError(`malformed ${command} reply: invalid owner`, { phase: "protocol", command });
  }
  return owner;
}

export function parseSlots(reply: ChunkReply): ChunkSlot[] {
  const command = "SHOW SLOTS";
  const malformed = (message: string): never => {
    throw new ChunkProtocolError(`malformed SHOW SLOTS reply: ${message}`, { phase: "protocol", command });
  };
  if (reply.type !== "array") return malformed("expected an array");
  return reply.items.map((item) => {
    if (item.type !== "map") return malformed("expected a slot map");
    const fields = new Map<string, ChunkReply>();
    for (const [key, value] of item.entries) {
      const name = textOf(key, "field name", command);
      if (fields.has(name)) return malformed(`duplicate field ${name}`);
      fields.set(name, value);
    }
    const field = (name: string): ChunkReply => fields.get(name) ?? malformed(`missing ${name}`);
    const uint64 = (name: string): bigint => uint64Of(field(name), name, command);
    const table = textOf(field("table"), "table", command);
    const name = textOf(field("name"), "name", command);
    const epoch = epochOf(field("epoch"), command);
    const lost = field("lost");
    if (!/^[a-z_][a-z0-9_]*$/.test(table) || !/^[a-z_][a-z0-9_]{0,62}$/.test(name)) return malformed("invalid table or slot name");
    if (lost.type !== "boolean") return malformed("lost is not a boolean");
    const slot: ChunkSlot = { table, name, epoch, acked: uint64("acked"), retainedBytes: uint64("retained_bytes"), lost: lost.value };
    if (fields.has("lost_reason")) {
      const value = field("lost_reason");
      slot.lostReason = value.type === "null" ? null : textOf(value, "lost_reason", command);
    }
    if (fields.has("filters")) {
      slot.filters = parseSlotFilters(field("filters"), command);
    }
    if (fields.has("owner")) slot.owner = parseSlotOwner(field("owner"), command);
    if (fields.has("revision")) {
      const attached = field("attached");
      if (attached.type !== "boolean") return malformed("attached is not a boolean");
      slot.revision = uint64("revision");
      slot.lagRevisions = uint64("lag_revisions");
      slot.attached = attached.value;
    }
    const peer = fields.get("peer");
    if (peer !== undefined) slot.peer = peer.type === "null" ? null : textOf(peer, "peer", command);
    const lastAck = fields.get("last_ack_ms");
    if (lastAck !== undefined) slot.lastAckMs = lastAck.type === "null" ? null : uint64Of(lastAck, "last_ack_ms", command);
    if (fields.has("partitions")) {
      const partitions = field("partitions");
      if (partitions.type !== "array" || partitions.items.length === 0 || partitions.items.length > MAX_SLOT_PARTITIONS) {
        return malformed("invalid partition list");
      }
      slot.partitions = partitions.items.map((item, partition): ChunkSlotPartition => {
        const values = mapOf(item, command);
        const required = (name: string) => values.get(name) ?? malformed(`partition missing ${name}`);
        if (uint64Of(required("partition"), "partition", command) !== BigInt(partition)) {
          return malformed("unexpected partition number");
        }
        const attached = required("attached");
        const peer = required("peer");
        const lastAck = required("last_ack_ms");
        if (attached.type !== "boolean") return malformed("partition attached is not a boolean");
        return {
          partition,
          acked: uint64Of(required("acked"), "partition acked", command),
          attached: attached.value,
          peer: peer.type === "null" ? null : textOf(peer, "partition peer", command),
          lastAckMs: lastAck.type === "null" ? null : uint64Of(lastAck, "partition last_ack_ms", command),
        };
      });
    }
    return slot;
  });
}
