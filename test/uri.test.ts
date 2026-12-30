import test from "node:test";
import { inspect } from "node:util";
import assert from "node:assert/strict";

import { ChunkClient, formatChunkUri, parseChunkUri, tableFromUriPath } from "../src/index";

test("parse chunk URI", () => {
  const uri = parseChunkUri("chunk://bot:secret@localhost:4242/");
  assert.equal(uri.scheme, "chunk");
  assert.equal(uri.secure, false);
  assert.equal(uri.host, "localhost");
  assert.equal(uri.port, 4242);
  assert.equal(uri.user, "bot");
  assert.equal(uri.password, "secret");
  assert.equal(uri.path, "/");
});

test("parse chunks URI default port", () => {
  const uri = parseChunkUri("chunks://bot@127.0.0.1/");
  assert.equal(uri.scheme, "chunks");
  assert.equal(uri.secure, true);
  assert.equal(uri.port, 4242);
  assert.equal(uri.user, "bot");
  assert.equal(uri.password, "");
  const anonymous = parseChunkUri("chunk://127.0.0.1/");
  assert.equal(anonymous.user, "");
  assert.equal(anonymous.password, "");
});

test("URI credentials are percent-decoded", () => {
  const uri = parseChunkUri("chunk://bot:p%3Ass%40w%2Frd%20%C3%A9@127.0.0.1:4242/world");
  assert.equal(uri.user, "bot");
  assert.equal(uri.password, "p:ss@w/rd é");
  assert.equal(uri.path, "/world");
  assert.throws(() => parseChunkUri("chunk://bot:%E0%A4%A@127.0.0.1/"), /password has an invalid % escape/);
  assert.throws(() => parseChunkUri("chunk://:secret@127.0.0.1/"), /password without a user/);
});

