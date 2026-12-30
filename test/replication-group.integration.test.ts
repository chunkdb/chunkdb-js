import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ChunkInvalidArgumentError, ChunkSyntaxError, connectUri, type ChunkResumableWatch } from "../src/index";
import { resolveServerBinary, startServer, type StartedServer } from "./server-harness";
import { testTlsFiles } from "./tls-cert";

/** The server does not have this statement yet, or not in a group. */
function unsupported(error: unknown): boolean {
  return error instanceof ChunkSyntaxError ||
    error instanceof ChunkInvalidArgumentError && (error.reason === "feature_unavailable" || error.reason === "replication_fenced");
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const { port } = listener.address() as net.AddressInfo;
      listener.close(() => resolve(port));
    });
  });
}

// A group of one member elects itself. It takes every statement of a group and
// comes back as the leader of a new term after a restart.
test("a replication group of one member", { timeout: 90_000 }, async (t) => {
  const help = spawnSync(resolveServerBinary(true), ["--help"], { encoding: "utf8" });
  if (!help.stdout.includes("--replication-create")) return t.skip("the server creates no replication group");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chunkdb-node-group-"));
  const secret = path.join(root, "peer-secret"), dataDir = path.join(root, "data"), port = await freePort();
  fs.writeFileSync(secret, "a secret for the members of one group\n", { mode: 0o600 });
  fs.mkdirSync(dataDir, { mode: 0o700 });
  const start = () => startServer({ tls: true, dataDir, port, args: ["--replication-create", "--replication-member", "a",
    "--replication-endpoint", `chunks://127.0.0.1:${port}/`, "--replication-peer-secret-file", secret] });
  let server: StartedServer = await start();
  t.after(async () => {
    await server.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const client = await connectUri(server.uri, { managedGroup: {}, ca: fs.readFileSync(testTlsFiles().cert, "utf8") });
  t.after(() => client.close());
  const group = await client.showReplicationGroup({ leader: true });
  assert.ok(group.state === "bootstrapped");
  assert.deepEqual([group.memberId, group.voters.length, group.failuresTolerated], ["a", 1, 0]);
  await client.createTable("world", { columns: [{ name: "n", type: "u8" }], chunk: { width: 2, height: 2 } });

  await t.test("changes of the members", async (t) => {
    const at = { atConfiguration: group.configurationIndex };
    try {
      await assert.rejects(client.removeReplicationMember("a", { atConfiguration: group.configurationIndex + 1n }), (error) => {
        if (unsupported(error)) throw error;
        return error instanceof ChunkInvalidArgumentError && error.reason === "configuration_changed";
      });
    } catch (error) {
      if (unsupported(error)) return t.skip("the server takes no configuration index");
      throw error;
    }
    await assert.rejects(client.removeReplicationMember("a", at), { reason: "invalid_membership" });
    await assert.rejects(client.addReplicationMember("b"), { reason: "unknown_member" });
    await assert.rejects(client.replaceReplicationMember("a"), { reason: "member_alive" });
  });

  await t.test("a transfer to the present leader", async (t) => {
    try {
      const transfer = await client.transferReplicationLeadership("a");
      assert.equal(transfer.leaderId, "a");
      assert.ok(transfer.term > 0n);
    } catch (error) {
      if (unsupported(error)) return t.skip("the server transfers no leadership");
      throw error;
    }
  });

  await t.test("a slot over a restart", async (t) => {
    try {
      await client.createSlot("world", "consumer");
    } catch (error) {
      if (unsupported(error)) return t.skip("the server has no slots in a group");
      throw error;
    }
    const watch: ChunkResumableWatch = await client.watchResumable("world", { slot: "consumer", maxReconnectAttempts: 20 });
    t.after(() => watch.close().catch(() => {}));
    let resumed = false;
    const change = async (revision: bigint) => {
      for (;;) {
        const { value: event } = await watch.next();
        if (event.kind === "progress" || event.kind === "schema") continue;
        if (event.kind === "resumed") { resumed = true; continue; }
        assert.deepEqual([event.kind, event.position.revision], ["change", revision]);
        return event.position;
      }
    };
    const first = await client.setBlock(0, 0, { n: 1 }, { table: "world" });
    await watch.ack(await change(first));
    while ((await client.listSlots("world"))[0].acked < first);
    const second = await client.setBlock(0, 0, { n: 2 }, { table: "world" });
    await change(second);
    await server.stop();
    server = await start();
    // The second change was not acknowledged, so it comes again.
    const position = await change(second);
    assert.ok(resumed);
    await watch.ack(position);
    await watch.close();
    await client.dropSlot("world", "consumer");
  });
});
