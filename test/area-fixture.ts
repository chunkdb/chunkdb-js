import type { Socket } from "node:net";
import { parseReply } from "../src/protocol";
import { parseDescribe } from "../src/schema";
import { encodeSectionedChunk } from "../src/sectioned-chunk";
import { describeReply, startFakeServer, type FakeServer } from "./fake-server";
import { array, bulk, extendMap, helloWith, integer, map, NULL, push } from "./wire-fixtures";

export const FEATURES = ["scan_area", "watch_area_replace", "feed_progress"];

type Point = [bigint, bigint, ...bigint[]];
/** Pushes follow the reply of WATCH, so `early` keeps those that are made before it. */
interface Watcher { socket: Socket; boxes: Array<[Point, Point]>; column?: number; early?: Buffer[] }
/** `null` empties the chunk. A number is the `id` of its only block. */
export type Edit = [...point: number[], id: number | null];

const inside = (boxes: Watcher["boxes"], point: readonly bigint[]) =>
  boxes.some(([first, last]) => point.every((value, axis) => value >= first[axis] && value <= last[axis]));
const boxesOf = (text: string): Watcher["boxes"] => [...text.matchAll(/AREA ([-\d ]+) TO ([-\d]+(?: [-\d]+)*)/g)].map(([, first, last]) =>
  [first.split(" ").map(BigInt) as Point, last.split(" ").map(BigInt) as Point]);
const ascending = (left: readonly bigint[], right: readonly bigint[]) => {
  const axis = left.findIndex((value, at) => value !== right[at]);
  return axis === -1 ? 0 : left[axis] < right[axis] ? -1 : 1;
};

/**
 * One table with WATCH CHUNKS and SCAN CHUNKS. Each commit reaches the open
 * watches at once, or with `hold` when flush() releases it.
 */
export class FakeWorld {
  epoch = "a".repeat(32);
  revision = 10;
  schemaVersion = 1;
  names = ["id", "h"];
  features = FEATURES;
  hold = false;
  /** Runs before the server handles a statement. A returned text replaces its reply. */
  before: (line: string, socket: Socket) => void | string | null | Promise<void | string | null> = () => {};
  /** Runs when the reply is ready and before it is sent. */
  after: (line: string) => void | Promise<void> = () => {};
  readonly chunks = new Map<string, { point: bigint[]; version: number; id: number | null }>();
  readonly watchers = new Set<Watcher>();
  private held: Array<() => void> = [];
  server!: FakeServer;

  constructor(readonly dims: 2 | 3 = 2) {}

  static async start(dims: 2 | 3 = 2): Promise<FakeWorld> {
    const world = new FakeWorld(dims);
    world.server = await startFakeServer((request, socket) => world.answer(request.line, socket));
    return world;
  }

  get lines(): string[] { return this.server.requests.map(({ line }) => line); }

  layout() {
    return parseDescribe(parseReply(Buffer.from(this.describe()))!.reply);
  }

  form(version: number, id: number, column?: number): Buffer {
    const layout = this.layout(), count = 16 * (this.dims === 3 ? 2 : 1);
    const present = Array.from({ length: count }, (_, at) => at === 0);
    const values = (value: number) => present.map((set) => set ? value : 0);
    const columns = Object.fromEntries(this.names.map((name, at) => [name, values(at === 0 ? id : 1)]));
    return encodeSectionedChunk(layout, { present, columns }, column === undefined ? undefined : [column], { version: BigInt(version), commitTimeMs: 1n });
  }

  /** The chunks inside a box as text, to compare with a subscription. */
  area(text: string): Record<string, number> {
    const boxes = boxesOf(text);
    return Object.fromEntries([...this.chunks.values()].filter(({ point, id }) => id !== null && inside(boxes, point))
      .sort((left, right) => ascending(left.point, right.point)).map(({ point, id }) => [point.join(","), id!]));
  }

  commit(...edits: Edit[]): number {
    this.revision += 1;
    const revision = this.revision, epoch = this.epoch, version = this.schemaVersion;
    const changes = edits.map((edit) => ({ point: edit.slice(0, -1).map((value) => BigInt(value!)), id: edit.at(-1)! as number | null }));
    for (const { point, id } of changes) this.chunks.set(point.join(","), { point, version: revision, id });
    this.send((watcher) => {
      const rows = changes.filter(({ point }) => inside(watcher.boxes, point)).map(({ point, id }) =>
        array(...point.map(integer), integer(revision), id === null ? NULL : this.bytes(this.form(revision, id, watcher.column))));
      return rows.length === 0 ? "" : push(bulk("chunks"), bulk(epoch), integer(revision), integer(1), NULL, integer(version), array(...rows), NULL, NULL);
    });
    return revision;
  }

  progressFrame(revision = this.revision): string { return push(bulk("progress"), bulk(this.epoch), integer(revision)); }
  progress(revision = this.revision): void { this.send(() => this.progressFrame(revision)); }
  resync(epoch = this.epoch): void {
    this.epoch = epoch;
    this.send(() => push(bulk("resync"), bulk(epoch), integer(this.revision), NULL, NULL));
  }

