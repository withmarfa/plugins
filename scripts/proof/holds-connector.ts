import { appendFile } from "node:fs/promises";
import { defineConnector, main, Unreachable } from "@withmarfa/connector";
import { isProgram } from "./program.js";

export const holdsType = "proof.holds.entry";

export interface HeldVendor {
  held: string[];
  gone: string[];
  size: number;
  withdrawn?: string[];
  marked?: Record<string, string>;
  takes?: Record<string, string[]>;
  down?: string[];
  // When the vendor changed an entry, by its name.
  changed?: Record<string, string>;
}

const vendor = (): HeldVendor =>
  JSON.parse(process.env["PROOF_HOLDS_VENDOR"] ?? "{}") as HeldVendor;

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
    const { held, gone, withdrawn = [], marked = {}, changed = {} } = vendor();
    await context.upsert(
      holdsType,
      held.map((name) => ({
        source_id: name,
        properties: { title: name, vendor_id: name },
        readOnlyReason: marked[name],
        changed_at: changed[name],
      })),
    );
    await context.archive(holdsType, gone);
    await context.purge(holdsType, withdrawn);
  },
  preflight(inventory, context) {
    const { takes = {} } = vendor();
    const named = [...inventory.trashes, ...inventory.purges].filter(
      ({ item }) => (item.source_id ?? "") in takes,
    );
    context.confirmDeletes({
      vendor: "the proof vendor",
      deletes: named.map(({ item }) => {
        const id = item.source_id ?? "";
        const taken = takes[id] ?? [];
        return {
          item: item.id,
          what: `the entry ${id} and the ${String(taken.length)} in it`,
          id,
          takes: taken,
          type: holdsType,
        };
      }),
    });
    context.holdDeletes({
      vendor: "the proof vendor",
      things: "entries",
      from: [
        {
          where: "in the library",
          size: vendor().size,
          deletes: [...inventory.trashes, ...inventory.purges]
            .filter((change) => !named.includes(change))
            .map((change) => ({
              id: change.item.source_id ?? change.item.id,
              count: 1 + Number(change.item.properties["children"] ?? 0),
              trashed: change.kind === "trashed",
            })),
        },
      ],
    });
    return Promise.resolve();
  },
  async onChange(change) {
    const id = change.item.source_id ?? change.item.id;
    if (vendor().down?.includes(id) === true)
      throw new Unreachable(`${id} got no answer`);
    const gone = change.kind === "trashed" || change.kind === "purged";
    await note(`${gone ? "delete" : "change"} ${id}`);
    return undefined;
  },
});

if (isProgram(import.meta.url)) await main(connector);
