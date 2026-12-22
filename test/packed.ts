import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { repoRoot, startServer } from "./server-harness";

const root = repoRoot();
const manifest = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const pkg = manifest(path.join(root, "package.json"));
const lock = manifest(path.join(root, "package-lock.json"));
assert.equal(pkg.name, "@chunkdb/client");
assert.ok(Number(pkg.version.split(".")[0]) >= 2, "protocol 3 requires a new major version");
for (const entry of [lock, lock.packages[""]]) {
  assert.equal(entry.name, pkg.name);
  assert.equal(entry.version, pkg.version);
}

assert.ok(process.argv[2], "pass the tarball produced by npm pack");
const tarball = path.resolve(process.argv[2]);
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chunkdb-packed-"));
try {
  fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ private: true, type: "module" }));
  execFileSync(process.execPath, [process.env.npm_execpath!, "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", tarball],
    { cwd, stdio: "inherit" });
  const installed = manifest(path.join(cwd, "node_modules/@chunkdb/client/package.json"));
  assert.equal(installed.name, pkg.name);
  assert.equal(installed.version, pkg.version);

  // Resolve the client from the installed tarball. Only the compiler and
  // Node's ambient types come from the checkout.
  for (const file of ["consumer.ts", "tsconfig.json"]) {
    fs.copyFileSync(path.join(root, "test/nodenext", file), path.join(cwd, file));
  }
  execFileSync(process.execPath, [path.join(root, "node_modules/typescript/bin/tsc"),
    "--typeRoots", path.join(root, "node_modules/@types")], { cwd, stdio: "inherit" });

  const server = await startServer();
  try {
    for (const [file, load] of [
      ["import.mjs", 'import { connectUri } from "@chunkdb/client"'],
      ["require.cjs", 'const { connectUri } = require("@chunkdb/client")'],
    ]) {
      fs.writeFileSync(path.join(cwd, file), load + `;
(async () => {
  const client = await connectUri(process.env.CHUNKDB_URI);
  try {
    if (client.serverInfo()?.protocol !== 3) throw new Error("expected HELLO 3");
    if (await client.ping() !== "PONG") throw new Error("expected PONG");
  } finally { await client.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
`);
      execFileSync(process.execPath, [file], { cwd, stdio: "inherit", timeout: 15000, env: { ...process.env, CHUNKDB_URI: server.uri } });
    }
    console.log(pkg.name + "@" + pkg.version, process.version, "NodeNext, import and require passed");
  } finally { await server.stop(); }
} finally {
  fs.rmSync(cwd, { recursive: true, force: true });
}
