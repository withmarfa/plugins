import { defineConnector, main, type Entry } from "@withmarfa/connector";
import { isProgram } from "./program.js";
export interface RetryConfig {
  page: number;
  entries: Entry[];
  rootState?: boolean;
}
const source = process.env["PROOF_SOURCE"] ?? "proof-retry";
const url = process.env["PROOF_CONTROL_URL"];
const program = isProgram(import.meta.url);
if (program && url === undefined) throw new Error("no owned retry source");
const config: RetryConfig =
  program && url !== undefined
    ? ((await (await fetch(url)).json()) as RetryConfig)
    : {
        page: 1,
        entries: [],
      };
const type = `proof.${source}.item`,
  related = `proof.${source}.related`;
export const connector = defineConnector({
  name: source,
  source,
  description: "Durable inbound retry proof",
  types: [
    {
      type: {
        id: type,
        label: "Retry item",
        link_field: "vendor_id",
        fields: {
          title: { type: "string", required: true },
          size: { type: "number" },
          vendor_id: { type: "string" },
          note: { type: "string" },
        },
      },
      fields: ["title", "size", "vendor_id", "note"],
    },
  ],
  connections: [
    {
      id: related,
      cardinality: "many-to-many",
      from_type_constraints: [type],
      to_type_constraints: [type],
    },
  ],
  async run(context) {
    const { entries, page } = config;
    if (config.rootState === true) {
      context.state.set("page", page);
      await context.upsert(type, entries);
      return;
    }
    const scope = context.forScope("page");
    await scope.upsert(type, entries);
    const result = await scope.state.checkpoint("page", page);
    if (!result.committed)
      throw new Error(`Checkpoint blocked: ${result.reason}`);
  },
});

if (program) await main(connector);
