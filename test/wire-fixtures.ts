import { Socket } from "node:net";
import type { TestContext } from "node:test";
import { FormFlag, FormSection, serializeSectionedForm } from "../src/chunk-sections";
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

/** CKCF projection for column id 2 (u1), with one present block. */
export function sparseU1Form(blocks: number, version: bigint, factor?: number): Buffer {
  const presence = Buffer.alloc(Math.ceil(blocks / 8));
  presence[0] = 1;
  const fixed = Buffer.from(presence);
  const spans = Buffer.alloc(28);
  spans.writeUInt32LE(1, 0);
  spans.writeUInt32LE(2, 4);
  spans.writeUInt32LE(1, 8);
  spans.writeUInt32LE(fixed.length, 16);
  const sections = new Map<number, Buffer>([[FormSection.presence, presence], [FormSection.fixed, fixed], [FormSection.descriptors, spans]]);
  const form = serializeSectionedForm({ flags: FormFlag.projected, version, schemaVersion: 1n, commitTimeMs: 1n, sections });
  if (factor === undefined) return form;

  // The write serializer excludes the server's reply-only scale section.
  const headerBytes = 36, directoryBytes = 12, scaleBytes = 8;
  const directoryEnd = headerBytes + sections.size * directoryBytes;
  const scaleAt = form.length + directoryBytes;
  const scaled = Buffer.alloc(scaleAt + scaleBytes);
  form.copy(scaled, 0, 0, directoryEnd);
  scaled.writeUInt16LE(sections.size + 1, 32);
  for (let at = headerBytes; at < directoryEnd; at += directoryBytes) {
    scaled.writeUInt32LE(form.readUInt32LE(at + 4) + directoryBytes, at + 4);
  }
  scaled.writeUInt16LE(7, directoryEnd);
  scaled.writeUInt32LE(scaleAt, directoryEnd + 4);
  scaled.writeUInt32LE(scaleBytes, directoryEnd + 8);
  form.copy(scaled, directoryEnd + directoryBytes, directoryEnd);
  scaled.writeUInt32LE(factor, scaleAt);
  scaled.writeUInt16LE(4, scaleAt + 4); // FIRST
  return scaled;
}

/** Inspect writes synchronously, even if TCP has yet to deliver some of them. */
export function observeWrites(t: TestContext, port: number) {
  const write = t.mock.method(Socket.prototype, "write");
  return () => write.mock.calls.flatMap(({ this: socket, arguments: args }) =>
    socket instanceof Socket && socket.remotePort === port && Buffer.isBuffer(args[0])
      ? [args[0].toString("utf8").split("\r\n", 1)[0]] : []);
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
