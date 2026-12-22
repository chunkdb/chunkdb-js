import { randomUUID } from "node:crypto";
import { ChunkError, connectUri } from "../src/index";

// Set CHUNKDB_URI to one server, for example chunk://admin:change-me@127.0.0.1:4242/world
// with the table from basic.ts.
const client = await connectUri(process.env.CHUNKDB_URI!);
// A new random ID for each write or transaction. Log it with the operation.
const id = randomUUID();
try {
  // After a lost reply the client sends the same write again, up to five
  // times. The server applies it once.
  const version = await client.setBlock(10, 4, { id: 23, light: 15 }, { id, idRetries: 5 });
  console.log("written, version", version);
} catch (error) {
  if (!(error instanceof ChunkError) || error.retryClass !== "unknown_outcome") throw error;
  // The server did not come back in time. Look the ID up later.
  console.log("unknown outcome, request", id);
}
console.log("known commit", await client.showCommit(id));
await client.close();
