import { createHash } from "node:crypto";
import type { Entry, Item } from "@withmarfa/connector";

/** The fields of a highlight a person can change in Marfa and Readwise takes. */
export const written = ["text", "note", "color"] as const;
export type Written = (typeof written)[number];

const limit = 3;

export const digestOf = (value: string): string =>
  createHash("sha256").update(value.trim()).digest("hex").slice(0, 12);

/** The digests of the values Marfa replaced at Readwise in one field, the first one first. */
export function replacedIn(item: Item, field: Written): string[] {
  const held: unknown = item.properties["readwise_replaced"];
  const prefix = `${field}:`;
  return Array.isArray(held)
    ? held
        .filter((one): one is string => String(one).startsWith(prefix))
        .map((one) => one.slice(prefix.length))
    : [];
}

/** The row's digests with these values added. Each field keeps its first, which is the source's own, and its last two. */
export function replacedWith(
  item: Item,
  values: Partial<Record<Written, string>>,
): string[] | undefined {
  const digests = written.flatMap((field) => {
    const value = values[field];
    const held = replacedIn(item, field);
    const all = new Set(
      value === undefined ? held : [...held, digestOf(value)],
    );
    const [first, ...later] = all;
    return (first === undefined ? [] : [first, ...later.slice(1 - limit)]).map(
      (digest) => `${field}:${digest}`,
    );
  });
  return digests.length === 0 ? undefined : digests;
}

export function replacedBy(item: Item, entry: Entry): Written[] {
  const { movedFrom, properties } = entry;
  const fields =
    movedFrom !== undefined
      ? written
      : properties["readwise_updated_at"] ===
          item.properties["readwise_updated_at"]
        ? []
        : putBack(item, properties);
  // No API changes the words of a highlight from Reader, so nothing replaces them in Marfa either.
  return fields.filter(
    (field) => field !== "text" || properties["readwise_source"] !== "reader",
  );
}

export function putBack(
  item: Item,
  values: Readonly<Record<string, unknown>>,
): Written[] {
  return written.filter((field) => {
    const value = values[field];
    return (
      typeof value === "string" &&
      value !== item.properties[field] &&
      replacedIn(item, field).includes(digestOf(value))
    );
  });
}
