import type { ChunkClient } from "./client.js";
import { ChunkProtocolError } from "./errors.js";
import type { TableLayout } from "./schema.js";
import { checkScale, decodeSectionedChunk } from "./sectioned-chunk.js";
import type { ChunkAreaScaleOptions, ChunkAxis, ChunkColumn, ChunkRow, ChunkState, ChunkTableSchema, ChunkValue } from "./types.js";
import { ChunkBits, checkName, encodeParameter, formatColumnType, parseColumnType, requestError } from "./values.js";

export const kRowLayout = Symbol("rowLayout");

export type ChunkRowColumnType = "bool" | "f32" | "f64" | `${"u" | "i"}${number}` | `${"bits" | "text" | "bytes"}(${number})`;

export type ChunkRowColumns = Readonly<Record<string, ChunkRowColumnType | { readonly type: ChunkRowColumnType; readonly nullable?: boolean }>>;

/** The expected block and chunk column names, types and nullability of a table. */
export interface ChunkRowDescription {
  readonly dims: 2 | 3;
  readonly columns: ChunkRowColumns;
  readonly chunkColumns?: ChunkRowColumns;
}

type Wide = 54 | 55 | 56 | 57 | 58 | 59 | 60 | 61 | 62 | 63 | 64;
type ValueOf<T> = T extends { readonly type: infer Type }
  ? ValueOf<Type> | (true extends T["nullable" & keyof T] ? null : never)
  : T extends `${"u" | "i"}${infer Bits extends number}` ? number extends Bits ? number | bigint : Bits extends Wide ? bigint : number
    : T extends "f32" | "f64" ? number
      : T extends "bool" ? boolean
        : T extends `text(${number})` ? string
          : T extends `bytes(${number})` ? Buffer
            : T extends `bits(${number})` ? ChunkBits : never;

export type ChunkMappedRow<Columns extends ChunkRowColumns> = { -readonly [Name in keyof Columns]: ValueOf<Columns[Name]> };

type BlockName<S extends ChunkRowDescription> = keyof S["columns"] & string;
type BlockPoint<D extends 2 | 3> = D extends 2 ? readonly [number, number] : readonly [ChunkAxis, ChunkAxis, ChunkAxis];
type Metadata<S extends ChunkRowDescription> = S extends { chunkColumns: infer Columns extends ChunkRowColumns }
  ? ChunkMappedRow<Columns> : ChunkRow;

type PickTuple<Row, Names extends readonly (keyof Row)[], Found extends keyof Row = never> =
  Names extends readonly [infer First extends keyof Row, ...infer Rest extends readonly (keyof Row)[]]
    ? First extends keyof Row ? PickTuple<Row, Rest, Found | First> : never
    : Pick<Row, Found>;

type Select<Row, Names> = Names extends readonly [] ? Row
  : Names extends readonly (keyof Row)[]
    ? number extends Names["length"] ? Partial<Pick<Row, Names[number]>> : PickTuple<Row, Names>
    : Row;

/** Chunk metadata and random access to typed block or sample rows in x-fastest order. */
export interface ChunkMappedChunk<Row, Metadata> extends Omit<ChunkState, "columns" | "present" | "metadata"> {
  metadata: Metadata;
  /** Returns null for an absent block or sample. */
  row(index: number): Row | null;
}

export interface ChunkMapFormOptions<Names extends readonly string[] | undefined = readonly string[]> extends ChunkAreaScaleOptions {
  columns?: Names;
}

type RowClient = Pick<ChunkClient, typeof kRowLayout | "getBlockWithMetadata" | "getBlock3DWithMetadata">;
type ColumnSpecs = ReadonlyMap<string, { type: string; nullable: boolean }>;

function capture(columns: ChunkRowColumns): ColumnSpecs {
  return new Map(Object.entries(columns).map(([name, entry]) => {
    checkName(name, "a column name");
    const type = typeof entry === "string" ? entry : entry.type;
    if (formatColumnType(parseColumnType(type)) !== type) throw requestError(`use the canonical type name for ${name}`, "DESCRIBE");
    return [name, { type, nullable: typeof entry !== "string" && entry.nullable === true }] as const;
  }));
}

function matches(columns: readonly ChunkColumn[], expected: ColumnSpecs): boolean {
  return columns.length === expected.size && columns.every((column) => {
    const spec = expected.get(column.name);
    return spec !== undefined && spec.type === formatColumnType(column.type) && spec.nullable === column.nullable;
  });
}

function checkValue(column: ChunkColumn, value: ChunkValue): void {
  if (value !== null) {
    const type = column.type;
    const valid = type.kind === "u" || type.kind === "i" ? typeof value === (type.bits > 53 ? "bigint" : "number")
      : type.kind === "f32" || type.kind === "f64" ? typeof value === "number"
        : type.kind === "bool" ? typeof value === "boolean"
          : type.kind === "text" ? typeof value === "string"
            : type.kind === "bits" ? value instanceof ChunkBits : Buffer.isBuffer(value);
    if (!valid) throw requestError(`row value does not match ${column.name} (${column.typeName})`);
  }
  encodeParameter(column, value);
}

