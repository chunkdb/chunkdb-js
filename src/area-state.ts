import type { ChunkWatchAreas } from "./types.js";

/** Chunk coordinates in scan order. The third axis is zero for two-dimensional tables. */
export type AreaPoint = readonly [bigint, bigint, bigint];
export interface AreaBox { readonly first: AreaPoint; readonly last: AreaPoint }
export interface AreaForm { point: AreaPoint; version: bigint; form: Buffer }
/** One chunk of a CHUNKS push. A null form means that the chunk became empty. */
export interface AreaPush { point: AreaPoint; version: bigint; form: Buffer | null }

/** A scan page of one box, with what is needed to order it against the feed. */
export interface AreaPage {
  forms: AreaForm[];
  /** The last chunk that the page covers, or undefined when it reaches the end of its box. */
  last?: AreaPoint;
  /** The page includes every change up to this revision. */
  position: bigint;
  /** Chunks that changed after `position`: a push below this version is older than the page. */
  changed: ReadonlyMap<string, bigint>;
  /** The page includes no change above this revision. */
  through: bigint;
}

interface LoadedPage { last?: AreaPoint; position: bigint; changed: ReadonlyMap<string, bigint> }
interface AreaPart { box: AreaBox; after?: AreaPoint; done: boolean; pages: LoadedPage[] }

// The map entry and the coordinates of a chunk, on top of its form.
const CHUNK_OVERHEAD = 256;

export function areaKey(point: AreaPoint): string { return point.join(","); }

export function comparePoints(left: AreaPoint, right: AreaPoint): number {
  for (let axis = 0; axis < 3; axis += 1) if (left[axis] !== right[axis]) return left[axis] < right[axis] ? -1 : 1;
  return 0;
}

// A buffer of the shared pool keeps its whole block of 8 KiB alive.
function owned(form: Buffer): Buffer {
  if (form.buffer.byteLength === form.length) return form;
  const copy = Buffer.allocUnsafeSlow(form.length);
  form.copy(copy);
  return copy;
}

export function contains(box: AreaBox, point: AreaPoint): boolean {
  return point.every((value, axis) => value >= box.first[axis] && value <= box.last[axis]);
}

export function replaced(point: AreaPoint, axis: number, value: bigint): AreaPoint {
  return [axis === 0 ? value : point[0], axis === 1 ? value : point[1], axis === 2 ? value : point[2]];
}

export function intersectBoxes(left: AreaBox, right: AreaBox): AreaBox | undefined {
  const pick = (a: bigint, b: bigint, larger: boolean) => a > b === larger ? a : b;
  const first: AreaPoint = [0, 1, 2].map((axis) => pick(left.first[axis], right.first[axis], true)) as unknown as AreaPoint;
  const last: AreaPoint = [0, 1, 2].map((axis) => pick(left.last[axis], right.last[axis], false)) as unknown as AreaPoint;
  return first.some((value, axis) => value > last[axis]) ? undefined : { first, last };
}

/** The parts of `box` outside `hole`, at most two for each axis. */
export function subtractBox(box: AreaBox, hole: AreaBox): AreaBox[] {
  const shared = intersectBoxes(box, hole);
  if (shared === undefined) return [box];
  const parts: AreaBox[] = [];
  let { first, last } = box;
  for (let axis = 0; axis < 3; axis += 1) {
    if (first[axis] < shared.first[axis]) parts.push({ first, last: replaced(last, axis, shared.first[axis] - 1n) });
    if (last[axis] > shared.last[axis]) parts.push({ first: replaced(first, axis, shared.last[axis] + 1n), last });
    first = replaced(first, axis, shared.first[axis]);
    last = replaced(last, axis, shared.last[axis]);
  }
  return parts;
}

function without(boxes: readonly AreaBox[], holes: readonly AreaBox[]): AreaBox[] {
  let rest = [...boxes];
  for (const hole of holes) rest = rest.flatMap((box) => subtractBox(box, hole));
  return rest;
}

