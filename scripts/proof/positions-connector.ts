import { appendFileSync } from "node:fs";
import { defineConnector, main, type Entry } from "@withmarfa/connector";
import { isProgram } from "./program.js";

const source = "proof-positions";
const type = "proof.positions.message";
const journal = process.env["PROOF_JOURNAL"] ?? "";

function entries(): Entry[] {
  const held = JSON.parse(process.env["PROOF_MESSAGES"] ?? "[]") as [
    string,
    number?,
  ][];
  return [
    { source_id: "thread", properties: { title: "Thread", vendor_id: "v-t" } },
    ...held.map(([id, position]): Entry => ({
      source_id: id,
      properties: { title: `Message ${id}`, vendor_id: `v-${id}` },
      connections: {
        "in-thread": [
          { type, id: "v-t", ...(position !== undefined && { position }) },
        ],
      },
    })),
  ];
}

export const connector = defineConnector({
  name: source,
  description: "The proof's thread, whose messages name where they come.",
  source,
  types: [
    {
      type: {
        id: type,
        label: "Message",
        description: "A thread or a message in one.",
        link_field: "vendor_id",
        fields: {
          title: { type: "string", required: true },
          vendor_id: { type: "string" },
        },
      },
      fields: ["title", "vendor_id"],
    },
  ],
  connections: [
    {
      id: "in-thread",
      cardinality: "many-to-one",
      cascade_on_delete: "orphan",
      from_type_constraints: [type],
      to_type_constraints: [type],
    },
  ],
  async run(context) {
    await context.upsert(type, entries());
  },
  onChange(change) {
    const carried = change.connections?.["in-thread"];
    appendFileSync(
      journal,
      `${JSON.stringify({
        message: change.item.source_id,
        added: (carried?.added ?? []).map((row) => [
          row.source_id,
          row.position,
        ]),
        removed: (carried?.removed ?? []).map((row) => row.source_id),
        moved: (carried?.moved ?? []).map(({ item, position }) => [
          item.source_id,
          position,
        ]),
      })}\n`,
    );
    return Promise.resolve(undefined);
  },
});

if (isProgram(import.meta.url)) await main(connector);
