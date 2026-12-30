import { comparePoints, type AreaPoint } from "./area-state.js";
import { ChunkProtocolError } from "./errors.js";
import { areaContains, checkArea, type RangeArea } from "./range-map.js";
import type { ChunkAggregateValue } from "./types.js";
import { requestError } from "./values.js";

/** One chunk of a page. `size` is what counts toward the byte limit. */
export interface RangeRow<T> { readonly point: AreaPoint; readonly size: number; readonly value: T }

/** The rows up to `after` in coordinate order, or up to the end of the area without it. */
export interface RangePage<T> { readonly rows: readonly RangeRow<T>[]; readonly after?: AreaPoint }

/** Limits of a merged page. One row can be above `bytes`. */
export interface RangePageLimits { readonly rows: number; readonly bytes: number }

function invalid(message: string): never { throw new ChunkProtocolError(message, { phase: "protocol" }); }

/**
 * Makes one page from the pages of several owners. Every owner gets the same
 * AFTER, also outside its area, which needs the feature `area_within`. The page
 * ends at the lowest position that an unfinished owner reached. Rows above it
 * are read again with the next page, so the merge never holds more than one page
 * and the page being added.
 */
export class RangeMerge<T> {
  // The areas that nobody asked for yet, the lowest corner last.
  private readonly order: number[];
  private readonly state: Array<"idle" | "asked" | "added">;
  private rows: RangeRow<T>[] = [];
  private cut?: AreaPoint;

  /** Starts a page after a position. The areas are disjoint, as `cover` returns them. */
  constructor(private readonly areas: readonly RangeArea[], private readonly after: AreaPoint | undefined, private readonly limits: RangePageLimits) {
    if (!Number.isSafeInteger(limits.rows) || limits.rows < 1 || !Number.isSafeInteger(limits.bytes) || limits.bytes < 1) {
      throw requestError("a merged page needs positive limits");
    }
    areas.forEach(checkArea);
    this.state = areas.map(() => "idle");
    this.order = areas.map((_, index) => index).sort((a, b) => comparePoints(areas[b].box.first, areas[a].box.first) || b - a);
  }

  // Whether the area can have a row of this page.
  private open(index: number): boolean {
    const { first, last } = this.areas[index].box;
    return (this.after === undefined || comparePoints(last, this.after) > 0) &&
      (this.cut === undefined || comparePoints(first, this.cut) <= 0);
  }

  /**
   * The index of an area whose page is needed, the lowest areas first. Pages can
   * be read in parallel or one after another. In the second case a page that
   * ends early saves the requests to the owners above it.
   */
  next(): number | undefined {
    for (let index = this.order.pop(); index !== undefined; index = this.order.pop()) {
      // The end of the page only comes closer, so a skipped area stays out.
      if (!this.open(index)) continue;
      this.state[index] = "asked";
      return index;
    }
    return undefined;
  }

  /** Take the page of an area, read with the limits and the position of the merge. */
  add(index: number, { rows, after }: RangePage<T>): void {
    if (this.state[index] !== "asked") throw requestError("a merged page did not ask for this area");
    if (rows.length > this.limits.rows) invalid("a page has more rows than its limit");
    const area = this.areas[index];
    let previous = this.after;
    for (const { point, size } of rows) {
      if (!Number.isSafeInteger(size) || size < 0 || !areaContains(area, point) || (previous !== undefined && comparePoints(point, previous) <= 0)) {
        invalid("the rows of a page are outside its area or not in order");
      }
      previous = point;
    }
    if (after !== undefined) {
      if (!areaContains(area, after) || (this.after !== undefined && comparePoints(after, this.after) <= 0) ||
          (rows.length !== 0 && comparePoints(after, previous!) < 0)) invalid("the position of a page does not advance in its area");
      if (this.cut === undefined || comparePoints(after, this.cut) < 0) this.cut = after;
    }
    this.state[index] = "added";
    this.merge(rows);
  }

  private merge(added: readonly RangeRow<T>[]): void {
    const old = this.rows, kept: RangeRow<T>[] = [];
    this.rows = kept;
    let bytes = 0, i = 0, j = 0;
    while (i < old.length || j < added.length) {
      const fromAdded = i === old.length || (j < added.length && comparePoints(added[j].point, old[i].point) < 0);
      const row = fromAdded ? added[j++] : old[i++];
      if (this.cut !== undefined && comparePoints(row.point, this.cut) > 0) return;
      if (kept.length === this.limits.rows || (kept.length !== 0 && row.size > this.limits.bytes - bytes)) {
        this.cut = kept[kept.length - 1].point;
        return;
      }
      kept.push(row);
      bytes += row.size;
    }
  }

  /** The merged page once every needed area has one. */
  page(): RangePage<T> {
    if (this.state.some((state, index) => state !== "added" && this.open(index))) throw requestError("a merged page misses the page of an owner");
    return { rows: this.rows, after: this.cut };
  }
}

/** A function of AGGREGATE. `sum` also combines the counts of COUNT and of writes. */
export type RangeAggregate = "sum" | "min" | "max";

const mixedTypes = (): never => invalid("the owners returned different types for one result");

/**
 * Combine the results of one function over disjoint areas. The order of the
 * owners matters only for the last digits of a float sum.
 */
export function combineAggregates(op: RangeAggregate, a: ChunkAggregateValue, b: ChunkAggregateValue): ChunkAggregateValue {
  if (a === null) return b;
  if (b === null) return a;
  if (typeof a === "bigint" && typeof b === "bigint") {
    if (op === "sum") return a + b;
    return (b < a) === (op === "min") ? b : a;
  }
  if (typeof a !== "number" || typeof b !== "number") return mixedTypes();
  if (op === "sum") return a + b;
  // The server orders NaN above every other value.
  return (b < a || (Number.isNaN(a) && !Number.isNaN(b))) === (op === "min") ? b : a;
}

/**
 * AVG over several owners. The count has to leave out NULL, as the sum does:
 * COUNT(*) counts these blocks too, unless the condition of the statement
 * excludes them.
 */
export function averageAggregate(sum: ChunkAggregateValue, count: ChunkAggregateValue): number | null {
  if (typeof count !== "bigint" || count < 0n) return mixedTypes();
  return count === 0n || sum === null ? null : Number(sum) / Number(count);
}
