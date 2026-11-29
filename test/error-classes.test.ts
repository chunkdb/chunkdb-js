import test from "node:test";
import assert from "node:assert/strict";
import * as chunk from "../src/index";
import { ChunkServerError, connectUri } from "../src/index";
import { FAKE_HELLO, startFakeServer } from "./fake-server";

// Every server error code, its class and its retry class.
const CLASSES: Array<[string, new (...args: never[]) => ChunkServerError, string]> = [
  ["PROTOCOL", chunk.ChunkServerProtocolError, "fatal"],
  ["BAD_REQUEST", chunk.ChunkBadRequestError, "fatal"],
  ["AUTH_REQUIRED", chunk.ChunkAuthError, "fatal"],
  ["AUTH_FAILED", chunk.ChunkAuthError, "fatal"],
  ["PERMISSION_DENIED", chunk.ChunkPermissionError, "fatal"],
  ["SYNTAX", chunk.ChunkSyntaxError, "fatal"],
  ["INVALID_ARGUMENT", chunk.ChunkInvalidArgumentError, "fatal"],
  ["OUT_OF_RANGE", chunk.ChunkOutOfRangeError, "fatal"],
  ["NO_TABLE", chunk.ChunkNoTableError, "fatal"],
  ["TABLE_EXISTS", chunk.ChunkTableExistsError, "fatal"],
  ["UNKNOWN_COMMAND", chunk.ChunkUnknownCommandError, "fatal"],
  ["CHECK_FAILED", chunk.ChunkCheckFailedError, "fatal"],
  ["MIGRATION_MISMATCH", chunk.ChunkMigrationMismatchError, "fatal"],
  ["SLOT_BUSY", chunk.ChunkSlotBusyError, "fatal"],
  ["SLOT_LOST", chunk.ChunkSlotLostError, "fatal"],
  ["RESYNC_REQUIRED", chunk.ChunkResyncRequiredError, "fatal"],
  ["CANCELLED", chunk.ChunkCancelledError, "fatal"],
  ["TIMEOUT", chunk.ChunkStatementTimeoutError, "fatal"],
  ["KILLED", chunk.ChunkKilledError, "fatal"],
  ["INTERNAL", chunk.ChunkInternalError, "fatal"],
  ["VERSION_MISMATCH", chunk.ChunkVersionMismatchError, "reread"],
  ["CONDITION_FAILED", chunk.ChunkConditionFailedError, "reread"],
  ["SCHEMA_MISMATCH", chunk.ChunkSchemaMismatchError, "reread"],
  ["CONFLICT", chunk.ChunkConflictError, "rerun"],
  ["BUSY", chunk.ChunkBusyError, "backoff"],
  ["DISK_FULL", chunk.ChunkDiskFullError, "backoff"],
  ["RATE_LIMITED", chunk.ChunkRateLimitedError, "backoff"],
  ["OUTCOME_UNKNOWN", chunk.ChunkOutcomeUnknownError, "unknown_outcome"],
];

test("every server error code decodes to its own class", async () => {
  const server = await startFakeServer((request) => {
    if (request.line.startsWith("HELLO 3")) return FAKE_HELLO;
    const code = request.line.replace(/^ERR /, "");
    return `-ERR ${code} reason=why current=3 detail\r\n`;
  });
  try {
    const client = await connectUri(`chunk://127.0.0.1:${server.port}/`);
    for (const [code, ErrorClass, retryClass] of CLASSES) {
      await assert.rejects(client.execute(`ERR ${code}`), (error: unknown) => {
        assert.ok(error instanceof ErrorClass, code);
        assert.ok(error instanceof ChunkServerError, code);
        assert.equal(error.constructor, ErrorClass, code);
        assert.equal(error.serverCode, code);
        assert.equal(error.retryClass, retryClass);
        assert.equal(error.reason, "why");
        return true;
      });
    }
    await assert.rejects(client.execute("ERR FUTURE_CODE"), (error: unknown) =>
      error instanceof ChunkServerError && error.constructor === ChunkServerError && error.retryClass === "fatal");
    await client.close();
  } finally { await server.close(); }
});