  /** Renames the second column, which gives the table a new schema version. */
  alter(name: string): void {
    this.revision += 1;
    this.schemaVersion += 1;
    this.names = [this.names[0], name];
    const revision = this.revision, version = this.schemaVersion;
    const columns = (only?: number) => array(...this.names.map((column, at) => only !== undefined && only !== at ? "" : map({ id: integer(at + 1), name: bulk(column), type: bulk(at === 0 ? "u10" : "u8"),
      null: "#f\r\n", required: at === 0 ? "#t\r\n" : "#f\r\n", default: NULL })).filter((column) => column !== ""));
    this.send((watcher) => push(bulk("schema"), map({ epoch: bulk(this.epoch), revision: integer(revision), schema_version: integer(version),
      dims: integer(this.dims), columns: columns(watcher.column), chunk_columns: array() })));
  }

  flush(): void {
    this.hold = false;
    for (const send of this.held.splice(0)) send();
  }

  disconnect(): void { for (const { socket } of this.watchers) socket.destroy(); this.watchers.clear(); }

  private bytes(value: Buffer): string { return `$${value.length}\r\n${value.toString("latin1")}\r\n`; }

  private send(frame: (watcher: Watcher) => string): void {
    // The filter of a watch applies when the change is made, not when it arrives.
    for (const watcher of this.watchers) {
      const bytes = Buffer.from(frame(watcher), "latin1");
      if (bytes.length === 0) continue;
      const write = () => { if (watcher.early === undefined) watcher.socket.write(bytes); else watcher.early.push(bytes); };
      if (this.hold) this.held.push(write);
      else write();
    }
  }

  private describe(): string {
    const reply = describeReply("u8").replace("version\r\n:1", `version\r\n:${this.schemaVersion}`)
      .replace(`${bulk("name")}${bulk("h")}`, `${bulk("name")}${bulk(this.names[1])}`);
    const sided = this.dims === 2 ? reply : reply.replace("*2\r\n:4\r\n:4\r\n", "*3\r\n:4\r\n:4\r\n:2\r\n").replace("*2\r\n:8\r\n:8\r\n", "*3\r\n:8\r\n:8\r\n:8\r\n");
    return extendMap(sided, { epoch: bulk(this.epoch), dims: integer(this.dims), chunk_columns: array() });
  }

  private position(epoch = this.epoch, revision = this.revision): string { return map({ epoch: bulk(epoch), revision: integer(revision) }); }

  private async answer(line: string, socket: Socket): Promise<Buffer | null> {
    if (line === "HELLO 3") return Buffer.from(helloWith(...this.features));
    const replaced = await this.before(line, socket);
    if (replaced === null) return null;
    const reply = replaced ?? this.reply(line, socket);
    await this.after(line);
    const watcher = [...this.watchers].find((entry) => entry.socket === socket);
    const early = watcher?.early ?? [];
    if (watcher !== undefined) watcher.early = undefined;
    return Buffer.concat([Buffer.from(reply, "latin1"), ...early]);
  }

  reply(line: string, socket: Socket): string {
    if (line === "DESCRIBE t") return this.describe();
    if (line === "UNWATCH") {
      for (const watcher of this.watchers) if (watcher.socket === socket) this.watchers.delete(watcher);
      return "+OK\r\n";
    }
    if (line.startsWith("WATCH AREA ")) {
      for (const watcher of this.watchers) if (watcher.socket === socket) watcher.boxes = boxesOf(line);
      return this.position();
    }
    if (line.startsWith("WATCH t ")) {
      const watcher: Watcher = { socket, boxes: boxesOf(line), early: [] };
      const column = / COLUMNS (\S+)/.exec(line);
      if (column !== null) watcher.column = this.names.indexOf(column[1]);
      this.watchers.add(watcher);
      const after = / AFTER ([0-9a-f]{32}) (\d+)$/.exec(line);
      return after === null ? this.position() : this.position(after[1], Number(after[2]));
    }
    const scan = /^SCAN CHUNKS FROM t (AREA [-\d ]+ TO [-\d ]+?)(?: AFTER ([-\d ]+?))?(?: SINCE (\d+))?(?: LIMIT (\d+))?( WITH DATA)?(?: COLUMNS (.+))?$/.exec(line);
    if (scan === null) return "-ERR SYNTAX unexpected statement\r\n";
    const [, area, after, since, limit, withData, columns] = scan;
    const cursor = after?.split(" ").map(BigInt);
    const rows = [...this.chunks.values()].filter(({ point, version, id }) => inside(boxesOf(area), point) &&
      (cursor === undefined || ascending(point, cursor) > 0) && (since === undefined ? id !== null : version > Number(since)))
      .sort((left, right) => ascending(left.point, right.point));
    const shown = rows.slice(0, Number(limit)).map(({ point, version, id }) => array(...point.map(integer), integer(version),
      ...(withData === undefined ? [] : [id === null ? NULL : this.bytes(this.form(version, id, columns === undefined ? undefined : this.names.indexOf(columns)))])));
    return map({ chunks: array(...shown), more: rows.length > shown.length ? "#t\r\n" : "#f\r\n", epoch: bulk(this.epoch),
      position: integer(this.revision), retained_deletion_floor: integer(0) });
  }
}