/** The boxes of a validated area selection, without overlaps. */
export function areaBoxes(areas: ChunkWatchAreas): { dims: 2 | 3; boxes: AreaBox[] } {
  const flat = areas.areas ?? (areas.area === undefined ? undefined : [areas.area]);
  const boxes = flat === undefined
    ? (areas.areas3D ?? [areas.area3D!]).map((box): AreaBox => ({
        first: [BigInt(box.cx0), BigInt(box.cy0), BigInt(box.cz0)], last: [BigInt(box.cx1), BigInt(box.cy1), BigInt(box.cz1)] }))
    : flat.map((box): AreaBox => ({ first: [BigInt(box.cx0), BigInt(box.cy0), 0n], last: [BigInt(box.cx1), BigInt(box.cy1), 0n] }));
  const disjoint: AreaBox[] = [];
  for (const box of boxes) disjoint.push(...without([box], disjoint));
  return { dims: flat === undefined ? 3 : 2, boxes: disjoint };
}

/**
 * The chunks of an area, built from scan pages and the pushes of one watch.
 *
 * The watch is attached before the first page is read, so a change is in a
 * page, in a push, or in both. Versions decide: a push changes a chunk only
 * above the version that the page has for it. A page does not list empty
 * chunks, so for a chunk that is absent from it the bound is the version of its
 * last change after the page's position, or else that position.
 */
export class AreaState {
  readonly chunks = new Map<string, AreaForm>();
  /** Encoded bytes of the chunks, with a fixed amount for each of them. */
  bytes = 0;
  /** The same for pushes that wait for the page being read. */
  waitingBytes = 0;
  private parts: AreaPart[] = [];
  private reading: AreaPart[] | null = null;
  private readonly waiting = new Map<string, AreaPush>();
  // The pages read so far include no change above this revision.
  private through = 0n;

  constructor(private boxes: readonly AreaBox[], public revision: bigint) {
    this.parts = boxes.map((box) => ({ box, done: false, pages: [] }));
  }

  /** Every chunk of the area has been read. */
  get complete(): boolean { return this.parts.every((part) => part.done); }

  /** The chunks equal the area on the server at `revision`. */
  get consistent(): boolean { return this.complete && this.revision >= this.through; }

  has(point: AreaPoint): boolean { return this.boxes.some((box) => contains(box, point)); }

  /** Starts the next page. Pushes for its box wait until finish() or cancel(). */
  next(): { box: AreaBox; after?: AreaPoint } | undefined {
    const part = this.parts.find(({ done }) => !done);
    if (part === undefined) return undefined;
    this.cancel();
    this.reading = [part];
    return { box: part.box, after: part.after };
  }

  /** Drops the page being read. A later page includes the pushes that waited for it. */
  cancel(): void {
    this.reading = null;
    this.waiting.clear();
    this.waitingBytes = 0;
  }

  /** Adds the page and the pushes that waited for it. Returns the chunks it loaded. */
  finish(page: AreaPage): AreaForm[] {
    const reading = this.reading ?? [];
    const loaded = new Set<string>();
    // A move can have split the box of the page or left a part of it.
    for (const part of reading) {
      part.after = page.last;
      part.done = page.last === undefined;
      part.pages.push({ last: page.last, position: page.position, changed: page.changed });
    }
    for (const form of page.forms) {
      if (!reading.some(({ box }) => contains(box, form.point))) continue;
      this.put(form);
      loaded.add(areaKey(form.point));
    }
    if (page.through > this.through) this.through = page.through;
    const waiting = [...this.waiting.values()];
    this.cancel();
    for (const push of waiting) if (this.apply(push) !== undefined) loaded.add(areaKey(push.point));
    this.settle();
    return [...loaded].flatMap((key) => this.chunks.get(key) ?? []);
  }

  /** Applies a push and returns the chunks that it changed. */
  push(revision: bigint, pushes: readonly AreaPush[]): AreaPush[] {
    const changes = pushes.flatMap((push) => this.apply(push) ?? []);
    this.advance(revision);
    return changes;
  }

