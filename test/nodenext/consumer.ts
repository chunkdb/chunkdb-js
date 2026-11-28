// Compiled with NodeNext resolution against the built package declarations.
// Run npm run build before npm run test:types; the package exports point at dist/.
import { ChunkError, connectUri, type ChunkBits, type ChunkClient, type ChunkReply } from "@chunkdb/client";

export async function ping(uri: string): Promise<ChunkReply> {
  const client: ChunkClient = await connectUri(uri);
  try {
    return await client.execute("PING");
  } catch (error) {
    if (error instanceof ChunkError) {
      throw new Error(error.message);
    }
    throw error;
  } finally {
    await client.close();
  }
}

export async function typedRows(client: ChunkClient, form: Uint8Array) {
  const mapper = await client.rowMapper("world", {
    dims: 3,
    columns: {
      wide: "u64", short: { type: "i53" }, ratio: "f32", label: { type: "text(16)", nullable: true },
      enabled: "bool", flags: "bits(9)", payload: "bytes(32)",
    },
    chunkColumns: { owner: "text(16)" },
  });
  const full: { wide: bigint; short: number; ratio: number; label: string | null; enabled: boolean; flags: ChunkBits; payload: Buffer } | null =
    await mapper.getBlock([1n, 2n, 3n]);
  const chunk = mapper.decodeChunk(form, { columns: ["wide", "label"], scale: 2, reduction: "MAX" });
  if (chunk === null) return full;
  const projected = chunk.row(0);
  const owner: string = chunk.metadata.owner;
  if (projected === null) return owner;
  const wide: bigint = projected.wide;
  const label: string | null = projected.label;
  // @ts-expect-error The projection omits this field.
  projected.short;
  // @ts-expect-error A 3D mapper requires three coordinates.
  await mapper.getBlock([1, 2]);
  return { owner, wide, label };
}
