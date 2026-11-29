import test from "node:test";
import assert from "node:assert/strict";
import { ChunkClient, ChunkMigrationMismatchError, ChunkConnectionError, ChunkMigrationError, ChunkProtocolError, ChunkServerError } from "../src/index";
import { trimSpacesAndTabs } from "../src/client";
import { schemaChanges } from "../src/statements";
import { FAKE_HELLO, startFakeServer } from "./fake-server";

test("migrations send steps in order, preserve statement identity and accept applied/skipped", async () => {
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === "MIGRATE 'first' CREATE TABLE t (n u8) CHUNK 4 x 4") return "+applied\r\n";
    if (line === "MIGRATE 'second' ALTER  TABLE t ADD COLUMN label text(32) NULL") return "+skipped\r\n";
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    assert.deepEqual(await client.migrate([]), []);
    assert.equal(server.connections, 0);
    assert.deepEqual(await client.migrate([
      { name: "first", statement: " \tCREATE TABLE t (n u8) CHUNK 4 x 4\t " },
      { name: "second", statement: "ALTER  TABLE t ADD COLUMN label text(32) NULL" },
    ]), [{ name: "first", status: "applied" }, { name: "second", status: "skipped" }]);
    assert.deepEqual(server.requests.map(({ line }) => line), ["HELLO 3",
      "MIGRATE 'first' CREATE TABLE t (n u8) CHUNK 4 x 4", "MIGRATE 'second' ALTER  TABLE t ADD COLUMN label text(32) NULL"]);
  } finally { await client.close(); await server.close(); }
});

test("migrations stop on the first server error with its code, cause, step and earlier results", async () => {
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO :
    line.startsWith("MIGRATE 'first'") ? "+applied\r\n" : "-ERR MIGRATION_MISMATCH migration second has different statement\r\n");
  const client = new ChunkClient({ port: server.port });
  try {
    await assert.rejects(client.migrate([
      { name: "first", statement: "CREATE TABLE t (n u8) CHUNK 4 x 4" },
      { name: "second", statement: "ALTER TABLE t ADD COLUMN label text(32) NULL" },
      { name: "third", statement: "DROP TABLE t" },
    ]), (error: unknown) => {
      assert.ok(error instanceof ChunkMigrationError);
      assert.equal(error.index, 1);
      assert.equal(error.migration.name, "second");
      assert.match(error.message, /second.*step 2.*MIGRATION_MISMATCH/);
      assert.equal(error.code, "MIGRATION_MISMATCH");
      assert.equal(error.phase, "response");
      assert.ok(error.cause instanceof ChunkServerError);
      assert.ok(error.cause instanceof ChunkMigrationMismatchError);
      assert.equal(error.cause.retryClass, "fatal");
      assert.equal(error.cause.serverCode, "MIGRATION_MISMATCH");
      assert.deepEqual(error.results, [{ name: "first", status: "applied" }]);
      return true;
    });
    assert.equal(server.requests.length, 3);
  } finally { await client.close(); await server.close(); }
});

test("migration names and framing are validated before connecting", async () => {
  const server = await startFakeServer(() => { throw new Error("unexpected request"); });
  const client = new ChunkClient({ port: server.port });
  try {
    for (const name of ["", "Upper", "a".repeat(64), "a'\r\nPING", "../name"]) {
      await assert.rejects(client.migrate([{ name, statement: "DROP TABLE t" }]), (error: unknown) =>
        error instanceof ChunkMigrationError && error.cause instanceof ChunkProtocolError && error.phase === "request");
    }
    for (const statement of ["", " \t", "DROP TABLE t\r", "DROP TABLE t\nPING", "DROP TABLE t\0", "GRANT $1 ON t TO bot"]) {
      await assert.rejects(client.migrate([{ name: "valid", statement }]), ChunkMigrationError);
    }
    assert.equal(server.connections, 0);
  } finally { await client.close(); await server.close(); }
});

test("malformed migration replies stop later steps and preserve the protocol cause", async () => {
  for (const reply of ["+OK\r\n", "$7\r\napplied\r\n", "_\r\n", ":1\r\n"]) {
    const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : reply);
    const client = new ChunkClient({ port: server.port });
    try {
      await assert.rejects(client.migrate([
        { name: "first", statement: "DROP TABLE t" }, { name: "later", statement: "DROP TABLE other" },
      ]), (error: unknown) => error instanceof ChunkMigrationError && error.index === 0 &&
        error.phase === "protocol" && error.cause instanceof ChunkProtocolError && error.results.length === 0);
      assert.equal(server.requests.length, 2);
    } finally { await client.close(); await server.close(); }
  }
});

