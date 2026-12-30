import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import {
  afterLatest, afterPosition, ChunkClient, ChunkConnectionError, ChunkInvalidArgumentError, ChunkOutcomeUnknownError, ChunkPool,
  ChunkProtocolError, ChunkStatementTimeoutError, connect, type ChunkClientOptions, type ChunkReadPreference,
} from "../src/index";
import { cutAfter, READ_POSITIONS } from "../src/read-positions";
import { describeReply, startFakeServer } from "./fake-server";
import { fast, group, id, ordinary, refused, type Member } from "./group-fixture";
import { array, bulk, EPOCH, extendMap, fields, helloWith, integer, map, NULL } from "./wire-fixtures";

const text = (index: number, groupId = id) => `1:${groupId}:1:${index}`;
const attribute = (index: number, groupId = id) => "|2\r\n" + fields({ position: bulk(text(index, groupId)), position_index: integer(index) });
const after = (index: number, statement: string) => `AFTER POSITION '${text(index)}' WITHIN 1000 ${statement}`;
const latest = (statement: string) => `AFTER LATEST WITHIN 1000 ${statement}`;
const WRITE = "SET BLOCK 0 0 IN t h = 1";
const READ = "GET BLOCK 0 0 FROM t COLUMNS id, h";
const LOST = Symbol("lost");

