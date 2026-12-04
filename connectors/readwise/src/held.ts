import type { Entry, OutboundIntent } from "@withmarfa/connector";

export interface Held {
  key(key: string | undefined): boolean;
  entry(entry: Entry): boolean;
  // No scope of that type can save progress until the create settles.
  unlinkedCreate: boolean;
}

export const nothingHeld: Held = {
  key: () => false,
  entry: () => false,
  unlinkedCreate: false,
};

export class ProgressNotSaved extends Error {
  constructor(
    what: string,
    readonly reason: string,
  ) {
    super(`${what} was not saved: ${reason}`);
    this.name = "ProgressNotSaved";
  }
}

export const unconfirmedSave =
  "A save to Reader was sent but not confirmed, so Readwise cannot record its progress and imports nothing new. Turn Reader back on with writes allowed, or wait until Reader can be written, and the save settles once; the next run then imports again. Nothing is lost.";

export function heldRows(
  intents: readonly OutboundIntent[],
  writable: boolean,
): Held {
  if (writable || intents.length === 0) return nothingHeld;
  const keys = new Set<string>();
  let unlinkedCreate = false;
  for (const { change } of intents) {
    keys.add(change.item.id);
    if (change.item.source_id) keys.add(change.item.source_id);
    const link = change.item.properties["canonical_key"];
    if (typeof link === "string") keys.add(link);
    else if (change.kind === "created") unlinkedCreate = true;
  }
  const key = (value: string | undefined) =>
    value !== undefined && keys.has(value);
  return {
    key,
    unlinkedCreate,
    entry: (entry) =>
      key(entry.source_id) ||
      (typeof entry.properties["canonical_key"] === "string" &&
        key(entry.properties["canonical_key"])),
  };
}
