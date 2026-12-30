import { connectUri } from "@chunkdb/client";

const table = "world_player";
const side = 16; // blocks on each side of a chunk
const view = 1; // chunks that the player sees on each side of its own

const around = (x: number, y: number) => {
  const cx = Math.floor(x / side), cy = Math.floor(y / side);
  return { area: { cx0: cx - view, cy0: cy - view, cx1: cx + view, cy1: cy + view } };
};

const client = await connectUri(process.env.CHUNKDB_URI!);
try {
  await client.migrate([{ name: "world_player_table", statement: `CREATE TABLE ${table} (tile u8) CHUNK 16 x 16` }]);
  for (let cx = 0; cx < 5; cx += 1) await client.setBlock(cx * side, 0, { tile: cx + 1 }, { table });

  let x = 24;
  const y = 0;
  const world = await client.subscribeArea(table, around(x, y));
  console.log(`player at ${x} ${y} sees ${world.size} chunks`);
  // Another player changes a visible block.
  await client.setBlock(32, 0, { tile: 9 }, { table });
  let moved = false;
  for await (const event of world) {
    if (event.kind === "change") {
      for (const { cx, cy, chunk } of event.chunks) console.log(`chunk ${cx} ${cy} changed: tile ${chunk?.decode().columns.tile[0]}`);
      // move() returns at once. The events report what left and what came into view.
      x += side;
      world.move(around(x, y));
    } else if (event.kind === "move") {
      moved = true;
      for (const { cx, cy } of event.released) console.log(`chunk ${cx} ${cy} left`);
    } else if (event.kind === "load") {
      for (const { cx, cy } of event.chunks) console.log(`chunk ${cx} ${cy} loaded`);
    } else if (event.kind === "reset") {
      // The cache is empty. Load events fill it again.
      console.log(`world reset: ${event.reason}`);
    }
    if (moved && world.complete) break;
  }
  console.log(`player at ${x} ${y} sees ${world.size} chunks`);
} finally {
  await client.close();
}
