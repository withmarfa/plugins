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
    const { state } = context.forScope("vendor");
    const saved = await state
      .checkpoint("n", { n: 1 })
      .catch(async (error: unknown) => {
        if (
          !(error instanceof Error) ||
          !error.message.includes("invalid state acknowledgment")
        )
          throw error;
        try {
          await context.forScope("next").state.checkpoint("next", 2);
        } catch (next) {
          if (
            !(next instanceof Error) ||
            !next.message.includes("state acknowledgment was lost")
          )
            throw next;
          throw new Error(`${error.message}; next checkpoint fenced`, {
            cause: next,
          });
        }
        throw new Error("the next checkpoint escaped the fence");
      });
    if (!saved.committed) {
      throw new Error(`the checkpoint was not committed: ${saved.reason}`);
    }
  },
});