test("URI errors show the expected form", () => {
  const form = /chunk:\/\/user:password@host:4242\/table/;
  assert.throws(() => parseChunkUri("127.0.0.1:47421"), (error: Error) => /invalid chunk URI/.test(error.message) && form.test(error.message));
  assert.throws(() => parseChunkUri("localhost:4242"), /unsupported chunk URI scheme; use chunk:\/\/ or chunks:\/\/ \(TLS\)/);
  assert.throws(() => parseChunkUri("http://127.0.0.1:4242/"), /scheme; use chunk:\/\/ or chunks:\/\//);
  assert.throws(() => parseChunkUri("chunk://127.0.0.1:0/"), /port; use a port from 1 to 65535/);
  assert.throws(() => parseChunkUri("chunk://bot:50%@127.0.0.1/"), /percent-encode reserved characters, for example % as %25/);
  assert.throws(() => tableFromUriPath("/a/b"), form);
});

test("format chunk URI", () => {
  const text = formatChunkUri({
    scheme: "chunk",
    secure: false,
    host: "127.0.0.1",
    port: 4242,
    user: "bot",
    password: "p:ss@w/rd",
    path: "/",
  });
  assert.equal(text, "chunk://bot:p%3Ass%40w%2Frd@127.0.0.1:4242/");
  assert.equal(parseChunkUri(text).password, "p:ss@w/rd");
  assert.equal(formatChunkUri({ ...parseChunkUri(text), user: "", password: "" }), "chunk://127.0.0.1:4242/");
});

test("multi-address URI shares login, TLS and table and preserves host order", () => {
  const uri = "chunks://bot:p%2Ca%40ss@one,[::1]:4321,two:4322/t";
  const parsed = parseChunkUri(uri);
  assert.equal(parsed.secure, true);
  assert.equal(parsed.password, "p,a@ss");
  assert.equal(parsed.host, "one");
  assert.equal(parsed.port, 4242);
  assert.deepEqual(parsed.addresses, [
    { host: "one", port: 4242 }, { host: "::1", port: 4321 }, { host: "two", port: 4322 },
  ]);
  assert.equal(formatChunkUri(parsed), "chunks://bot:p%2Ca%40ss@one:4242,[::1]:4321,two:4322/t");
  assert.equal(new ChunkClient({ uri }).uri(), "chunks://bot@one:4242,[::1]:4321,two:4322/t");
  assert.equal(new ChunkClient({ uri, addresses: [{ host: "::2" }], table: "other" }).uri(), "chunks://bot@[::2]:4242/other");
  assert.equal(parseChunkUri("chunk://bot:p,a@one/t").addresses, undefined);
});

test("invalid address lists and targets are rejected before connecting", () => {
  for (const uri of ["chunk://a,,b/t", "chunk://a,b:0/t", "chunk://a,b:/t", "chunk://a:7,a:7/t", "chunk://a,b/"]) {
    assert.throws(() => new ChunkClient({ uri }));
  }
  assert.throws(() => new ChunkClient({ addresses: [] }), /1 to 8/);
  assert.throws(() => new ChunkClient({ addresses: [{ host: "[::1]" }] }), /without IPv6 brackets/);
  assert.throws(() => new ChunkClient({ addresses: [{ host: "a" }], port: 4242 }), /addresses or host and port/);
  assert.throws(() => new ChunkClient({ uri: "chunk://a,b/t", connectTimeoutMs: 0 }), /connectTimeoutMs/);
});

test("options win over URI credentials, and uri() leaves the password out", () => {
  const client = new ChunkClient({ uri: "chunk://bot:secret@127.0.0.1:4242/" });
  assert.equal(client.uri(), "chunk://bot@127.0.0.1:4242/");
  const other = new ChunkClient({ uri: "chunk://bot:secret@127.0.0.1:4242/", user: "eve", password: "x" });
  assert.equal(other.uri(), "chunk://eve@127.0.0.1:4242/");
});

test("URI path names the table", () => {
  assert.equal(tableFromUriPath("/"), null);
  assert.equal(tableFromUriPath(""), null);
  assert.equal(tableFromUriPath("/terrain"), "terrain");
  assert.equal(tableFromUriPath(parseChunkUri("chunk://t@h:1/world_2").path), "world_2");
  assert.throws(() => tableFromUriPath("/a/b"), /one table/);
});

test("the client's table comes from the option, then the URI path", () => {
  const plain = new ChunkClient({ uri: "chunk://t@127.0.0.1:4242/" });
  assert.equal(plain.defaultTable(), "");
  assert.equal(plain.uri(), "chunk://t@127.0.0.1:4242/");
  const fromPath = new ChunkClient({ uri: "chunk://t@127.0.0.1:4242/terrain" });
  assert.equal(fromPath.defaultTable(), "terrain");
  assert.equal(fromPath.uri(), "chunk://t@127.0.0.1:4242/terrain");
  // An explicit option wins over the path.
  const explicit = new ChunkClient({ uri: "chunk://t@127.0.0.1:4242/terrain", table: "sky" });
  assert.equal(explicit.defaultTable(), "sky");
  assert.equal(explicit.uri(), "chunk://t@127.0.0.1:4242/sky");
});

test("reject invalid URI scheme", () => {
  assert.throws(() => parseChunkUri("http://localhost:4242/"));
});

test("an IPv6 URI host is the address without brackets", () => {
  const uri = parseChunkUri("chunks://bot:secret@[::1]:4243/world");
  assert.equal(uri.host, "::1");
  assert.equal(uri.port, 4243);
  assert.equal(formatChunkUri(uri), "chunks://bot:secret@[::1]:4243/world");
  assert.equal(parseChunkUri("chunk://[2001:db8::7]/").host, "2001:db8::7");
  assert.equal(new ChunkClient({ uri: "chunk://[::1]:4242/" }).uri(), "chunk://[::1]:4242/");
});

test("no URI error shows a part of the password", async () => {
  // A log can keep an error, with its cause, its fields and its stack.
  const shown = (error: unknown) => {
    const texts: string[] = [];
    for (let at = error; at instanceof Error; at = at.cause) texts.push(at.message, String(at.stack), JSON.stringify(at), ...Object.getOwnPropertyNames(at).map((name) => String(Reflect.get(at, name))));
    return [...texts, inspect(error, { depth: null, showHidden: true })].join("\n");
  };
  const forms = ["chunk://admin:%s@127.0.0.1:4242/world", "chunks://admin:%s@a.example,b.example:1/world", "chunk://admin:%s@/world",
    "chunk://admin:%s@127.0.0.1:88888/world", "chunk://admin:%s@127.0.0.1/a/b", "chunk://admin:%s@127.0.0.1/Bad-Table",
    "admin:%s@127.0.0.1:4242", "http://admin:%s@127.0.0.1", "chunk:/admin:%s@127.0.0.1", "%s://admin@127.0.0.1", "chunk://:%s@127.0.0.1",
    "chunk://%s@127.0.0.1", "chunk://admin%3A%s@127.0.0.1", "chunk://admin:%s", "chunk://admin:%s/world", "chunk://127.0.0.1/%s", "%s"];
  const parts = ["Se3", "cR8", "se3", "cr8", "4711", "99999"];
  let refused = 0;
  const check = (uri: string, run: () => unknown) => {
    try { run(); } catch (error) {
      refused += 1;
      const text = shown(error), part = parts.find((value) => text.includes(value));
      assert.equal(part, undefined, `the error of ${JSON.stringify(uri)} shows a part of the password: ${text}`);
    }
  };
  for (let code = 1; code < 128; code += 1) for (const [first, last] of [["Se3", "cR8"], ["4711", "cR8"], ["se3", "cr8"], ["99999", "cR8"]]) for (const form of forms) {
    // Replaced by a function: $ has a meaning in a replacement text.
    const uri = form.replace("%s", () => first + String.fromCharCode(code) + last);
    check(uri, () => { tableFromUriPath(parseChunkUri(uri).path); });
    let client: ChunkClient | undefined;
    check(uri, () => { client = new ChunkClient({ uri }); });
    // Without a password connect() fails before it dials.
    if (client === undefined || parseChunkUri(uri).user === "" || parseChunkUri(uri).password !== "") continue;
    const error = await client.connect().then(() => undefined, (reason: unknown) => reason);
    check(uri, () => { throw error; });
  }
  assert.ok(refused > 5000, String(refused));
  // A reserved character must not turn the password into a port and a path.
  for (const reserved of ["/", "?", "#"]) assert.throws(() => parseChunkUri(`chunk://admin:12${reserved}x@host/world`), /invalid chunk URI/);
  assert.equal(parseChunkUri("chunk://admin:12%2Fx%3F%23@host/world").password, "12/x?#");
});
