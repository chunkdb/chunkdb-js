import assert from "node:assert/strict";
import test from "node:test";

import { ChunkClient, ChunkConnectionError, ChunkInvalidArgumentError, ChunkOutcomeUnknownError, ChunkPool, ChunkProtocolError, connect } from "../src/index";
import { fast, group, identity, index, refused, show, type Member } from "./group-fixture";
import { bulk, map } from "./wire-fixtures";

const alter = "ALTER REPLICATION GROUP";
const transferred = (leader: string, term: number) => map({
  leader_id: bulk(leader), leader_endpoint: bulk(`chunks://${leader}.example:4242/`), term: index(term), later: "*0\r\n",
});

// The changes that only the leader of a group takes, with the reply that a client accepts.
const changes: Record<string, string> = {
  "CREATE SLOT 'consumer' ON t": "+OK\r\n",
  "DROP SLOT IF EXISTS 'consumer' ON t": "+OK\r\n",
  "CREATE TABLE other (id u8) CHUNK 2 x 2": "+OK\r\n",
  "ALTER TABLE t ADD COLUMN IF NOT EXISTS n u8 DEFAULT 0": "+OK\r\n",
  "DROP TABLE IF EXISTS other": "+OK\r\n",
  "SWAP TABLES t, other": "+OK\r\n",
  "CREATE INDEX IF NOT EXISTS by_h ON t (h)": "+OK\r\n",
  "DROP INDEX IF EXISTS by_h ON t": "+OK\r\n",
  "COMPACT TOMBSTONES t BEFORE 3": ":3\r\n",
  "ENABLE FEATURE 'messages'": "+OK\r\n",
  "CREATE USER other VERIFIER 'v'": "+OK\r\n",
  "GRANT READ ON t TO other": "+OK\r\n",
  "REVOKE READ ON t FROM other": "+OK\r\n",
  "DROP USER IF EXISTS other": "+OK\r\n",
  "MIGRATE 'one' DROP TABLE other": "+applied\r\n",
  [`${alter} REMOVE MEMBER 'c' AT CONFIGURATION 7`]: "+OK\r\n",
  [`${alter} REPLACE MEMBER 'c' WITH 'd'`]: "+OK\r\n",
  "alter replication group transfer leadership to 'b'": transferred("b", 2),
};

test("every change of a group goes to the leader, once more after a refusal and never after an unknown outcome", { timeout: 20_000 }, async (t) => {
  const { state, options, lines } = await group(t, "a");
  let reply = "";
  state.respond = (member, line) => {
    if (!(line in changes)) return undefined;
    if (member !== state.leader) return refused("not_leader");
    if (reply === "") return changes[line];
    const answer = reply;
    reply = "";
    state.leader = member === "a" ? "b" : "a";
    state.term++;
    return answer;
  };
  const client = await connect({ ...options, managedGroup: { ...fast, readPreference: "prefer_follower" } });
  t.after(() => client.close());
  const sent = (statement: string) => [...lines("a"), ...lines("b")].filter((line) => line === statement).length;
  for (const statement of Object.keys(changes)) {
    reply = refused("not_leader leader_id=b leader_endpoint=chunks://b.example:4242/");
    await client.execute(statement);
    assert.equal(sent(statement), 2, statement);
    reply = "-ERR OUTCOME_UNKNOWN stage=replication_quorum reason=quorum_timeout not confirmed\r\n";
    await assert.rejects(client.execute(statement), (error) => error instanceof ChunkOutcomeUnknownError && error.stage === "replication_quorum", statement);
    assert.equal(sent(statement), 3, statement);
  }
});

test("member changes render their options and keep the reasons of the server", async (t) => {
  const { state, options, lines } = await group(t);
  let reason = "";
  state.respond = (_, line) => !line.startsWith(alter) ? undefined : reason === "" ? "+OK\r\n" : refused(reason);
  const pool = new ChunkPool({ ...options, maxConnections: 1 });
  t.after(() => pool.close());
  const at = { atConfiguration: 1841n };
  await pool.addReplicationMember("db-1");
  await pool.addReplicationMember("d", at);
  await pool.removeReplicationMember("c", at);
  await pool.replaceReplicationMember("c");
  await pool.replaceReplicationMember("c", { successor: "d", ...at });
  assert.deepEqual(lines("b"), ["ADD MEMBER 'db-1'", "ADD MEMBER 'd' AT CONFIGURATION 1841", "REMOVE MEMBER 'c' AT CONFIGURATION 1841",
    "REPLACE MEMBER 'c'", "REPLACE MEMBER 'c' WITH 'd' AT CONFIGURATION 1841"].map((change) => `${alter} ${change}`));
  for (reason of ["configuration_changed", "would_lose_quorum", "leader_removal", "member_alive", "no_replacement", "ambiguous_replacement",
    "group_full", "membership_pending", "unknown_member", "invalid_membership", "learner_behind"]) {
    const before = lines("b").length;
    await assert.rejects(pool.replaceReplicationMember("c", at), (error) => error instanceof ChunkInvalidArgumentError && error.reason === reason);
    assert.equal(lines("b").length, before + 1);
  }
  const before = lines("b").length;
  for (const bad of [pool.addReplicationMember("d", { atConfiguration: 0n }), pool.replaceReplicationMember("C'"),
    pool.replaceReplicationMember("c", { successor: "D" }), pool.replaceReplicationMember("c", { successor: "c" }), pool.transferReplicationLeadership("_b")]) {
    await assert.rejects(bad, ChunkProtocolError);
  }
  assert.equal(lines("b").length, before);
});

