import { Socket } from "node:net";
import type { TestContext } from "node:test";
import { FAKE_HELLO } from "./fake-server";

export const EPOCH = "0123456789abcdef0123456789abcdef";
export const NULL = "_\r\n";
export const bulk = (value: string) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
export const integer = (value: number | bigint) => `${value > 9223372036854775807n ? "(" : ":"}${value}\r\n`;
export const array = (...items: string[]) => `*${items.length}\r\n${items.join("")}`;
export const push = (...items: string[]) => `>${items.length}\r\n${items.join("")}`;
export const fields = (values: Record<string, string>) => Object.entries(values).map(([key, value]) => bulk(key) + value).join("");
export const map = (values: Record<string, string>) => `%${Object.keys(values).length}\r\n${fields(values)}`;
export const extendMap = (reply: string, values: Record<string, string>) =>
  reply.replace(/^%(\d+)\r\n/, (_, count: string) => `%${Number(count) + Object.keys(values).length}\r\n`) + fields(values);
export const helloWith = (...features: string[]) =>
  extendMap(FAKE_HELLO, { features: array(...features.map(bulk)) });

/** A full-width little-endian parameter frame for any uN column. */
export function unsignedFrame(value: number | bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

/** Finds the client socket so a fixture can deliver exactly one data event. */
export function observeRequestSockets(t: TestContext, port: number): (statement: string) => Socket {
  const write = t.mock.method(Socket.prototype, "write");
  return (statement) => {
    for (const call of write.mock.calls) {
      const socket = call.this;
      const bytes = call.arguments[0];
      if (socket instanceof Socket && socket.remotePort === port && Buffer.isBuffer(bytes) &&
          bytes.toString("utf8").split("\r\n", 1)[0] === statement) return socket;
    }
    throw new Error(`no client socket wrote ${statement}`);
  };
}