  advance(revision: bigint): void {
    if (revision > this.revision) this.revision = revision;
    this.settle();
  }

  /**
   * Switches to new areas after the watch did. Chunks inside both keep their
   * state, since the watch has covered them without a break. Returns the
   * chunks that left.
   */
  move(boxes: readonly AreaBox[]): AreaPoint[] {
    const reading = this.reading === null ? null : new Set(this.reading);
    const parts: AreaPart[] = [], stillReading: AreaPart[] = [];
    for (const part of this.parts) {
      for (const box of boxes) {
        const shared = intersectBoxes(part.box, box);
        if (shared === undefined) continue;
        const kept = { ...part, box: shared, pages: [...part.pages] };
        parts.push(kept);
        if (reading?.has(part)) stillReading.push(kept);
      }
    }
    const missing = without(boxes, parts.map(({ box }) => box));
    this.parts = [...parts, ...missing.map((box) => ({ box, done: false, pages: [] }))];
    this.reading = reading === null ? null : stillReading;
    this.boxes = boxes;
    const released: AreaPoint[] = [];
    for (const [key, { point }] of this.chunks) {
      if (this.has(point)) continue;
      released.push(point);
      this.remove(key);
    }
    this.settle();
    return released;
  }

  private apply(push: AreaPush): AreaPush | undefined {
    const part = this.parts.find(({ box }) => contains(box, push.point));
    if (part === undefined) return undefined;
    const key = areaKey(push.point);
    if (!part.done && (part.after === undefined || comparePoints(push.point, part.after) > 0)) {
      // The next page starts after this push arrived and includes it. Only the
      // page being read can be older. The newest form replaces earlier ones.
      if (this.reading?.includes(part)) this.wait(key, push);
      return undefined;
    }
    const known = this.chunks.get(key);
    if (known !== undefined ? push.version <= known.version : push.form === null || push.version <= this.bound(part, push.point, key)) return undefined;
    if (push.form !== null) return this.put({ point: push.point, version: push.version, form: push.form });
    this.remove(key);
    return push;
  }

  // The newest version that the page of an absent chunk already accounts for.
  // The change that the server listed after the page counts as new: if it
  // emptied the chunk, its push has no form and changes nothing.
  private bound(part: AreaPart, point: AreaPoint, key: string): bigint {
    const page = part.pages.find(({ last }) => last === undefined || comparePoints(point, last) <= 0);
    if (page === undefined) return 0n;
    const changed = page.changed.get(key);
    return changed === undefined ? page.position : changed - 1n;
  }

  private wait(key: string, push: AreaPush): void {
    const known = this.waiting.get(key);
    if (known !== undefined && known.version >= push.version) return;
    this.waitingBytes += (push.form?.length ?? 0) - (known === undefined ? -CHUNK_OVERHEAD : known.form?.length ?? 0);
    this.waiting.set(key, push.form === null ? push : { ...push, form: owned(push.form) });
  }

  private put({ point, version, form }: AreaForm): AreaForm {
    const key = areaKey(point), kept = { point, version, form: owned(form) };
    this.remove(key);
    this.chunks.set(key, kept);
    this.bytes += form.length + CHUNK_OVERHEAD;
    return kept;
  }

  private remove(key: string): void {
    const known = this.chunks.get(key);
    if (known === undefined) return;
    this.chunks.delete(key);
    this.bytes -= known.form.length + CHUNK_OVERHEAD;
  }

  // Later pushes are above the feed position, so bounds below it are spent.
  private settle(): void {
    if (this.revision < this.through) return;
    if (this.complete) this.parts = this.boxes.map((box) => ({ box, done: true, pages: [] }));
    // A later page of the same box must not bound the chunks of these.
    else for (const part of this.parts) part.pages = part.done || part.after === undefined ? [] : [{ last: part.after, position: 0n, changed: new Map() }];
  }
}
