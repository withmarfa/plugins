import type { Item } from "@withmarfa/connector";
import type { OutboundContext } from "./outbound-vendor.js";

/** What the connector reads back from a source, the IDs first: on another type, a row holds none of them itself. */
export const sourceReadsBack = [
  "readwise_id",
  "external_id",
  "readwise_source",
  "reader_metadata",
] as const;

/** The row being carried with these fields as the connector last gave them, since a change holds only what its type does. */
export async function withReadBack(
  item: Item,
  fields: readonly string[],
  { inspect, written }: Pick<OutboundContext, "inspect" | "written">,
): Promise<Item> {
  const held = written(item.type);
  const missing = fields.filter((field) => !held.includes(field));
  const link = item.properties["canonical_key"];
  if (missing.length === 0 || typeof link !== "string") return item;
  const { items } = await inspect(item.type, { links: [link] });
  const row = items.find(({ id }) => id === item.id);
  return {
    ...item,
    properties: {
      ...item.properties,
      ...Object.fromEntries(
        missing.map((field) => [field, row?.properties[field]]),
      ),
    },
  };
}
