import { connectUri } from "../src/index";

// Set CHUNKDB_URI to a chunks:// URI with one or more seed addresses.
const client = await connectUri(process.env.CHUNKDB_URI!, {
  managedGroup: { groupId: process.env.CHUNKDB_GROUP_ID, readPreference: "any" },
});
try {
  const group = await client.showReplicationGroup();
  if (group.state === "bootstrapped") {
    console.log({ member: group.memberId, role: group.role, leader: group.leaderId, term: group.term });
    console.log(group.voters.map(({ memberId, endpoint }) => ({ memberId, endpoint })));
  }
  if (client.defaultTable()) console.log(await client.getBlock(0, 0));
} finally {
  await client.close();
}
