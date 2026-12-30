import assert from "node:assert/strict";
import net from "node:net";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";

import { startScramLogin } from "../src/scram";
import { testTlsFiles, type TestCertificateKind } from "./tls-cert";

export interface StartedServer {
  process: ChildProcessByStdio<null, Readable, Readable>;
  host: string;
  port: number;
  /** "users": the administrator below logs in; "none": `--auth none`. */
  auth: "users" | "none";
  /** The administrator, or "" with `--auth none`. */
  user: string;
  password: string;
  dataDir: string;
  tls: boolean;
  uri: string;
  stop(): Promise<void>;
}

export function repoRoot(): string {
  return process.env.CHUNKDB_CLIENT_REPO_ROOT ?? path.resolve(import.meta.dirname, "..");
}

export function chunkdbRepoRoot(): string {
  return process.env.CHUNKDB_REPO_ROOT ?? path.resolve(repoRoot(), "../chunkdb");
}

function serverBinaryName(): string {
  return process.platform === "win32" ? "chunkdb_server.exe" : "chunkdb_server";
}

export function workspaceServerBinary(root = chunkdbRepoRoot()): string {
  const base = path.join(root, "build-js-tests");
  const direct = path.join(base, serverBinaryName());
  if (fs.existsSync(direct)) {
    return direct;
  }
  // Multi-config generators place executables below the selected config.
  return path.join(base, "Debug", serverBinaryName());
}

export function resolveServerBinary(
  tlsEnabled: boolean,
  root = chunkdbRepoRoot(),
): string {
  const envValue = tlsEnabled ? process.env.CHUNKDB_SERVER_BIN_TLS : process.env.CHUNKDB_SERVER_BIN;
  if (envValue) {
    return envValue;
  }
  const candidate = workspaceServerBinary(root);
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  const envName = tlsEnabled ? "CHUNKDB_SERVER_BIN_TLS" : "CHUNKDB_SERVER_BIN";
  throw new Error(
    `fresh workspace chunkdb server binary not found at ${candidate}. ` +
      "Run `npm run test:server` (or ordinary `npm test`) from chunkdb-js, " +
      `or explicitly set ${envName}.`,
  );
}

/**
 * Why the first reply line of a `HELLO 3` (or `HELLO 3 USER`) makes a server
 * unusable for the suite, or undefined when it answered the HELLO map or
 * started the SCRAM login.
 */
export function helloProbeFailure(firstLine: string): string | undefined {
  if (firstLine.startsWith("%") || firstLine.startsWith("+SCRAM ")) {
    return undefined;
  }
  return (
    `server refused HELLO 3 during the compatibility probe (${firstLine}); it does not speak protocol 3. ` +
    "Rebuild the current workspace server with `npm run test:server`, or set CHUNKDB_SERVER_BIN."
  );
}

async function assertServerSpeaksProtocol3(host: string, port: number, user: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = net.connect({ host, port });
    let buffer = "";
    socket.setEncoding("latin1");
    socket.once("error", reject);
    socket.once("connect", () => {
      if (user === "") {
        socket.write("HELLO 3\r\n");
      } else {
        const first = startScramLogin(user).first;
        socket.write(`HELLO 3 USER ${user} $1\r\n$${Buffer.byteLength(first)}\r\n${first}\r\n`);
      }
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        return;
      }
      socket.destroy();
      const failure = helloProbeFailure(buffer.slice(0, newline).replace(/\r$/, ""));
      if (failure === undefined) {
        resolve();
      } else {
        reject(new Error(failure));
      }
    });
  });
}

