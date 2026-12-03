import { appendFile } from "node:fs/promises";
import { defineConnector, main } from "@withmarfa/connector";
import { isProgram } from "./program.js";

export const holdsType = "proof.holds.entry";

/** What the vendor holds this run, which the proof names as JSON: the
 *  entries it lists, those it reports gone, and how many it holds in all. */
export interface HeldVendor {
  held: string[];
  gone: string[];
  size: number;
}

const vendor = (): HeldVendor =>
  JSON.parse(process.env["PROOF_HOLDS_VENDOR"] ?? "{}") as HeldVendor;

/** Where the connector notes each read and each delete, for the proof. */
const note = (line: string): Promise<void> =>
  appendFile(process.env["PROOF_HOLDS_LOG"] ?? "", `${line}\n`);

export const connector = defineConnector({
  name: "proof-holds",
  description: "The proof's reader that holds large deletes and archives.",
  source: "proof-holds",
  settings: [
    {
      name: "proof_holds_confirm_deletes",
      label: "Confirm deletes",
      kind: "text",
    },
    {
      name: "proof_holds_confirm_archives",
      label: "Confirm archives",
      kind: "text",
    },
  ],
  types: [
    {
      type: {
        id: holdsType,
        label: "Entry",
        description: "A holds proof row.",
        link_field: "vendor_id",
        fields: {
          title: { type: "string", required: true },
          children: { type: "string" },
          vendor_id: { type: "string" },
        },
      },
      fields: ["title", "children", "vendor_id"],
      holdArchives: true,
    },
  ],
  async run(context) {
    await note("read");
    const { held, gone } = vendor();
    await context.upsert(
      holdsType,
      held.map((name) => ({
        source_id: name,
        properties: { title: name, vendor_id: name },
      })),
    );
    await context.archive(holdsType, gone);
  },
  preflight(inventory, context) {
    context.holdDeletes({
      vendor: "the proof vendor",
      things: "entries",
      from: [
        {
          where: "in the library",
          size: vendor().size,
          deletes: [...inventory.trashes, ...inventory.purges].map(
            (change) => ({
              id: change.item.source_id ?? change.item.id,
              count: 1 + Number(change.item.properties["children"] ?? 0),
              trashed: change.kind === "trashed",
            }),
          ),
        },
      ],
    });
    return Promise.resolve();
  },
  async onChange(change) {
    if (change.kind === "trashed" || change.kind === "purged")
      await note(`delete ${change.item.source_id ?? change.item.id}`);
    return undefined;
  },
});

if (isProgram(import.meta.url)) await main(connector);
