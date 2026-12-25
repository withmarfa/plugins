import type { Entry, OutboundIntent } from "@withmarfa/connector";
import { plainPassage } from "./display.js";
import { sentHighlight } from "./highlight-create.js";

export interface Held {
  key(key: string): boolean;
  entry(entry: Entry): boolean;
  // Whether an unknown highlight of this text may be one just made in Marfa.
  passage(text: unknown): boolean;
  // No scope of that type can save progress until the create settles.
  unlinkedCreate: boolean;
}

export const nothingHeld: Held = {
  key: () => false,
  entry: () => false,
  passage: () => false,
  unlinkedCreate: false,
};

export class ProgressNotSaved extends Error {
  constructor(
    what: string,
    readonly reason: string,
    /** Marfa's reason, where it refused every row of a page alike. */
    readonly refusal?: string,
  ) {
    super(
      `${what} was not saved: ${reason}${refusal === undefined ? "" : `, ${refusal}`}`,
    );
    this.name = "ProgressNotSaved";
  }
}

export const unconfirmedSave =
  "Something made in Marfa was sent to Readwise but not confirmed, so Readwise cannot record its progress and imports nothing new. Let the connector send changes to Readwise again, and it settles once; the next run then imports again. Nothing is lost.";

/** The rows a write under way still speaks for, which a read must not write over or make a second time. */
export function heldRows(
  intents: readonly OutboundIntent[],
  account: string,
): Held {
  if (intents.length === 0) return nothingHeld;
  const keys = new Set<string>();
  const passages = new Set<string>();
  let unlinkedCreate = false;
  for (const { change, request, suspended, requestNotApplied } of intents) {
    const made = sentHighlight(request, account);
    if (made?.passage !== undefined && requestNotApplied !== true)
      passages.add(made.passage);
    const link = change.item.properties["canonical_key"];
    for (const key of [change.item.id, change.item.source_id, link, made?.link])
      if (typeof key === "string") keys.add(key);
    if (suspended === true && change.kind === "created" && link === undefined)
      unlinkedCreate = true;
  }
  const key = (value: unknown) => typeof value === "string" && keys.has(value);
  return {
    key,
    unlinkedCreate,
    entry: (entry) =>
      key(entry.source_id) || key(entry.properties["canonical_key"]),
    passage: (text) =>
      typeof text === "string" && passages.has(plainPassage(text)),
  };
}
