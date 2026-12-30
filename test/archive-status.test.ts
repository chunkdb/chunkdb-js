import test from "node:test";
import assert from "node:assert/strict";
import { ChunkClient } from "../src/index";
import { startFakeServer } from "./fake-server";
import { array, bulk, helloWith, integer, map, NULL } from "./wire-fixtures";

test("SHOW STATUS decodes archive commit-time bounds alongside revision-only seals", async () => {
  const status = map({
    directory: map({ enabled: array(bulk("wal_archive_time")), compat: integer(0), ro_compat: integer(0), incompat: integer(0) }),
    tables: array(), activation_pending: "#f\r\n",
    archive: map({ mode: bulk("dir"), last_seal_ms: integer(1700000000000), last_txn: integer(0), error: NULL, staged_bytes: integer(0),
      tables: array(
        map({ name: bulk("modern"), revision: integer(43), time_bound_ms: integer(1700000000000) }),
        map({ name: bulk("revision_only"), revision: integer(42), time_bound_ms: integer(0) }),
        map({ name: bulk("older_server"), revision: integer(41) }),
      ) }),
  });
  const server = await startFakeServer(({ line }) => {
    if (line === "HELLO 3") return helloWith("protocol_foundation");
    if (line === "SHOW STATUS") return status;
    throw new Error(line);
  });
  const client = new ChunkClient({ port: server.port });
  try {
    const archive = (await client.showStatus()).archive;
    assert.equal(archive?.lastTxn, 0n);
    assert.deepEqual(archive?.tables, [
      { name: "modern", revision: 43n, timeBoundMs: 1700000000000n },
      { name: "revision_only", revision: 42n, timeBoundMs: 0n },
      { name: "older_server", revision: 41n },
    ]);
  } finally { await client.close(); await server.close(); }
});