test("disk limits and durability errors use the server code and structured keys", async () => {
  const replies = [
    "-ERR DISK_FULL reason=min_free_disk available=0 limit=9007199254740993 wording reason=max_disk_bytes buried in detail\r\n",
    "-ERR DISK_FULL reason=max_disk_bytes table=t used=9007199254740994 limit=9007199254740993 storage budget\r\n",
    "-ERR DISK_FULL reason=disk_full the disk reported no space available=1 limit=2\r\n",
    "-ERR DISK_FULL reason=max_disk_bytes table=t used=18446744073709551616 limit=-1 invalid counters\r\n",
    "-ERR OUTCOME_UNKNOWN stage=barrier_sync table=t disk sync failed\r\n",
    "-ERR OUTCOME_UNKNOWN stage=wal_append_repair table=t rollback failed\r\n",
    "-ERR CONFLICT reason=history_limit the transaction can no longer read its snapshot\r\n",
  ];
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : replies.shift()!);
  const client = new chunk.ChunkClient({ port: server.port });
  try {
    await assert.rejects(client.execute("SET BLOCK 0 0 IN t n = 1"), (error: unknown) =>
      error instanceof chunk.ChunkDiskFullError && error.reason === "min_free_disk" && error.available === 0n &&
      error.limit === 9007199254740993n && error.used === undefined && error.retryClass === "backoff");
    await assert.rejects(client.execute("SET BLOCK 0 0 IN t n = 1"), (error: unknown) =>
      error instanceof chunk.ChunkDiskFullError && error.reason === "max_disk_bytes" && error.table === "t" &&
      error.used === 9007199254740994n && error.limit === 9007199254740993n && error.available === undefined);
    for (const reason of ["disk_full", "max_disk_bytes"]) {
      await assert.rejects(client.execute("SET BLOCK 0 0 IN t n = 1"), (error: unknown) =>
        error instanceof chunk.ChunkDiskFullError && error.reason === reason &&
        error.available === undefined && error.used === undefined && error.limit === undefined);
    }
    for (const stage of ["barrier_sync", "wal_append_repair"]) {
      await assert.rejects(client.flushWal(), (error: unknown) =>
        error instanceof chunk.ChunkOutcomeUnknownError && error.stage === stage && error.table === "t" &&
        error.retryClass === "unknown_outcome");
    }
    await assert.rejects(client.execute("GET BLOCK 0 0 FROM t"), (error: unknown) =>
      error instanceof chunk.ChunkConflictError && error.reason === "history_limit" && error.retryClass === "rerun");
  } finally { await client.close(); await server.close(); }
});

test("permission denials use grant and table keys, independently of diagnostic wording", async () => {
  const cases = [
    { detail: "right=WRITE table=t reason=permission_denied localized text", rights: ["WRITE"], table: "t" },
    { detail: "reason=permission_denied right=MONITOR%20or%20ADMIN table=* wording changed", rights: ["MONITOR", "ADMIN"], table: "*" },
    { detail: "reason=permission_denied right=(MONITOR%20or%20ADMIN)%20and%20MANAGES%20USERS table=* wording changed",
      rights: ["(MONITOR or ADMIN) and MANAGES USERS"], table: "*" },
    { detail: "reason=permission_denied right=MANAGES%20USERS table= WRITE on another", rights: ["MANAGES USERS"], table: undefined },
    { detail: "reason=permission_denied right=MIGRATION%20ACCESS table= READ on private_table", rights: ["MIGRATION ACCESS"], table: undefined },
    { detail: "reason=permission_denied right=MANAGES%20USERS%20or%20ADMIN%20on%20*%20or%20(BACKUP%20and%20ADMIN%20on%20table) table=t diagnostic",
      rights: ["MANAGES USERS or ADMIN on * or (BACKUP and ADMIN on table)"], table: "t" },
    { detail: "table=actual READ on legacy", rights: [], table: "actual" },
    { detail: "MONITOR or ADMIN on *", rights: [], table: undefined },
    { detail: "MONITOR or ADMIN on *, and MANAGES USERS for a watch that shows users", rights: [], table: undefined },
  ];
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO :
    `-ERR PERMISSION_DENIED ${cases[Number(line)].detail}\r\n`);
  const client = new chunk.ChunkClient({ port: server.port });
  try {
    for (const [i, expected] of cases.entries()) {
      await assert.rejects(client.execute(String(i)), (error: unknown) => {
        assert.ok(error instanceof chunk.ChunkPermissionError);
        assert.deepEqual(error.rights, expected.rights);
        assert.equal(error.rightsOn, expected.table);
        return true;
      });
    }
  } finally { await client.close(); await server.close(); }
});

test("terminal errors preserve the independent login or slot diagnosis", async () => {
  const auth = new chunk.ChunkAuthError("AUTH_FAILED", "reason=auth_failure_limit login_reason=channel_binding future=preserved wrong password",
    { phase: "auth", command: "AUTH" });
  assert.equal(auth.reason, "auth_failure_limit");
  assert.equal(auth.loginReason, "channel_binding");
  assert.equal(auth.keys.future, "preserved");
  const opened = new chunk.ChunkSlotLostError("SLOT_LOST", "reason=schema_filter slot_reason=unused slot is lost", { phase: "response" });
  assert.equal(opened.slotReason, "schema_filter");
  const ended = new chunk.ChunkSlotLostError("SLOT_LOST", "reason=slot_watch_failed slot_reason=retention_limit slot is lost", { phase: "response" });
  assert.equal(ended.reason, "slot_watch_failed");
  assert.equal(ended.slotReason, "retention_limit");
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO :
    "-ERR CONFLICT chunk_changed a reason is missing from this reply\r\n");
  const client = new chunk.ChunkClient({ port: server.port });
  try {
    await assert.rejects(client.execute("COMMIT"), { reason: "conflict", retryClass: "rerun" });
  } finally { await client.close(); await server.close(); }
});