// The members apply the log separately. A write adds an entry, and a follower
// has it only after `applied` says so. `answer` can replace a reply.
async function positions(t: TestContext, readPreference: ChunkReadPreference, options: ChunkClientOptions = {}) {
  const base = await group(t, "a");
  const applied: Record<Member, number> = { a: 1, b: 1 };
  const hooks: { answer?: (member: Member, statement: string) => string | typeof LOST | undefined } = {};
  base.state.features = [READ_POSITIONS];
  base.state.respond = (member, line, socket) => {
    if (line === "SHOW REPLICATION GROUP") return undefined;
    const { statement, after: need } = cutAfter(line);
    if (need?.latest && base.state.leader !== member) return refused("not_leader");
    const index = Number(/:(\d+)'/.exec(need?.raw ?? "")?.[1] ?? 0);
    if (index > applied[member]) {
      return `-ERR TIMEOUT reason=position_timeout applied=false applied_index=${applied[member]} behind\r\n`;
    }
    const custom = hooks.answer?.(member, statement);
    if (custom === LOST) {
      socket.destroy();
      return null;
    }
    if (custom !== undefined) return custom;
    if (statement.startsWith("SET ")) applied[member]++;
    const reply = statement === "SHOW TABLES" ? array(bulk("t")) : statement === "BEGIN READ ONLY" ? "+OK\r\n" :
      statement === "COMMIT" ? NULL : ordinary(member, statement);
    return attribute(applied[member]) + reply;
  };
  const settings: ChunkClientOptions = { ...base.options, readOwnWrites: true, managedGroup: { ...fast, readPreference }, ...options };
  const client = new ChunkClient(settings);
  t.after(() => client.close());
  const lines = (member: Member) => base.lines(member).filter((line) => !line.includes("DESCRIBE"));
  return { ...base, applied, hooks, settings, client, lines };
}

test("a read on a follower requires the position of the last write", async (t) => {
  const { client, applied, lines, servers } = await positions(t, "prefer_follower");
  assert.equal(client.readPosition(), undefined);
  await client.execute(WRITE);
  assert.deepEqual(client.readPosition(), { text: text(2), index: 2n, groupId: id });
  applied.b = 5;
  assert.deepEqual(await client.getBlock(0, 0), { id: 1, h: 3 });
  assert.deepEqual(await client.getBlock(0, 0), { id: 1, h: 3 });
  // A probe of one server does not wait.
  await client.ping();
  assert.deepEqual(lines("a"), [WRITE]);
  assert.deepEqual(lines("b"), [after(5, READ), after(5, READ), "PING"]);
  assert.ok(servers.b.requests.some(({ line }) => line === after(2, "DESCRIBE t")));
  assert.ok(servers.a.requests[0].line.endsWith(" WITH positions = TRUE"));
});

for (const refusal of [undefined, "BUSY reason=read_wait_budget", "INVALID_ARGUMENT reason=position_version", "INVALID_ARGUMENT reason=replication_fenced"]) {
  test(`a read moves to the leader after ${refusal ?? "position_timeout"}`, async (t) => {
    const { client, applied, hooks, lines } = await positions(t, "prefer_follower");
    await client.execute(WRITE);
    if (refusal !== undefined) {
      applied.b = 2;
      hooks.answer = (member) => member === "b" ? `-ERR ${refusal} refused\r\n` : undefined;
    }
    assert.deepEqual(await client.getBlock(0, 0), { id: 1, h: 2 });
    assert.deepEqual(lines("a"), [WRITE, after(2, READ)]);
    if (refusal !== undefined) return;
    // The next reads do not wait for the same member again.
    assert.deepEqual(await client.listTables(), ["t"]);
    assert.equal(lines("a").at(-1), after(2, "SHOW TABLES"));
    assert.deepEqual(lines("b"), []);
  });
}

test("reads that overlap move to the leader together", async (t) => {
  const { client, lines } = await positions(t, "prefer_follower");
  await client.execute(WRITE);
  const rows = await Promise.all([client.getBlock(0, 0), client.getBlock(0, 0), client.listTables()]);
  assert.deepEqual(rows, [{ id: 1, h: 2 }, { id: 1, h: 2 }, ["t"]]);
  assert.equal(lines("a").length, 4);
});

for (const preference of ["follower", "leader"] as const) {
  test(`position_timeout reaches the caller with the preference ${preference}`, async (t) => {
    const { client, servers } = await positions(t, preference);
    await assert.rejects(afterPosition(text(9), () => client.getBlock(0, 0)), (error) =>
      error instanceof ChunkStatementTimeoutError && error.reason === "position_timeout" && error.keys.applied_index === "1");
    const dialed = servers.a.connections + servers.b.connections;
    assert.equal((await client.getBlock(0, 0))?.id, 1);
    assert.equal(servers.a.connections + servers.b.connections, dialed);
  });
}

test("the position goes along to the next leader", async (t) => {
  const { state, client, applied, lines } = await positions(t, "leader");
  await client.execute(WRITE);
  applied.b = 2;
  state.leader = "b";
  state.term++;
  await client.showReplicationGroup();
  assert.deepEqual(await client.getBlock(0, 0), { id: 1, h: 3 });
  assert.deepEqual(lines("b"), [after(2, READ)]);
});

test("the clients of a pool share one position and a lease stays on the leader", async (t) => {
  const { settings, applied, lines } = await positions(t, "prefer_follower");
  const pool = new ChunkPool({ ...settings, maxConnections: 3 });
  t.after(() => pool.close());
  await pool.withClient(async (writer) => {
    await writer.execute(WRITE);
    applied.b = 2;
    await pool.getBlock(0, 0);
  });
  assert.equal(pool.readPosition()?.index, 2n);
  assert.deepEqual(lines("b"), [after(2, READ)]);
  await assert.rejects(pool.withClient((client) => afterPosition(text(9), () => client.getBlock(0, 0))), ChunkStatementTimeoutError);
  await Promise.all([1, 2, 3, 4].map(async () => {
    await pool.execute(WRITE);
    await pool.getBlock(0, 0);
  }));
  assert.equal(pool.readPosition()?.index, 6n);
  // The requirement of one call does not leak to calls that wait for the same client.
  const single = new ChunkPool({ ...settings, readOwnWrites: false, managedGroup: { ...fast }, maxConnections: 1 });
  t.after(() => single.close());
  await Promise.all([single.listTables(), afterLatest(() => single.ping()), single.listTables()]);
  assert.deepEqual(lines("a").slice(-3), ["SHOW TABLES", latest("PING"), "SHOW TABLES"]);
});

test("a requirement stays with its own call on a shared client", async (t) => {
  const { settings, lines } = await positions(t, "leader");
  const client = await connect({ ...settings, readOwnWrites: false, pipelineDepth: 1 });
  t.after(() => client.close());
  await Promise.all([client.listTables(), afterLatest(() => client.ping()), client.listTables(), afterPosition(text(1), () => client.listTables())]);
  assert.deepEqual(lines("a"), ["SHOW TABLES", latest("PING"), "SHOW TABLES", after(1, "SHOW TABLES")]);
});

test("a transaction requires the position at BEGIN and only there", async (t) => {
  const { client, applied, lines } = await positions(t, "prefer_follower");
  await client.execute(WRITE);
  applied.b = 2;
  let calls = 0;
  const read = (readOnly: boolean) => client.transaction(async (tx) => {
    calls++;
    await tx.getBlock(0, 0);
  }, { readOnly });
  await read(true);
  await client.execute(WRITE);
  // The follower lacks the second write, so BEGIN moves to the leader.
  await read(true);
  await read(false);
  assert.equal(calls, 3);
  assert.deepEqual(lines("b"), [after(2, "BEGIN READ ONLY"), READ, "COMMIT", after(3, "BEGIN READ ONLY")]);
  assert.deepEqual(lines("a"), [WRITE, WRITE, after(3, "BEGIN READ ONLY"), READ, "COMMIT", after(3, "BEGIN"), READ, "COMMIT"]);
  await afterLatest(() => client.transaction(() => {}));
  assert.equal(lines("a").at(-2), latest("BEGIN"));
});

test("a raw transaction requires the position at BEGIN and only there", async (t) => {
  const { client, lines } = await positions(t, "leader");
  await client.execute(WRITE);
  for (const statement of ["BEGIN", READ, "COMMIT"]) await client.execute(statement);
  assert.deepEqual(lines("a"), [WRITE, after(2, "BEGIN"), READ, "COMMIT"]);
});

test("pages of a scan never go back", async (t) => {
  const { client, applied, hooks, lines } = await positions(t, "prefer_follower");
  let page = 0;
  hooks.answer = (member, statement) => {
    if (statement === "DESCRIBE t") return attribute(applied[member]) + extendMap(describeReply("u16"), { epoch: bulk(EPOCH) });
    if (!statement.startsWith("SCAN ")) return undefined;
    page++;
    applied[member] += 2;
    return attribute(applied[member]) + map({ chunks: array(array(integer(page), integer(0), integer(4))),
      more: page < 3 ? "#t\r\n" : "#f\r\n", epoch: bulk(EPOCH), position: integer(9), retained_deletion_floor: integer(0) });
  };
  const seen: number[] = [];
  for await (const { cx } of client.scanAllChunks({ limit: 1 })) seen.push(cx);
  assert.deepEqual(seen, [1, 2, 3]);
  assert.ok(lines("b")[1].startsWith(after(3, "SCAN ")));
  assert.ok(lines("b")[2].startsWith(after(5, "SCAN ")));
});

test("the latest state comes from the leader, also after an election", async (t) => {
  const { state, settings, lines } = await positions(t, "follower");
  const client = await connect({ ...settings, readOwnWrites: false });
  t.after(() => client.close());
  await afterLatest(() => client.getBlock(0, 0));
  assert.deepEqual(lines("a"), [latest(READ)]);
  state.leader = "b";
  state.term++;
  const rows = await afterLatest(() => Promise.all([client.getBlock(0, 0), client.getBlock(0, 0)]));
  assert.deepEqual(rows, [{ id: 1, h: 3 }, { id: 1, h: 3 }]);
  assert.deepEqual(lines("b"), [latest(READ), latest(READ)]);
});

test("another client can require a position without the session mode", async (t) => {
  const { client: writer, settings, applied, lines } = await positions(t, "leader");
  await writer.execute(WRITE);
  const position = writer.readPosition()!.text;
  const reader = await connect({ ...settings, readOwnWrites: false, managedGroup: { ...fast, readPreference: "follower" } });
  t.after(() => reader.close());
  await assert.rejects(afterPosition(position, () => reader.getBlock(0, 0)), { reason: "position_timeout" });
  applied.b = 2;
  await afterPosition(position, async () => {
    await reader.getBlock(0, 0);
    await reader.ping();
    // Writes need no position, and an empty one requires nothing.
    await reader.execute(WRITE);
    await afterPosition("", () => reader.ping());
    await assert.rejects(reader.showConnections(), ChunkProtocolError);
  });
  assert.deepEqual(lines("b"), [after(2, READ), after(2, "PING"), "PING"]);
  assert.equal(lines("a").at(-1), WRITE);
  for (const bad of ["a b", "a\r\nPING", "é", "a".repeat(1025)]) {
    await assert.rejects(afterPosition(bad, () => reader.ping()), ChunkProtocolError);
  }
  // The text of a caller stays inside its quotes.
  await afterPosition("x'PING", () => reader.ping()).catch(() => {});
  assert.equal(lines("b").at(-1), "AFTER POSITION 'x''PING' WITHIN 1000 PING");
});

for (const outcome of [LOST, attribute(1) + "-ERR OUTCOME_UNKNOWN stage=replication_quorum reason=quorum_timeout refused\r\n"] as const) {
  test(`after ${outcome === LOST ? "a lost reply" : "OUTCOME_UNKNOWN"} the next read asks for the latest state`, async (t) => {
    const { client, applied, hooks, lines } = await positions(t, "prefer_follower");
    hooks.answer = (member, statement) => {
      if (statement !== WRITE) return undefined;
      hooks.answer = undefined;
      applied[member] = 4;
      return outcome;
    };
    await assert.rejects(client.execute(WRITE), outcome === LOST ? ChunkConnectionError : ChunkOutcomeUnknownError);
    await client.listTables();
    applied.b = 4;
    await client.listTables();
    assert.deepEqual(lines("a"), [WRITE, latest("SHOW TABLES")]);
    assert.deepEqual(lines("b"), [after(4, "SHOW TABLES")]);
  });
}

test("a later write covers a lost one", async (t) => {
  const { client, applied, hooks, lines } = await positions(t, "prefer_follower");
  hooks.answer = (_, statement) => {
    if (statement !== WRITE) return undefined;
    hooks.answer = undefined;
    return LOST;
  };
  await assert.rejects(client.execute(WRITE), ChunkConnectionError);
  await client.execute(WRITE);
  applied.b = 2;
  await client.listTables();
  assert.deepEqual(lines("b"), [after(2, "SHOW TABLES")]);
});

test("a client that does not ask sends nothing more", async (t) => {
  const { settings, servers } = await positions(t, "prefer_follower");
  const client = await connect({ ...settings, readOwnWrites: false });
  t.after(() => client.close());
  await client.execute(WRITE);
  await client.getBlock(0, 0);
  for (const { line } of [...servers.a.requests, ...servers.b.requests]) assert.doesNotMatch(line, /AFTER|positions/);
});

test("readOwnWrites needs the feature and skips a member without it", async (t) => {
  const base = await group(t, "a");
  const client = new ChunkClient({ ...base.options, readOwnWrites: true });
  t.after(() => client.close());
  await assert.rejects(client.ping(), (error) => error instanceof ChunkConnectionError &&
    /read_positions/.test((error.cause as Error).message));

  for (const hello of [helloWith(), extendMap(helloWith(READ_POSITIONS), { not_applied: map({ positions: map({ reason: bulk("unknown_option") }) }) })]) {
    const server = await startFakeServer(({ line }) => line.startsWith("HELLO") ? hello : "+PONG\r\n");
    t.after(() => server.close());
    await assert.rejects(connect({ port: server.port, readOwnWrites: true }), /read_positions/);
  }
  const older = await startFakeServer(({ line }) => line.startsWith("HELLO") ? helloWith() : "+PONG\r\n");
  t.after(() => older.close());
  const plain = await connect({ port: older.port });
  t.after(() => plain.close());
  await assert.rejects(afterLatest(() => plain.ping()), /does not support read_positions/);
  await assert.rejects(afterPosition(text(1), () => plain.ping()), /does not support read_positions/);
  assert.equal(older.requests.length, 1);
});

test("a standalone server needs no position", async (t) => {
  const server = await startFakeServer(({ line }) => {
    if (line.startsWith("HELLO")) return helloWith(READ_POSITIONS);
    const { statement, after: need } = cutAfter(line);
    if (need !== undefined && !need.latest) return refused("position_group");
    return ordinary("a", statement);
  });
  t.after(() => server.close());
  const client = await connect({ port: server.port, table: "t", readOwnWrites: true });
  t.after(() => client.close());
  assert.equal(server.requests[0].line, "HELLO 3 WITH positions = TRUE");
  await client.setBlock(0, 0, { h: 1 });
  await client.getBlock(0, 0);
  assert.equal(server.requests.at(-1)?.line, READ);
  assert.equal(client.readPosition(), undefined);
  await afterLatest(() => client.getBlock(0, 0));
  await assert.rejects(afterPosition(text(1), () => client.getBlock(0, 0)), (error) =>
    error instanceof ChunkInvalidArgumentError && error.reason === "position_group");
  assert.equal(server.connections, 1);
});

// A restore makes a new group. The client keeps the position of the first one,
// so that its reads fail instead of missing the writes that the restore lost.
test("a position of another group is refused until a new client starts", async (t) => {
  let current = id;
  const server = await startFakeServer(({ line }) => {
    if (line.startsWith("HELLO")) return extendMap(helloWith(READ_POSITIONS), { replication: map({ role: bulk("primary"), read_only: "#f\r\n",
      group: map({ state: bulk("bootstrapped"), writes_fenced: "#t\r\n", elections_fenced: "#t\r\n", group_id: bulk(current), member_id: bulk("a"),
        identity: bulk("1".repeat(32)), genesis: bulk("b".repeat(64)), configuration_index: integer(1) }) }) });
    const { statement, after: need } = cutAfter(line);
    if (need !== undefined && !need.raw!.includes(current)) return refused("position_group");
    return attribute(5, current) + ordinary("a", statement);
  });
  t.after(() => server.close());
  const client = await connect({ port: server.port, table: "t", readOwnWrites: true });
  t.after(() => client.close());
  await client.execute(WRITE);
  await client.killConnection(1n).catch(() => {});
  current = "d".repeat(32);
  await assert.rejects(client.execute("DESCRIBE t"), { reason: "position_group" });
  await client.execute(WRITE);
  await assert.rejects(client.execute("DESCRIBE t"), { reason: "position_group" });
  assert.equal(client.readPosition()?.groupId, id);
});

test("execute recognizes the statement behind AFTER", async (t) => {
  const { client, settings, servers } = await positions(t, "prefer_follower");
  await client.execute(WRITE);
  const behind = `after position '${text(1)}' SHOW TABLES`;
  for (const [statement, member] of [[behind, "b"], ["AFTER LATEST WITHIN 20 SHOW TABLES", "a"], [`AFTER LATEST ${WRITE}`, "a"]] as const) {
    await client.execute(statement);
    assert.equal(servers[member].requests.at(-1)?.line, statement);
  }
  const pool = new ChunkPool({ ...settings, maxConnections: 1 });
  t.after(() => pool.close());
  await assert.rejects(pool.execute("AFTER LATEST BEGIN"), ChunkProtocolError);
  await assert.rejects(client.execute("AFTER LATEST BACKUP STREAM"), ChunkProtocolError);
  for (const statement of ["AFTER", "AFTER LATEST", "AFTER POSITION x PING", "AFTER LATEST AFTER LATEST PING", "AFTER LATEST WITHIN PING"]) {
    await assert.rejects(client.execute(statement), ChunkProtocolError, statement);
  }
});

test("the wait is configurable and leaves time for the statement", async (t) => {
  const { settings, lines } = await positions(t, "leader");
  const client = await connect({ ...settings, positionWaitMs: 0 });
  t.after(() => client.close());
  await afterLatest(() => client.ping());
  assert.equal(lines("a").at(-1), "AFTER LATEST WITHIN 0 PING");
  for (const options of [{ positionWaitMs: 5000 }, { positionWaitMs: 60001, commandTimeoutMs: 90000 }, { positionWaitMs: -1 },
    { readOwnWrites: true, helloOptions: { positions: false } }, { helloOptions: { positions: "yes" } }]) {
    assert.throws(() => new ChunkClient(options), TypeError);
  }
});

test("a watch asks for no position", async (t) => {
  const { client, hooks, servers } = await positions(t, "prefer_follower", { table: "t" });
  await client.execute(WRITE);
  hooks.answer = (_, statement) => statement === "WATCH CATALOG" ? map({ epoch: bulk(EPOCH), revision: integer(3) }) : undefined;
  const watch = await client.watchCatalog();
  await watch.close();
  const greetings = servers.a.requests.filter(({ line }) => line.startsWith("HELLO"));
  assert.match(greetings[0].line, /positions = TRUE$/);
  assert.doesNotMatch(greetings.at(-1)!.line, /positions/);
  assert.equal(client.readPosition()?.index, 2n);
});

test("a malformed position ends the connection", async (t) => {
  const attributes: Array<Record<string, string>> = [{ position: bulk("x") }, { position: integer(1), position_index: integer(1) }, { position: bulk("a b"), position_index: integer(1) }];
  for (const bad of attributes) {
    const server = await startFakeServer(({ line }) => line.startsWith("HELLO") ? helloWith() : `|${Object.keys(bad).length}\r\n${fields(bad)}+PONG\r\n`);
    t.after(() => server.close());
    const client = await connect({ port: server.port });
    t.after(() => client.close());
    await assert.rejects(client.ping(), ChunkProtocolError);
  }
});
