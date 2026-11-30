import {
  defineConnector,
  type SettingsDeclaration,
} from "@withmarfa/connector";

const type = "proof.sandbox.note";

const settings = [
  {
    name: "label",
    label: "Label",
    kind: "text",
    default: "proof",
  },
] as const satisfies SettingsDeclaration;

/** The one-key problems map `Store.save` still accepts: exactly 512 KiB. */
export function fixtureKey(): string {
  return `${"é".repeat(256 * 1024 - 4)}x`;
}

export const connector = defineConnector({
  name: "proof-sandbox",
  description: "The proof's fallback connector.",
  source: "proof-sandbox",
  types: [
    {
      name: "note",
      direction: "in",
      type: {
        id: type,
        label: "Note",
        description: "A note the sandbox proof never writes.",
        fields: { title: { type: "string", required: true } },
      },
      fields: ["title"],
    },
  ],
  settings,
  async run(context) {
    const mode = process.env["PROOF_SANDBOX"];
    if (mode !== "fixture") return;
    context.log.condition(fixtureKey(), "");
    const saved = await context
      .forScope("vendor")
      .state.checkpoint("n", { n: 1 });
    if (!saved.committed) {
      throw new Error(`the checkpoint was not committed: ${saved.reason}`);
    }
  },
});
