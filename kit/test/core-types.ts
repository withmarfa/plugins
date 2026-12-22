import { createClient } from "@withmarfa/client";
import { ProofServer } from "../../scripts/dist/proof/server.js";

export type ServedType = Record<string, unknown> & { readonly id: string };

/** Marfa's own `core.*` types, as the pinned server answers them. */
export async function readCoreTypes(): Promise<ServedType[]> {
  const server = new ProofServer();
  try {
    const { url, key } = await server.boot();
    const { data, error } = await createClient({
      baseUrl: url,
      credential: key,
    }).GET("/types");
    if (data === undefined)
      throw new Error(`the types were refused: ${JSON.stringify(error)}`);
    return (data as unknown as { data: ServedType[] }).data.filter(({ id }) =>
      id.startsWith("core."),
    );
  } finally {
    await server.stop();
  }
}
