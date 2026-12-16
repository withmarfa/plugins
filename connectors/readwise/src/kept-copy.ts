import { createHash } from "node:crypto";
import type { Entry, Item } from "@withmarfa/connector";
import { identity, properties } from "./mapping.js";
import { replacedBy, written } from "./replaced.js";
import { sourceType } from "./types.js";

const keptKind = "kept-highlight";
export const isKeptCopy = (link: unknown): boolean =>
  typeof link === "string" && link.includes(`:${keptKind}:`);

export function keptCopy(
  account: string,
  row: Item,
  entry: Entry,
): Entry | undefined {
  const own = replacedBy(row, entry).filter((field) => {
    const value = row.properties[field];
    return (
      typeof value === "string" &&
      value.trim() !== "" &&
      value !== entry.properties[field]
    );
  });
  if (own.length === 0) return undefined;
  const digest = createHash("sha256")
    .update(JSON.stringify(written.map((field) => row.properties[field])))
    .digest("hex")
    .slice(0, 12);
  const link = `${account}:${keptKind}:${row.id}-${digest}`;
  const source = Number(row.properties["readwise_source_id"]);
  return {
    source_id: link,
    ...(row.occurred_at && { occurred_at: row.occurred_at }),
    properties: properties({
      ...row.properties,
      canonical_key: link,
      readwise_id: undefined,
      readwise_replaced: undefined,
    }),
    tags: ["my-version"],
    ...(source > 0 && {
      connections: {
        "excerpt-of": [
          { type: sourceType.id, id: identity(account, "source", source) },
        ],
      },
    }),
  };
}