test("migration table statements participate in schema cache invalidation", () => {
  assert.equal(schemaChanges("MIGRATE 'steps' ALTER TABLE world ADD COLUMN v u8; DROP TABLE old"), "*");
  assert.equal(schemaChanges("drop table if exists world"), "world");
  assert.equal(schemaChanges("DROP\tTABLE  IF  EXISTS world"), "world");
  assert.equal(schemaChanges("CREATE\tTABLE  IF\tNOT  EXISTS world (v u8)"), "world");
  assert.equal(schemaChanges("SHOW TABLE STATS world"), null);
});

test("migration transport failures retain their cause and do not retry or send later steps", async () => {
  const server = await startFakeServer(({ line }, socket) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    socket.destroy();
    return null;
  });
  const client = new ChunkClient({ port: server.port });
  try {
    await assert.rejects(client.migrate([
      { name: "first", statement: "DROP TABLE t" }, { name: "later", statement: "DROP TABLE other" },
    ]), (error: unknown) => error instanceof ChunkMigrationError && error.index === 0 &&
      error.cause instanceof ChunkConnectionError && error.results.length === 0);
    assert.equal(server.requests.length, 2);
    assert.equal(server.connections, 1);
  } finally { await client.close(); await server.close(); }
});

test("migration framing ignores parameter-like text inside quoted literals and identifiers", async () => {
  const name = "a".repeat(63);
  // This fixture exercises parameter framing. The fake peer does not parse CQL expressions.
  const statement = `ALTER TABLE t ADD COLUMN label text(32) DEFAULT '$1'; ALTER TABLE t ADD CHECK check_label ("$2" = 'it''s $3')`;
  const server = await startFakeServer(({ line, frames }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    assert.equal(line, `MIGRATE '${name}' ${statement}`);
    assert.deepEqual(frames, []);
    return "+applied\r\n";
  });
  const client = new ChunkClient({ port: server.port });
  try {
    assert.deepEqual(await client.migrate([{ name, statement }]), [{ name, status: "applied" }]);
  } finally { await client.close(); await server.close(); }
});

test("migration statements lose only leading and trailing spaces and tabs", () => {
  for (const [text, trimmed] of [
    ["", ""], [" \t", ""], ["DROP TABLE t", "DROP TABLE t"], [" \t DROP TABLE t \t ", "DROP TABLE t"],
    ["\t\tDROP  \t TABLE t", "DROP  \t TABLE t"], ["\vDROP TABLE t\f", "\vDROP TABLE t\f"],
    [" DROP TABLE t 　", " DROP TABLE t 　"],
  ] as const) {
    assert.equal(trimSpacesAndTabs(text), trimmed);
  }
});

test("a migration statement with a long run of tabs inside is trimmed in linear time", async () => {
  const inner = "\t".repeat(100000);
  const fits = "\t".repeat(60000);
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return FAKE_HELLO;
    if (line === `MIGRATE 'long' DROP${fits}TABLE t`) return "+applied\r\n";
    throw new Error(line.slice(0, 64));
  });
  const client = new ChunkClient({ port: server.port });
  try {
    for (const [text, trimmed] of [[`${inner}x`, "x"], [`x${inner}y`, `x${inner}y`], [`x ${" \t".repeat(50000)}y\t`, `x ${" \t".repeat(50000)}y`]]) {
      const started = performance.now();
      assert.equal(trimSpacesAndTabs(text), trimmed);
      assert.ok(performance.now() - started < 1000);
    }
    let started = performance.now();
    await assert.rejects(client.migrate([{ name: "too_long", statement: ` DROP${inner}TABLE t\t` }]), (error: unknown) =>
      error instanceof ChunkMigrationError && error.cause instanceof ChunkProtocolError && /at most 65536/.test(error.cause.message));
    assert.ok(performance.now() - started < 1000);
    started = performance.now();
    assert.deepEqual(await client.migrate([{ name: "long", statement: ` DROP${fits}TABLE t\t` }]), [{ name: "long", status: "applied" }]);
    assert.ok(performance.now() - started < 1000);
  } finally { await client.close(); await server.close(); }
});
