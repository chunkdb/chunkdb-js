import test from "node:test";
import assert from "node:assert/strict";
import { afterLatest, afterPosition, connectUri } from "../src/index";
import { startServer } from "./server-harness";

// A standalone server accepts the session mode and AFTER LATEST, reports no
// position and belongs to no group.
test("read positions against a standalone server", { timeout: 30000 }, async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const plain = await connectUri(`${server.uri}terrain`);
  t.after(() => plain.close());
  if (!plain.serverInfo()?.features?.includes("read_positions")) return t.skip("the server does not advertise read_positions");
  const client = await connectUri(`${server.uri}terrain`, { readOwnWrites: true });
  t.after(() => client.close());
  await client.createTable("terrain", { columns: [{ name: "h", type: "u16" }], chunk: { width: 4, height: 4 } });
  await client.setBlock(0, 0, { h: 5 });
  assert.deepEqual(await client.getBlock(0, 0), { h: 5 });
  assert.deepEqual(await afterLatest(() => client.getBlock(0, 0)), { h: 5 });
  await afterLatest(() => client.transaction(async (tx) => assert.deepEqual(await tx.getBlock(0, 0), { h: 5 }), { readOnly: true }));
  assert.equal(client.readPosition(), undefined);
  await assert.rejects(afterPosition("1:0123456789abcdef0123456789abcdef:1:7", () => client.getBlock(0, 0)), { reason: "position_group" });
  // The refusals leave the connection open, as does a text of another form.
  await assert.rejects(afterPosition("2:later", () => client.ping()), { reason: "position_version" });
  assert.equal((await client.execute("AFTER LATEST WITHIN 0 GET CHUNK 0 0 FROM terrain")).type, "bulk");
});
