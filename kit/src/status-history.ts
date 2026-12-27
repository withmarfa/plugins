import type { Item } from "./define.js";
import type { Version } from "./marfa.js";

type StatusVersion = Pick<Item, "type" | "version" | "properties" | "writer">;
export type Literal = string | null;

export function statusHistory(
  history: readonly Version[],
  row: Item,
  field: string,
  keyId: string,
  keyCreatedAt: string,
  since: string | undefined,
  previousWriters: readonly string[] = [],
) {
  const literal = (version: StatusVersion): Literal => {
    const value = version.properties[field];
    return typeof value === "string" ? value : null;
  };
  let next: StatusVersion = row;
  let edited = false;
  let before: Literal | undefined;
  let editAt: string | undefined;
  const firstOwnVersion =
    history.find((v) => v.writer?.kind === "key" && v.writer.id === keyId)
      ?.version ?? Infinity;
  for (const previous of history.toReversed()) {
    if (previous.version !== next.version - 1) break;
    const at = Date.parse(previous.created_at);
    if (since !== undefined && at < Date.parse(since))
      return {
        base: literal(next),
        edited,
        editAt,
        origin: "agreement" as const,
      };
    const moved = previous.type !== next.type;
    if (moved || literal(previous) !== literal(next)) {
      if (since !== undefined && at === Date.parse(since)) {
        // Agreement and item writes are separate transactions. A timestamp
        // tie cannot order them. A type change still identifies its landing.
        if (!moved) break;
      }
      if (
        next.writer?.kind === "key" &&
        (next.writer.id === keyId || previousWriters.includes(next.writer.id))
      )
        return {
          base: literal(next),
          edited,
          editAt,
          writtenAt: previous.created_at,
          origin: moved ? ("move" as const) : ("connector" as const),
        };
      // Minting the host's current key revoked its predecessor. An earlier
      // write from another key might still be the connector's.
      if (
        moved ||
        !next.writer ||
        (next.writer.kind === "key" &&
          next.version <= firstOwnVersion &&
          at <= Date.parse(keyCreatedAt))
      )
        break;
      edited = true;
      editAt ??= previous.created_at;
      before = literal(previous);
    }
    next = previous;
  }
  if (
    next.version === 1 &&
    since !== undefined &&
    Date.parse(row.created_at) <= Date.parse(since)
  )
    return {
      base: literal(next),
      edited,
      editAt,
      origin: "agreement" as const,
    };
  if (
    next.version === 1 &&
    next.writer?.kind === "key" &&
    (next.writer.id === keyId || previousWriters.includes(next.writer.id))
  )
    return {
      base: literal(next),
      edited,
      editAt,
      writtenAt: row.created_at,
      origin: "connector" as const,
    };
  return { base: before, edited, editAt, origin: "gap" as const };
}

// The word that the item held on the kind's own type, where moves alone took it to
// the one it holds now.
export function setOnOwn(
  row: StatusVersion,
  history: readonly Version[],
  own: string,
  field: string | undefined,
  ownField: string | undefined,
): string | undefined {
  if (field === undefined || ownField === undefined) return undefined;
  const wordOf = ({ type, properties }: StatusVersion): unknown =>
    type === own
      ? properties[ownField]
      : (properties[field] ?? properties[ownField]);
  let next = row;
  for (const before of history.toReversed()) {
    const word = wordOf(before);
    if (before.version !== next.version - 1 || typeof word !== "string")
      return undefined;
    if (before.type === own) return next.type === own ? undefined : word;
    if (before.type === next.type && word !== wordOf(next)) return undefined;
    next = before;
  }
  return undefined;
}
