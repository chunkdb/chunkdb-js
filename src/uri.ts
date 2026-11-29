import net from "node:net";
import { ChunkConnectionError } from "./errors.js";
import type { ChunkAddress, ChunkScheme, ParsedChunkUri } from "./types.js";

export const DEFAULT_PORT = 4242;
const MAX_ADDRESSES = 8;
export type Endpoint = Required<ChunkAddress>;

export function resolveAddresses(addresses: readonly ChunkAddress[]): Endpoint[] {
  const invalid = (message: string): never => { throw new ChunkConnectionError(message, { phase: "connect" }); };
  if (!Array.isArray(addresses) || addresses.length === 0 || addresses.length > MAX_ADDRESSES) {
    return invalid(`addresses needs 1 to ${MAX_ADDRESSES} endpoints`);
  }
  const seen = new Set<string>();
  return Array.from(addresses, (address: ChunkAddress) => {
    const host = address?.host, port = address?.port ?? DEFAULT_PORT;
    if (typeof host !== "string" || host === "" || /[\s\x00-\x1f,/@?#\\\[\]%]/.test(host) ||
        (host.includes(":") && net.isIP(host) !== 6)) {
      return invalid("each address needs a hostname or an IP address (without IPv6 brackets in options)");
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) return invalid("each address needs a port from 1 to 65535");
    const key = `${host.toLowerCase()}:${port}`;
    if (seen.has(key)) return invalid("addresses contains a duplicate endpoint");
    seen.add(key);
    return { host, port };
  });
}

export function parseChunkUri(uri: string): ParsedChunkUri {
  const authority = typeof uri === "string" ? /^(chunks?:\/\/)([^/?#]*)([\s\S]*)$/i.exec(uri.trim()) : null;
  if (authority !== null) {
    const [, prefix, loginAndHosts, suffix] = authority;
    const loginEnd = loginAndHosts.lastIndexOf("@") + 1;
    const hosts = loginAndHosts.slice(loginEnd).split(",");
    if (hosts.length > 1) {
      if (hosts.length > MAX_ADDRESSES || hosts.some((host) => host.endsWith(":"))) {
        throw new ChunkConnectionError(`use up to ${MAX_ADDRESSES} comma-separated host[:port] addresses`, { phase: "connect" });
      }
      const addresses = resolveAddresses(hosts.map((host) => {
        const address = parseSingleChunkUri(`${prefix}${host}/`);
        return { host: address.host, port: address.port };
      }));
      return { ...parseSingleChunkUri(`${prefix}${loginAndHosts.slice(0, loginEnd)}${hosts[0]}${suffix}`), addresses };
    }
  }
  return parseSingleChunkUri(uri);
}

function parseSingleChunkUri(uri: string): ParsedChunkUri {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch (error) {
    throw new ChunkConnectionError("invalid chunk URI; use the form chunk://user:password@host:4242/table, or chunks:// for TLS", {
      phase: "connect",
      cause: error,
    });
  }

  const scheme = parsed.protocol.slice(0, -1) as ChunkScheme;
  if (scheme !== "chunk" && scheme !== "chunks") {
    throw new ChunkConnectionError(
      `unsupported chunk URI scheme: ${parsed.protocol.slice(0, -1)}; use chunk:// or chunks:// (TLS), for example chunk://user:password@host:4242/table`,
      { phase: "connect" },
    );
  }

  if (!parsed.hostname) {
    throw new ChunkConnectionError("chunk URI requires a host, for example chunk://user:password@host:4242/table", { phase: "connect" });
  }

  const port = parsed.port === "" ? DEFAULT_PORT : Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new ChunkConnectionError(`invalid chunk URI port: ${parsed.port}; use a port from 1 to 65535, for example chunk://user:password@host:4242/table`, {
      phase: "connect",
    });
  }

  const user = decodeUserinfo(parsed.username, "user");
  const password = decodeUserinfo(parsed.password, "password");
  if (user === "" && password !== "") {
    throw new ChunkConnectionError("chunk URI has a password without a user; use the form chunk://user:password@host:4242/table", { phase: "connect" });
  }

  // URL keeps the brackets of an IPv6 host; the socket and the TLS server
  // name take the address without them.
  const host = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]") ? parsed.hostname.slice(1, -1) : parsed.hostname;
  return {
    scheme,
    secure: scheme === "chunks",
    host,
    port,
    user,
    password,
    path: parsed.pathname === "" ? "/" : parsed.pathname,
  };
}

function decodeUserinfo(text: string, what: string): string {
  try {
    return decodeURIComponent(text);
  } catch (error) {
    throw new ChunkConnectionError(`chunk URI ${what} has an invalid % escape; percent-encode reserved characters, for example % as %25, @ as %40 and : as %3A`, { phase: "connect", cause: error });
  }
}

/**
 * The table a URI path names: `/terrain` -> `"terrain"`, `/` -> `null` (no table
 * selected). Throws for a path with more than one segment.
 */
export function tableFromUriPath(path: string): string | null {
  const name = path.startsWith("/") ? path.slice(1) : path;
  if (name === "") {
    return null;
  }
  if (name.includes("/")) {
    throw new ChunkConnectionError(`chunk URI path must name one table: ${path}; use the form chunk://user:password@host:4242/table`, {
      phase: "connect",
    });
  }
  return decodeURIComponent(name);
}

export function formatChunkUri(uri: ParsedChunkUri): string {
  const scheme = uri.secure ? "chunks" : uri.scheme;
  let auth = "";
  if (uri.user !== "") {
    auth = encodeURIComponent(uri.user);
    if (uri.password !== "") {
      auth += `:${encodeURIComponent(uri.password)}`;
    }
    auth += "@";
  }
  const hosts = (uri.addresses ?? [uri]).map(({ host, port }) => `${host.includes(":") ? `[${host}]` : host}:${port}`).join(",");
  const path = uri.path === "" ? "/" : uri.path;
  return `${scheme}://${auth}${hosts}${path}`;
}
