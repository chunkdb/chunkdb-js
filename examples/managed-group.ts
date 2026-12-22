import { ChunkInvalidArgumentError, ChunkOutcomeUnknownError, connectUri } from "../src/index";

// Set CHUNKDB_URI to a chunks:// URI with one or more seed addresses and the
// table from basic.ts, for example chunks://bot:PASSWORD@a.example:4242,b.example:4242/world
const client = await connectUri(process.env.CHUNKDB_URI!, {
  managedGroup: { groupId: process.env.CHUNKDB_GROUP_ID, readPreference: "any" },
});
try {
  const group = await client.showReplicationGroup();
  if (group.state === "bootstrapped") {
    console.log({ member: group.memberId, role: group.role, leader: group.leaderId, term: group.term });
    console.log(group.voters.map(({ memberId, endpoint }) => ({ memberId, endpoint })));
  }
  if (client.defaultTable()) {
    console.log(await client.getBlock(10, 4));
    try {
      // Goes to the leader. A refusal by a former leader is retried once.
      console.log(await client.setBlock(10, 4, { id: 23 }));
    } catch (error) {
      if (error instanceof ChunkOutcomeUnknownError) {
        // The write may still commit. Check the block on the leader before writing again.
        console.log("unknown outcome", error.stage, error.reason);
      } else if (error instanceof ChunkInvalidArgumentError && error.reason === "replication_fenced") {
        console.log("this group does not accept table writes");
      } else {
        throw error;
      }
    }
  }
} finally {
  await client.close();
}