test("a transfer returns the new leader, and the next write goes there without a refusal", async (t) => {
  const { state, options, lines } = await group(t, "a");
  state.respond = (_, line) => {
    if (line !== `${alter} TRANSFER LEADERSHIP TO 'b'`) return undefined;
    if (state.leader === "a") state.term++;
    state.leader = "b";
    return transferred("b", 2);
  };
  const client = await connect(options);
  t.after(() => client.close());
  const expected = { leaderId: "b", leaderEndpoint: "chunks://b.example:4242/", term: 2n };
  assert.deepEqual(await client.transferReplicationLeadership("b"), expected);
  // The repeat of a caller that lost the first reply.
  assert.deepEqual(await client.transferReplicationLeadership("b"), expected);
  await client.execute("SET BLOCK 0 0 IN t h = 1");
  assert.deepEqual(lines("a"), [`${alter} TRANSFER LEADERSHIP TO 'b'`]);
  assert.deepEqual(lines("b"), [`${alter} TRANSFER LEADERSHIP TO 'b'`, "SET BLOCK 0 0 IN t h = 1"]);
});

for (const { name, target, reply, moves, sent, reason, stage } of [
  { name: "a named transfer follows the leader", target: "b", reply: "not_leader", moves: true, sent: [1, 1] },
  { name: "a transfer without a name is not repeated on another leader", reply: "not_leader leader_id=b leader_endpoint=", moves: true, sent: [1, 0], reason: "not_leader" },
  { name: "a transfer without a name is repeated on the same leader", reply: "stale_term", moves: false, sent: [2, 0] },
  { name: "a failed transfer is final", target: "b", reply: "transfer_failed", moves: false, sent: [1, 0], reason: "transfer_failed" },
  { name: "an unknown transfer is returned", target: "b", stage: "replication_transfer", moves: true, sent: [1, 0] },
] as const) {
  for (const raw of [false, true]) {
    test(`${name}${raw ? " through execute" : ""}`, async (t) => {
      const { state, options, lines } = await group(t, "a");
      const statement = `${alter} TRANSFER LEADERSHIP${target ? ` TO '${target}'` : ""}`;
      state.respond = (member: Member, line) => {
        if (line !== statement) return undefined;
        if (member === "b" || lines("a").length > 1) return transferred("b", 2);
        if (moves) state.leader = "b";
        state.term++;
        return stage ? `-ERR OUTCOME_UNKNOWN stage=${stage} no new leader is known yet\r\n` : refused(reply!);
      };
      const client = await connect(options);
      t.after(() => client.close());
      const call = raw ? client.execute(statement) : client.transferReplicationLeadership(target);
      if (stage) await assert.rejects(call, (error) => error instanceof ChunkOutcomeUnknownError && error.stage === stage && error.retryClass === "unknown_outcome");
      else if (reason) await assert.rejects(call, { reason });
      else await call;
      assert.deepEqual([lines("a").length, lines("b").length], sent);
    });
  }
}

test("the leader's view of the group is read from the leader whatever the read preference", async (t) => {
  const { state, options, list, address } = await group(t, "a");
  state.modify = (member, hello, entries) => {
    if (hello || member !== state.leader) return;
    const other = member === "a" ? "b" : "a";
    Object.assign(entries, { durable_index: index(6), applied_durable_index: index(5), failures_tolerated: index(1),
      // In the order of the identities, not of the names.
      joining: list(["b", "a"]).replace(identity("b"), identity("b", 2)).replace(identity("a"), identity("a", 3)),
      progress: `*1\r\n${map({ member_id: bulk(other), identity: bulk(identity(other)), connected: "#t\r\n", matched_index: index(6),
        applied_index: index(4), needs_snapshot: "#f\r\n", later: "_\r\n" })}` });
  };
  const client = await connect({ ...options, managedGroup: { ...fast, readPreference: "follower" } });
  t.after(() => client.close());
  const own = await client.showReplicationGroup();
  assert.ok(own.state === "bootstrapped" && own.memberId === "b" && own.failuresTolerated === undefined && own.joining === undefined);
  const leader = await client.showReplicationGroup({ leader: true });
  assert.ok(leader.state === "bootstrapped" && leader.memberId === "a");
  assert.equal(leader.failuresTolerated, 1);
  assert.deepEqual(leader.joining?.map(({ memberId, identity }) => [memberId, identity]), [["b", identity("b", 2)], ["a", identity("a", 3)]]);
  assert.equal(leader.progress?.[0].appliedIndex, 4n);
  // The open session learns from the reply that its member does not lead any more.
  state.leader = "b";
  state.term++;
  const next = await client.showReplicationGroup({ leader: true });
  assert.ok(next.state === "bootstrapped" && next.memberId === "b");
  const direct = new ChunkClient({ ...options, ...address("a"), addresses: undefined, managedGroup: undefined, tls: true });
  t.after(() => direct.close());
  await assert.rejects(direct.showReplicationGroup({ leader: true }), (error) => error instanceof ChunkConnectionError && /"b" as the leader/.test(error.message));
  assert.equal(show, "SHOW REPLICATION GROUP");
});
