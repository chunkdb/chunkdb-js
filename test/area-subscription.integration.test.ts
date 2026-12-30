import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";

import { connectUri, type ChunkAreaEvent, type ChunkAreaSubscription, type ChunkClient, type ChunkState } from "../src/index";
import { startServer } from "./server-harness";

const table = "world";
const fast = { initialReconnectDelayMs: 10, maxReconnectDelayMs: 200 };

/** Reads events until the cache is a complete copy at or after `revision`. */
async function settle(subscription: ChunkAreaSubscription, revision: bigint, seen: (event: ChunkAreaEvent) => void = () => {}): Promise<void> {
  while (!subscription.consistent || subscription.position.revision < revision) {
    const { value, done } = await subscription.next();
    assert.equal(done, false);
    seen(value);
  }
}

/** Compares every version and value with the server, which has no writer now. */
async function compare(subscription: ChunkAreaSubscription, client: ChunkClient, area: { cx0: number; cy0: number; cx1: number; cy1: number }): Promise<void> {
  const expected = new Map<string, ChunkState>();
  let after: { cx: bigint; cy: bigint } | undefined;
  while (true) {
    const page = await client.scanChunks2D({ table, area, after, withData: true });
    assert.equal(page.epoch, subscription.position.epoch);
    for (const { cx, cy, version, chunk } of page.chunks) {
      expected.set(`${cx},${cy}`, chunk!);
      assert.equal(subscription.get(cx, cy)?.version, version, `chunk ${cx} ${cy}`);
      after = { cx, cy };
    }
    if (!page.more) break;
  }
  assert.equal(subscription.size, expected.size);
  for (const cached of subscription.chunks()) assert.deepEqual(cached.decode(), expected.get(`${cached.cx},${cached.cy}`));
}

/** Forwards connections to the server and calls `page` before it sends each page request of a client, with its number from 1. */
async function proxyScans(port: number, page: (number: number) => Promise<void> | void): Promise<{ port: number; close(): void }> {
  const sockets = new Set<net.Socket>();
  let pages = 0;
  const proxy = net.createServer((client) => {
    const server = net.connect(port, "127.0.0.1");
    for (const [from, to] of [[client, server], [server, client]]) {
      sockets.add(from);
      from.on("error", () => {});
      from.on("close", () => { to.destroy(); });
      let sent = Promise.resolve();
      from.on("data", (bytes: Buffer) => {
        const scans = from === client && bytes.includes("SCAN CHUNKS");
        sent = sent.then(async () => { if (scans) await page(pages += 1); to.write(bytes); });
      });
    }
  });
  await new Promise<void>((resolve) => { proxy.listen(0, "127.0.0.1", resolve); });
  return { port: (proxy.address() as net.AddressInfo).port, close: () => { proxy.close(); for (const socket of sockets) socket.destroy(); } };
}

test("area subscription: writes and deletes during loads leave the server's state", { timeout: 60000 }, async () => {
  const server = await startServer();
  const client = await connectUri(server.uri), writer = await connectUri(server.uri);
  let subscription: ChunkAreaSubscription | undefined, writes = 0, atFirstPage = -1;
  // The second request waits for two commits after the first one. The second of them began after the first page did.
  const proxy = await proxyScans(server.port, async (number) => {
    if (number === 1) atFirstPage = writes;
    while (number === 2 && writes < atFirstPage + 2) await new Promise((resolve) => { setTimeout(resolve, 1); });
  });
  const reader = await connectUri(server.uri.replace(`:${server.port}/`, `:${proxy.port}/`));
  try {
    await client.createTable(table, { columns: [{ name: "n", type: "u32" }, { name: "label", type: "text(16)", nullable: true }], chunk: { width: 4, height: 4 } });
    // One block in every second chunk of 24 by 24, so that a delete empties a chunk.
    for (let cy = 0; cy < 24; cy += 1) {
      await writer.transaction(async (tx) => { for (let cx = cy % 2; cx < 24; cx += 2) await tx.setBlock(cx * 4, cy * 4, { n: 1 }, { table }); });
    }
    let stop = false, last = 0n;
    const committed = (revision: bigint | null | undefined) => { if (revision && revision > last) last = revision; };
    const write = async () => {
      // A fixed order of positions that repeats differently for writes and deletes.
      for (; !stop; writes += 1) {
        const cx = writes * 7 % 24, cy = writes * 5 % 24, at = [cx * 4, cy * 4] as const;
        if (writes % 5 === 4) {
          const commit = await writer.transactionWithResult(async (tx) => {
            await tx.setBlock(at[0], at[1], { n: writes }, { table });
            await tx.deleteBlock((cx + 1) % 24 * 4, at[1], { table });
          });
          committed(commit?.version);
        } else if (writes % 2 === 0) committed(await writer.setBlock(at[0], at[1], { n: writes, label: `w${writes}` }, { table }));
        else committed(await writer.deleteBlock(at[0], at[1], { table }));
      }
    };
    let area = { cx0: 0, cy0: 0, cx1: 15, cy1: 15 };
    // The version that the caller has of each chunk, from the first load on.
    const versions = new Map<string, bigint>();
    const seen = (event: ChunkAreaEvent) => {
      if (event.kind === "load" || event.kind === "change") for (const { cx, cy, version } of event.chunks) {
        assert.ok(version > (versions.get(`${cx},${cy}`) ?? 0n), `chunk ${cx} ${cy} repeats version ${version}`);
        versions.set(`${cx},${cy}`, version);
      }
      // A chunk that comes back is loaded again, maybe at the same version.
      if (event.kind === "move") for (const { cx, cy } of event.released) versions.delete(`${cx},${cy}`);
      assert.notEqual(event.kind, "reset");
    };
    let duringMoves = 0;
    for (let round = 0; round < 6; round += 1) {
      stop = false;
      const writing = write();
      // Small pages, so that writes commit between two of them.
      if (subscription === undefined) {
        subscription = await reader.subscribeArea(table, { area, pageSize: 8, ...fast });
        assert.ok(atFirstPage >= 0 && writes >= atFirstPage + 2, "no write ran during the first load");
        for (const { cx, cy, version } of subscription.chunks()) versions.set(`${cx},${cy}`, version);
      } else {
        area = { cx0: round, cy0: round % 3, cx1: 15 + round, cy1: 15 + round % 3 };
        subscription.move({ area });
        while (subscription.areas.area!.cx0 !== round) seen((await subscription.next()).value);
        const before = last;
        while (!subscription.complete) seen((await subscription.next()).value);
        if (last > before) duringMoves += 1;
      }
      for (let events = 0; events < 40 || !subscription.complete; events += 1) seen((await subscription.next()).value);
      stop = true;
      await writing;
      await settle(subscription, last, seen);
      await compare(subscription, client, area);
    }
    assert.ok(duringMoves > 0, "no write ran while a move was loading");
  } finally {
    await subscription?.close();
    await Promise.all([reader.close(), writer.close(), client.close()]);
    proxy.close();
    await server.stop();
  }
});

