import {
  Declined,
  defineConnector,
  main,
  Refused,
  Unreachable,
  type Entry,
  type JsonValue,
} from "@withmarfa/connector";
import { isProgram } from "./program.js";

const controlUrl = process.env["PROOF_CONTROL_URL"] ?? "";

const source = process.env["PROOF_SOURCE"] ?? "proof-watch";
const type = `proof.${source}.item`;
const related = `proof.${source}.related`;
const journal = process.env["PROOF_OUTBOUND"] === "true";
async function observe(url: string, signal: AbortSignal, event: object) {
  const response = await fetch(`${url}/observe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(event),
    signal,
  });
  if (!response.ok) throw new Error("watch proof observation refused");
}
export const connector = defineConnector({
  name: source,
  description: "Watch prerequisite acknowledgment proof",
  source,
  types: [
    {
      type: {
        id: type,
        label: "Watch item",
        link_field: "vendor_id",
        fields: {
          title: { type: "string", required: true },
          note: { type: "string" },
          vendor_id: { type: "string" },
        },
      },
      fields: ["title", "note", "vendor_id"],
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
  ...(journal && {
    preflight(inventory: { purges: readonly unknown[] }) {
      if (!Array.isArray(inventory.purges))
        throw new Error("missing purge inventory");
      return Promise.resolve();
    },
  }),
  async run(context) {
    const url = controlUrl;
    const response = await fetch(`${url}/entries`, {
      signal: context.signal,
    });
    const config = (await response.json()) as {
      entries: Entry[];
      archived: string[];
      checkpoint: boolean;
    };
    const scope = context.forScope("list");
    await observe(url, context.signal, { stage: "before-rescan" });
    await scope.upsert(type, config.entries);
    if (config.archived.length > 0) await scope.archive(type, config.archived);
    await observe(url, context.signal, { stage: "after-rescan" });
    if (config.checkpoint) {
      const page = scope.state.get("page") as number | undefined;
      const result = await scope.state.checkpoint("page", (page ?? 0) + 1);
      await observe(url, context.signal, { stage: "checkpoint", result });
      if (!result.committed)
        throw new Error(`checkpoint refused: ${result.reason}`);
    }
  },
  async onChange(change, context) {
    const pending = journal
      ? (context.outbound.get(change.item.id) ??
        (await context.outbound.save(change, {
          request: JSON.parse(
            JSON.stringify({ ...change, changed: [...change.changed] }),
          ) as JsonValue,
          baseline: { source_id: change.item.source_id ?? null },
        })))
      : undefined;
    const response = await fetch(`${controlUrl}/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        pending?.request ?? { ...change, changed: [...change.changed] },
      ),
      signal: context.signal,
    });
    if (response.status === 400)
      throw new Refused("owned vendor refuses this change");
    if (response.status === 409)
      throw new Declined("owned vendor declines this change");
    if (response.status === 503)
      throw new Unreachable("owned vendor temporarily unreachable", {
        scope: "owned vendor",
      });
    if (!response.ok) throw new Error("watch proof vendor failed");
    const answer = (await response.json()) as Entry;
    if (pending !== undefined)
      await context.outbound.acknowledge(change.item.id, pending.token, answer);
    return answer;
  },
});

if (isProgram(import.meta.url)) await main(connector);