/** A row mapper bound to the schema version returned by DESCRIBE. */
export class ChunkRowMapper<S extends ChunkRowDescription> {
  private constructor(private readonly client: RowClient, private readonly layout: TableLayout) {}

  /** @internal */
  static async open<const S extends ChunkRowDescription>(client: RowClient, table: string, description: S): Promise<ChunkRowMapper<S>> {
    const dims = description.dims;
    const columns = capture(description.columns);
    const metadata = capture(description.chunkColumns ?? {});
    const layout = await client[kRowLayout](checkName(table, "a table name"));
    const schema = layout.schema;
    if (schema.table !== table || (schema.dims ?? 2) !== dims || !matches(schema.columns, columns) || !matches(schema.chunkColumns ?? [], metadata)) {
      throw new ChunkProtocolError(`row description does not match DESCRIBE ${table}`, { phase: "protocol", command: "DESCRIBE" });
    }
    return new ChunkRowMapper<S>(client, layout);
  }

  get schemaVersion(): ChunkTableSchema["version"] { return this.layout.schema.version; }

  /** Reads a block and checks the producing schema version against this mapper. */
  async getBlock<const Names extends readonly BlockName<S>[] | undefined = undefined>(point: BlockPoint<S["dims"]>, columns?: Names):
    Promise<Select<ChunkMappedRow<S["columns"]>, Names> | null> {
    const { schema } = this.layout;
    const coordinates: BlockPoint<2 | 3> = point;
    if (coordinates.length !== (schema.dims ?? 2)) throw requestError("block coordinates have the wrong table dimensionality", "GET BLOCK");
    const selected = this.select(columns);
    const names = selected.map((column) => column.name);
    const options = { table: schema.table, columns: names };
    const block = coordinates.length === 2 ? await this.client.getBlockWithMetadata(coordinates[0], coordinates[1], options)
      : await this.client.getBlock3DWithMetadata(coordinates[0], coordinates[1], coordinates[2], options);
    if (block.schemaVersion !== BigInt(schema.version)) {
      throw new ChunkProtocolError(`schema of ${schema.table} changed; bind a new row mapper`, { phase: "protocol", command: "GET BLOCK" });
    }
    return this.mapRow(block.row, selected) as Select<ChunkMappedRow<S["columns"]>, Names> | null;
  }

  /** Maps a decoded block row, for example from a watch. Use the same projection as the read. */
  mapBlock<const Names extends readonly BlockName<S>[] | undefined = undefined>(row: ChunkRow | null, columns?: Names):
    Select<ChunkMappedRow<S["columns"]>, Names> | null {
    return this.mapRow(row, this.select(columns)) as Select<ChunkMappedRow<S["columns"]>, Names> | null;
  }

  /** Maps a raw full, projected or scaled chunk form. The options match the read that produced it. */
  decodeChunk<const Names extends readonly BlockName<S>[] | undefined = undefined>(form: Uint8Array | null,
    options: ChunkMapFormOptions<Names> = {}): ChunkMappedChunk<Select<ChunkMappedRow<S["columns"]>, Names>, Metadata<S>> | null {
    const selected = this.select(options.columns);
    const scale = options.scale === undefined && options.reduction === undefined ? undefined : checkScale(options.scale, options.reduction);
    if (form === null) return null;
    const indexes = selected.map((column) => this.layout.schema.columns.indexOf(column));
    const { columns, present, metadata, ...chunk } = decodeSectionedChunk(this.layout, form, indexes, scale);
    return {
      ...chunk,
      metadata: metadata as Metadata<S>,
      row(index) {
        if (!Number.isSafeInteger(index) || index < 0 || index >= present.length) throw new RangeError("row index is outside the chunk");
        if (!present[index]) return null;
        return Object.fromEntries(selected.map(({ name }) => [name, columns[name][index]])) as Select<ChunkMappedRow<S["columns"]>, Names>;
      },
    };
  }

  private select(names: readonly string[] | undefined): readonly ChunkColumn[] {
    const columns = this.layout.schema.columns;
    if (names === undefined || names.length === 0) return columns;
    if (new Set(names).size !== names.length) throw requestError("row projection accepts no duplicates");
    return names.map((name) => {
      const column = columns.find((item) => item.name === name);
      if (column === undefined) throw requestError(`row projection has no column ${name}`);
      return column;
    });
  }

  private mapRow(row: ChunkRow | null, columns: readonly ChunkColumn[]): ChunkRow | null {
    if (row === null) return null;
    if (Object.keys(row).length !== columns.length) throw requestError("row columns do not match the requested projection");
    return Object.fromEntries(columns.map((column) => {
      if (!Object.hasOwn(row, column.name)) throw requestError(`row is missing column ${column.name}`);
      const value = row[column.name];
      checkValue(column, value);
      return [column.name, value];
    }));
  }
}