test("area subscription: a lost connection, expired history and a new column", { timeout: 60000 }, async () => {
  // No history outlives the last watch, so a reconnect cannot continue.
  const server = await startServer({ feedLingerMs: 0 });
  const client = await connectUri(server.uri);
  let subscription: ChunkAreaSubscription | undefined;
  try {
    await client.createTable(table, { columns: [{ name: "n", type: "u32" }], chunk: { width: 4, height: 4 } });
    for (let cx = 0; cx < 8; cx += 1) await client.setBlock(cx * 4, 0, { n: cx }, { table });
    const area = { cx0: 0, cy0: 0, cx1: 5, cy1: 0 };
    subscription = await client.subscribeArea(table, { area, ...fast });
    assert.equal(subscription.size, 6);
    const own = client.serverInfo()!.connectionId;
    for (const { id } of await client.showConnections()) if (id !== own) await client.killConnection(id);
    await client.deleteBlock(0, 0, { table });
    let revision = await client.setBlock(4, 0, { n: 100 }, { table });
    const kinds: string[] = [];
    const note = (event: ChunkAreaEvent) => { kinds.push(event.kind === "reset" ? event.reason : event.kind); };
    await settle(subscription, revision, note);
    assert.ok(kinds.includes("resync"), kinds.join(" "));
    await compare(subscription, client, area);
    assert.equal(subscription.get(0, 0), undefined);

    kinds.length = 0;
    await client.alterTable(table, { kind: "addColumn", column: { name: "extra", type: "u8", default: 7 } });
    revision = await client.setBlock(4, 0, { n: 101, extra: 8 }, { table });
    await settle(subscription, revision, note);
    assert.ok(kinds.includes("schema"), kinds.join(" "));
    await compare(subscription, client, area);
    assert.equal(subscription.get(2, 0)!.decode().columns.extra[0], 7);

    // The volume of a three-axis table follows the same path.
    await client.createTable("volume", { columns: [{ name: "n", type: "u8" }], chunk: { width: 2, height: 2, depth: 2 } });
    await client.setBlock3D(0, 0, 0, { n: 1 }, { table: "volume" });
    const volume = await client.subscribeArea("volume", { area3D: { cx0: 0, cy0: 0, cz0: 0, cx1: 1, cy1: 1, cz1: 1 }, columns: ["n"] });
    try {
      await client.setBlock3D(2, 2, 2, { n: 2 }, { table: "volume" });
      await client.setBlock3D(4, 0, 0, { n: 3 }, { table: "volume" });
      revision = await client.deleteBlock3D(0, 0, 0, { table: "volume" });
      await settle(volume, revision);
      assert.deepEqual([...volume.chunks()].map(({ cx, cy, cz }) => [cx, cy, cz]), [[1n, 1n, 1n]]);
    } finally { await volume.close(); }
  } finally { await subscription?.close(); await client.close(); await server.stop(); }
});
