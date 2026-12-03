import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import {
  defineConnector,
  main,
  type Change,
  type Entry,
} from "@withmarfa/connector";
import { isProgram } from "./program.js";

const source = "proof-tags";
export const bookmarkType = "proof.tags.bookmark";
export const clipType = "proof.tags.clip";

/** What the proof's service holds: each kind's things by ID, with the tags
 *  and favorite a person set on them there. */
export interface Held {
  bookmark: Record<string, { tags: string[]; favorite: boolean }>;
  clip: Record<string, { tags: string[]; favorite: boolean }>;
}

const vendorPath = process.env["PROOF_VENDOR"] ?? "";
const journal = process.env["PROOF_JOURNAL"] ?? "";

function held(): Held {
  return JSON.parse(readFileSync(vendorPath, "utf8")) as Held;
}

function entries(kind: keyof Held): Entry[] {
  return Object.entries(held()[kind]).map(([id, thing]) => ({
    source_id: id,
    properties: { title: `Thing ${id}`, vendor_id: `v-${id}` },
    tags: thing.tags,
    favorite: thing.favorite,
  }));
}

/** Applies a change to the service's own list, tag by tag, as a connector
 *  must; `PROOF_STOP_ON_CHANGE` ends the process first, as a stop between
 *  Marfa's write and the agreement would. */
function apply(change: Change): void {
  appendFileSync(
    journal,
    `${JSON.stringify({
      id: change.item.source_id,
      changed: [...change.changed],
      ...(change.tags !== undefined && { tags: change.tags }),
      ...(change.favorite !== undefined && { favorite: change.favorite }),
    })}\n`,
  );
  if (process.env["PROOF_STOP_ON_CHANGE"] === "1") process.exit(1);
  const now = held();
  const thing = now.bookmark[change.item.source_id ?? ""];
  if (thing === undefined) return;
  if (change.tags !== undefined) {
    const removed = new Set(change.tags.removed);
    thing.tags = [
      ...thing.tags.filter((tag) => !removed.has(tag)),
      ...change.tags.added.filter((tag) => !thing.tags.includes(tag)),
    ];
  }
  if (change.favorite !== undefined) thing.favorite = change.favorite;
  writeFileSync(vendorPath, JSON.stringify(now));
}

const fields = {
  title: { type: "string", required: true },
  vendor_id: { type: "string" },
} as const;

export const connector = defineConnector({
  name: source,
  description: "The proof's bookmarks and clips, tagged by a person.",
  source,
  types: [
    {
      name: "bookmark",
      direction: "both",
      tags: true,
      favorite: true,
      type: {
        id: bookmarkType,
        label: "Bookmark",
        description: "A bookmark a person tags and marks as a favorite.",
        link_field: "vendor_id",
        fields: {
          ...fields,
          labels: { type: "array", items_type: "string" },
        },
      },
      fields: ["title", "vendor_id"],
    },
    {
      name: "clip",
      direction: "in",
      tags: true,
      favorite: true,
      type: {
        id: clipType,
        label: "Clip",
        description: "A clip a person tags, which Marfa only reads.",
        link_field: "vendor_id",
        fields,
      },
      fields: ["title", "vendor_id"],
    },
  ],
  // The kit carries back only what `carries` names; `direction` is the
  // plugin's word for the owner.
  carries: () => [bookmarkType],
  async run(context) {
    await context.upsert(bookmarkType, entries("bookmark"));
    await context.upsert(clipType, entries("clip"));
  },
  onChange(change) {
    apply(change);
    return Promise.resolve(undefined);
  },
});

if (isProgram(import.meta.url)) await main(connector);
