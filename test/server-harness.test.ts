import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { helloProbeFailure, resolveServerBinary, startServer, workspaceServerBinary } from "./server-harness";

// Resolution without CHUNKDB_SERVER_BIN / CHUNKDB_SERVER_BIN_TLS, which win
// when set.
function withoutServerEnv(run: () => void): void {
  const saved = [process.env.CHUNKDB_SERVER_BIN, process.env.CHUNKDB_SERVER_BIN_TLS];
  delete process.env.CHUNKDB_SERVER_BIN;
  delete process.env.CHUNKDB_SERVER_BIN_TLS;
  try {
    run();
  } finally {
    if (saved[0] !== undefined) process.env.CHUNKDB_SERVER_BIN = saved[0];
    if (saved[1] !== undefined) process.env.CHUNKDB_SERVER_BIN_TLS = saved[1];
  }
}

test("plain and TLS resolution fail clearly when the dedicated build is missing", () => withoutServerEnv(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chunkdb-helper-missing-"));
  try {
    for (const tlsEnabled of [false, true]) {
      assert.throws(
        () => resolveServerBinary(tlsEnabled, root),
        /npm run test:server/,
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}));

test("plain and TLS server resolution use the same dedicated build", () => withoutServerEnv(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chunkdb-helper-current-"));
  try {
    const binary = workspaceServerBinary(root);
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, "");
    assert.equal(resolveServerBinary(false, root), binary);
    assert.equal(resolveServerBinary(true, root), binary);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}));

test("the compatibility probe accepts only a HELLO 3 map or a SCRAM login", () => {
  assert.equal(helloProbeFailure("%8"), undefined);
  assert.equal(helloProbeFailure("+SCRAM r=abc,s=QUJD,i=4096"), undefined);
  assert.match(helloProbeFailure("-ERR AUTH_REQUIRED use HELLO 3 USER") ?? "", /does not speak protocol 3/);
  assert.match(helloProbeFailure("-ERR PROTOCOL expected HELLO 2") ?? "", /does not speak protocol 3/);
  assert.match(helloProbeFailure("$120") ?? "", /does not speak protocol 3/);
});

test("test server spawn errors reject with the binary and original cause", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "chunkdb-helper-unlaunchable-"));
  const saved = process.env.CHUNKDB_SERVER_BIN;
  process.env.CHUNKDB_SERVER_BIN = directory;
  try {
    await assert.rejects(startServer({ auth: "none" }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /failed to start chunkdb test server/);
      assert.ok(error.message.includes(directory));
      assert.ok(error.cause instanceof Error && "code" in error.cause);
      return true;
    });
  } finally {
    if (saved === undefined) delete process.env.CHUNKDB_SERVER_BIN;
    else process.env.CHUNKDB_SERVER_BIN = saved;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
