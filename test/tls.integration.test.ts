import test from "node:test";
import assert from "node:assert/strict";

import { ChunkBits, ChunkConnectionError, ChunkTlsError, connectUri } from "../src/index";
import { startServer } from "./server-harness";

test("TLS: login, typed blocks and a chunk round trip", async () => {
  const server = await startServer({ tls: true });
  try {
    // The administrator logs in over TLS.
    const client = await connectUri(server.uri + "default", { tlsInsecure: true });
    assert.equal(client.serverInfo()?.protocol, 3);
    assert.match(client.serverInfo()?.serverSignature ?? "", /^v=/);
    assert.equal(await client.ping(), "PONG");
    await client.createTable("default", {
      columns: [{ name: "bits", type: "bits(16)" }],
      chunk: { width: 16, height: 16 },
    });
    await client.setBlock(3, 4, { bits: ChunkBits.from("1".repeat(16)) });
    assert.equal((await client.getBlock(3, 4))?.bits?.toString(), "1".repeat(16));
    const raw = await client.getChunkRaw(0, 0);
    assert.ok(raw);
    await client.setChunkRaw(1, 0, raw);
    const copied = await client.getChunkRaw(1, 0);
    assert.ok(copied);
    assert.deepEqual(copied.subarray(0, 8), raw.subarray(0, 8));
    assert.deepEqual(copied.subarray(16, 24), raw.subarray(16, 24));
    assert.deepEqual(copied.subarray(32), raw.subarray(32));
    await client.close();

    // Without tlsInsecure the self-signed certificate is refused.
    await assert.rejects(connectUri(server.uri), ChunkTlsError);

    // A plaintext chunk:// login against the TLS listener names the scheme.
    await assert.rejects(connectUri(server.uri.replace(/^chunks:/, "chunk:")), (error: unknown) => {
      assert.ok(error instanceof ChunkConnectionError);
      assert.match(error.message, /chunk:\/\/ uses plaintext and chunks:\/\/ uses TLS/);
      return true;
    });
  } finally {
    await server.stop();
  }
});