export function readyServerPort(line: string, tlsEnabled: boolean): number | undefined {
  const fields = / INFO server pid=\d+ ready to accept connections(?: |$)(.*)$/.exec(line)?.[1];
  if (fields === undefined) return undefined;
  const port = Number(/(?:^| )port=(\d+)(?: |$)/.exec(fields)?.[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid port in chunkdb readiness line: ${line}`);
  }
  const transport = /(?:^| )protocol=(\S+)/.exec(fields)?.[1];
  const expected = tlsEnabled ? "tls" : "tcp";
  if (transport !== expected) {
    throw new Error(`expected ${expected} in chunkdb readiness line: ${line}`);
  }
  return port;
}

function waitForServerPort(child: StartedServer["process"], tlsEnabled: boolean): Promise<number> {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let lastLine = "";
    const cleanup = () => {
      clearTimeout(timer);
      lines.off("line", onLine);
      lines.close();
      child.stdout.resume();
      child.off("error", onError);
      child.off("close", onClose);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      onError(new Error(`chunkdb exited before reporting readiness (code ${code}, signal ${signal}). Last stdout line: ${lastLine}`));
    };
    const onLine = (line: string) => {
      lastLine = line;
      let port: number | undefined;
      try {
        port = readyServerPort(line, tlsEnabled);
      } catch (error) {
        cleanup();
        reject(error);
        return;
      }
      if (port === undefined) return;
      cleanup();
      resolve(port);
    };
    const timer = setTimeout(() => {
      onError(new Error(`chunkdb did not report readiness within 5000 ms. Last stdout line: ${lastLine}`));
    }, 5000);
    child.once("error", onError);
    child.once("close", onClose);
    lines.on("line", onLine);
  });
}

function removeServerFiles(dataDir: string): void {
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(`${dataDir}.admin-password`, { force: true });
}

/**
 * Starts a server with an administrator (`admin`, whose password `uri`
 * carries), or with `--auth none`.
 */
export async function startServer(options: {
  tls?: boolean; auth?: "users" | "none"; slotMaxBytes?: number; foregroundCheckpoints?: boolean; feedLingerMs?: number; backupDir?: string;
  maxAreaChunks?: number; maxAreaResponseBytes?: number; txnMaxWrittenChunks?: number; txnMaxReadChunks?: number;
  /** The key and signature algorithm of the TLS certificate; RSA with SHA-256 by default. */
  tlsCertificate?: TestCertificateKind;
  /** `--auth-channel-binding`. */
  authChannelBinding?: "allow" | "require";
  /** An existing directory that `stop` keeps for the next start. */
  dataDir?: string;
  /** Selects the port instead of a free one. */
  port?: number;
  /** Further server flags. */
  args?: readonly string[];
} = {}): Promise<StartedServer> {
  const tlsEnabled = options.tls ?? false;
  const binary = path.resolve(resolveServerBinary(tlsEnabled));
  assert.ok(fs.existsSync(binary), `server binary not found: ${binary}`);
  const host = "127.0.0.1";
  const auth = options.auth ?? "users";
  const user = auth === "users" ? "admin" : "";
  const password = auth === "users" ? "admin p@ss:word/1" : "";
  const dataDir = options.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "chunkdb-node-sdk-"));
  const cleanUp = () => { if (options.dataDir === undefined) removeServerFiles(dataDir); };
  const scheme = tlsEnabled ? "chunks" : "chunk";
  const credentials = user === "" ? "" : `${user}:${encodeURIComponent(password)}@`;

  const args = [
    "--listen-uri",
    `${scheme}://${host}:${options.port ?? 0}/`,
    "--data-dir",
    dataDir,
    "--durability",
    "relaxed",
    "--workers",
    "2",
    "--log-level",
    "info",
  ];
  if (options.slotMaxBytes !== undefined) args.push("--slot-max-bytes", String(options.slotMaxBytes));
  if (options.foregroundCheckpoints) args.push("--foreground-relaxed-checkpoints");
  if (options.feedLingerMs !== undefined) args.push("--feed-linger-ms", String(options.feedLingerMs));
  if (options.backupDir !== undefined) args.push("--backup-dir", options.backupDir);
  for (const [flag, value] of [["--max-area-chunks", options.maxAreaChunks], ["--max-area-response-bytes", options.maxAreaResponseBytes], ["--txn-max-written-chunks", options.txnMaxWrittenChunks], ["--txn-max-read-chunks", options.txnMaxReadChunks]] as const) {
    if (value !== undefined) args.push(flag, String(value));
  }
  if (options.authChannelBinding !== undefined) args.push("--auth-channel-binding", options.authChannelBinding);
  args.push(...options.args ?? []);

  if (auth === "users") {
    // Outside the data directory, which must start empty.
    const passwordFile = `${dataDir}.admin-password`;
    fs.writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 });
    args.push("--admin-user", user, "--admin-password-file", passwordFile);
  } else {
    args.push("--auth", "none");
  }

  if (tlsEnabled) {
    const { cert, key } = testTlsFiles(options.tlsCertificate);
    args.push("--tls-cert", cert, "--tls-key", key);
  }

  const child = spawn(binary, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stderr.resume();

  let port: number;
  try {
    port = await waitForServerPort(child, tlsEnabled);
    // The plaintext probe cannot speak TLS; the non-TLS suites already exercise
    // the same binary, so a TLS-only mismatch still surfaces there.
    if (!tlsEnabled) {
      await assertServerSpeaksProtocol3(host, port, user);
    }
  } catch (error) {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    cleanUp();
    throw new Error(`failed to start chunkdb test server ${binary}`, { cause: error });
  }

  return {
    process: child,
    host,
    port,
    auth,
    user,
    password,
    dataDir,
    tls: tlsEnabled,
    uri: `${scheme}://${credentials}${host}:${port}/`,
    async stop() {
      // Remove the data directory only after the server has exited: a server
      // still shutting down keeps writing files into it.
      const exited = child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve()
        : once(child, "exit").then(() => undefined);
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
      try {
        await exited;
      } finally {
        clearTimeout(timer);
      }
      cleanUp();
    },
  };
}
