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

const FORM = "chunk://user:password@host:4242/table";

// With a reserved character in the password or without the host, any part of
// a URI can hold a part of the password. The errors here repeat none of it
// and keep no cause: the error of new URL() has the whole text as `input`.
function uriError(message: string): ChunkConnectionError {
  return new ChunkConnectionError(message, { phase: "connect" });
}

function invalidUri(): ChunkConnectionError {
  return uriError(`invalid chunk URI; use the form ${FORM}, or chunks:// for TLS, and percent-encode reserved characters in the user and password`);
}

export function parseChunkUri(uri: string): ParsedChunkUri {
  // A password such as 12/x would otherwise become a port and a path.
  if (/^[^/?#]*:\/\/[^/?#]*[/?#][\s\S]*@/.test(String(uri).trim())) throw invalidUri();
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
  } catch {
    throw invalidUri();
  }

  const scheme = parsed.protocol.slice(0, -1) as ChunkScheme;
  if (scheme !== "chunk" && scheme !== "chunks") {
    throw uriError(`unsupported chunk URI scheme; use chunk:// or chunks:// (TLS), for example ${FORM}`);
  }

  if (!parsed.hostname) {
    throw uriError(`chunk URI requires a host, for example ${FORM}`);
  }

  const port = parsed.port === "" ? DEFAULT_PORT : Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw uriError(`invalid chunk URI port; use a port from 1 to 65535, for example ${FORM}`);
  }

  const user = decodeUserinfo(parsed.username, "user");
  const password = decodeUserinfo(parsed.password, "password");
  if (user === "" && password !== "") {
    throw uriError(`chunk URI has a password without a user; use the form ${FORM}`);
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
  } catch {
    throw uriError(`chunk URI ${what} has an invalid % escape; percent-encode reserved characters, for example % as %25, @ as %40 and : as %3A`);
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
    throw uriError(`the chunk URI path must name one table; use the form ${FORM}`);
  }
  try {
    return decodeURIComponent(name);
  } catch {
    throw uriError(`the chunk URI path has an invalid % escape; use the form ${FORM}`);
  }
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
