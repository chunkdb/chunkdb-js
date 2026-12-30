import assert from "node:assert/strict";
import test from "node:test";

import { ChunkClient, ChunkProtocolError, type ChunkReplicationGroup } from "../src/index";
import { FAKE_HELLO, startFakeServer } from "./fake-server";
import { array, bulk, EPOCH, integer, map, NULL } from "./wire-fixtures";

const no = "#f\r\n", own = "a".repeat(32), old = "c".repeat(32), fresh = "e".repeat(32);
const member = (id: string, identity: string, extra: Record<string, string> = {}) =>
  map({ member_id: bulk(id), identity: bulk(identity), endpoint: bulk(`chunks://${id}.example:4242/`), later: map({}), ...extra });
const progress = (extra: Record<string, string> = {}) => map({ member_id: bulk("b"), identity: bulk("b".repeat(32)), connected: no,
  matched_index: integer(0), applied_index: integer(0), needs_snapshot: no, later: array(integer(1)), ...extra });
const change = (kind: string, state: string, extra: Record<string, string> = {}) =>
  map({ kind: bulk(kind), state: bulk(state), later: array(integer(1)), ...extra });
const c = { member_id: bulk("c"), identity: bulk(old) };

async function shown(extra: Record<string, string>): Promise<Extract<ChunkReplicationGroup, { state: "bootstrapped" }>> {
  const reply = map({ state: bulk("bootstrapped"), writes_fenced: no, group_id: bulk(EPOCH), member_id: bulk("a"), identity: bulk(own),
    genesis: bulk("b".repeat(64)), configuration_index: integer(7), term: integer(2), role: bulk("leader"), leader_id: bulk("a"),
    leader_endpoint: bulk("chunks://a.example:4242/"), voters: array(member("a", own)), ...extra });
  const server = await startFakeServer(({ line }) => line === "HELLO 3" ? FAKE_HELLO : reply);
  const client = new ChunkClient({ port: server.port });
  try {
    const group = await client.showReplicationGroup();
    assert.ok(group.state === "bootstrapped");
    return group;
  } finally { await client.close(); await server.close(); }
}

test("a group tells a field that is missing from an empty one", async () => {
  // An earlier server, or a member that does not lead.
  const without = await shown({ progress: array(progress()) });
  for (const name of ["entryVersion", "knownFeatures", "logEntryVersion", "logFeatures", "pendingChanges", "peerSecretDigests"]) {
    assert.equal(name in without, false, name);
  }
  assert.equal("entryVersion" in without.progress![0] || "knownFeatures" in without.progress![0], false);
  const empty = await shown({ pending_changes: array(), peer_secret_digests: array() });
  assert.deepEqual([empty.pendingChanges, empty.peerSecretDigests], [[], []]);
});

test("a group reports versions, pending changes and secret digests, also of kinds and states that a later server adds", async () => {
  const most = (1n << 64n) - 1n;
  const group = await shown({
    entry_version: integer(1), known_features: integer(most), log_entry_version: integer(1), log_features: integer(7), later: NULL,
    progress: array(progress({ entry_version: integer(1), known_features: integer(7) }), progress({ entry_version: NULL, known_features: NULL })),
    peer_secret_digests: array(bulk("first"), bulk("second")),
    pending_changes: array(
      change("replace", "joint", { ...c, successor_id: bulk("c"), successor_identity: bulk(fresh), from_configuration: integer(7) }),
      change("remove", "proposed", { ...c, from_configuration: NULL }),
      change("add", "later_state", { ...c, from_configuration: integer(most) }),
      change("later_kind", "later_state", { member_id: bulk("c"), identity: integer(4), from_configuration: bulk("x") }),
      change("later_kind", "proposed")),
  });
  assert.deepEqual([group.entryVersion, group.knownFeatures, group.logEntryVersion, group.logFeatures], [1n, most, 1n, 7n]);
  assert.deepEqual(group.progress!.map(({ entryVersion, knownFeatures }) => [entryVersion, knownFeatures]), [[1n, 7n], [null, null]]);
  assert.deepEqual(group.peerSecretDigests, ["first", "second"]);
  assert.deepEqual(group.pendingChanges, [
    { kind: "replace", state: "joint", memberId: "c", identity: old, successorId: "c", successorIdentity: fresh, fromConfiguration: 7n },
    { kind: "remove", state: "proposed", memberId: "c", identity: old, fromConfiguration: null },
    { kind: "add", state: "later_state", memberId: "c", identity: old, fromConfiguration: most },
    { kind: "later_kind", state: "later_state", memberId: "c", fromConfiguration: null },
    { kind: "later_kind", state: "proposed", fromConfiguration: null },
  ]);
});

