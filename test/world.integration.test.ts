import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { repoRoot, startServer } from "./server-harness";

const run = promisify(execFile);
const root = repoRoot();
const guide = fs.readFileSync(path.join(root, "docs/CHANGE_FEED.md"), "utf8");
const outputOf = (page: string, heading: string) =>
  new RegExp(`^## ${heading}\\n[\\s\\S]*?^\`\`\`output\\n([\\s\\S]*?)^\`\`\``, "m").exec(page)?.[1];
const areas = fs.readFileSync(path.join(root, "docs/AREA_SUBSCRIPTIONS.md"), "utf8");

for (const [name, output] of [
  ["world", outputOf(guide, "Fill an area and watch a change")],
  ["moving-player", outputOf(areas, "Follow a moving player")],
]) test(`${name} example prints its guide's output on every run`, { timeout: 20000 }, async () => {
  assert.ok(output, "the guide lacks the output of the example");
  const server = await startServer();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      // `@chunkdb/client` resolves to this package's build (npm run build).
      const { stdout, stderr } = await run(path.join(root, "node_modules/.bin/tsx"), [`examples/${name}.ts`], {
        cwd: root, env: { ...process.env, CHUNKDB_URI: `${server.uri}world_js` }, timeout: 8000,
      });
      assert.equal(stderr, "");
      assert.equal(stdout, output, `run ${attempt + 1}`);
    }
  } finally { await server.stop(); }
});