// The form that a server of this version sends.
const copied = (extra: Record<string, string> = {}) => map({ state: bulk("copying"), bytes: integer(734003200), total_bytes: integer(2147483648n),
  files: integer(812), total_files: integer(2400), failed_tries: integer(1), idle_ms: integer(140), ...extra });

test("a member says how far its copy is, and the leader says it of the others", async () => {
  const running = { state: "copying", bytes: 734003200n, totalBytes: 2147483648n, files: 812n, totalFiles: 2400n, failedTries: 1, idleMs: 140 };
  const cases: Array<[string, object | null]> = [
    [NULL, null], [copied({ later: array() }), running], [copied({ state: bulk("later_state") }), { ...running, state: "later_state" }],
    [copied({ state: bulk("waiting"), bytes: integer(0), total_bytes: NULL, files: integer(0), total_files: NULL, failed_tries: integer(0), idle_ms: integer(0) }),
      { state: "waiting", bytes: 0n, totalBytes: null, files: 0n, totalFiles: null, failedTries: 0, idleMs: 0 }],
  ];
  for (const [copy, expected] of cases) {
    const own = await shown({ copy, progress: array(progress()) });
    assert.deepEqual(own.copy, expected);
    assert.equal("copy" in own.progress![0], false);
    const other = await shown({ progress: array(progress({ copy })) });
    assert.deepEqual(other.progress![0].copy, expected);
    assert.equal("copy" in other, false);
  }
});

test("a learner says whether it wants a vote", async () => {
  const group = await shown({ learners: array(member("c", old, { wants_vote: "#t\r\n" }), member("d", fresh, { wants_vote: no }), member("e", EPOCH)) });
  assert.deepEqual(group.learners!.map((learner) => learner.wantsVote), [true, false, undefined]);
  assert.equal("wantsVote" in group.learners![2] || "wantsVote" in group.voters[0], false);
});

test("a malformed group report is refused", async () => {
  for (const [name, extra] of Object.entries<Record<string, string>>({
    "wish for a vote as text": { learners: array(member("c", old, { wants_vote: bulk("yes") })) },
    "negative version": { entry_version: integer(-1) },
    "features as text": { log_features: bulk("7") },
    "version of a member": { progress: array(progress({ entry_version: bulk("1") })) },
    "changes as a map": { pending_changes: map({}) },
    "change without a kind": { pending_changes: array(map({ state: bulk("joint") })) },
    "change without a state": { pending_changes: array(map({ kind: bulk("later_kind") })) },
    "removal of nobody": { pending_changes: array(change("remove", "proposed")) },
    "replacement by nobody": { pending_changes: array(change("replace", "joint", c)) },
    "configuration index as text": { pending_changes: array(change("remove", "proposed", { ...c, from_configuration: bulk("7") })) },
    "copy as text": { copy: bulk("copying") },
    "copy without a state": { copy: map({ bytes: integer(1) }) },
    "copy with negative bytes": { copy: copied({ bytes: integer(-1) }) },
    "copy of a member with a total as text": { progress: array(progress({ copy: copied({ total_files: bulk("2400") }) })) },
    "digests as text": { peer_secret_digests: bulk("first") },
    "digest that is not a string": { peer_secret_digests: array(integer(1)) },
  })) await assert.rejects(shown(extra), ChunkProtocolError, name);
});
