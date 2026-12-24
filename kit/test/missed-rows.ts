import { describe, expect, it } from "vitest";
import { mark } from "../src/agreement.js";
import { readCoreTypes } from "./core-types.js";
import {
  definitionBeside,
  failureOf,
  giveCoreTypes,
  type NamedKind,
} from "./mapped-runs.js";
import type { QuietRun } from "./quiet-run.js";
import type { Row, ScriptedServer } from "./scripted-server.js";

const settling = 3;
const reading = 3;
const stale = "Missed";

interface Agreed {
  readonly vendor: Record<string, string>;
  readonly marfa: Record<string, string>;
}

// Puts an older value in the row, agreed on both sides, as though the service
// had changed the item while the row was out of reach. Answers whether the row
// has taken the change since.
function miss(
  marfa: ScriptedServer,
  row: Row,
  fields: readonly string[],
  version: string | undefined,
): () => boolean {
  const agreed = marfa.agreements.get(row.id)?.record as Agreed | undefined;
  const field = fields.find((one) => {
    const value = row.properties[one];
    return typeof value === "string" && agreed?.vendor[one] === mark(value);
  });
  if (agreed === undefined || field === undefined) return () => false;
  const value = row.properties[field];
  for (const one of version === undefined ? [field] : [field, version]) {
    row.properties[one] = stale;
    agreed.vendor[one] = mark(stale);
    agreed.marfa[one] = mark(stale);
  }
  return () => marfa.byId(row.id).properties[field] === value;
}

export function missedRows(setup: QuietRun): void {
  describe("rows that missed what the service sent", async () => {
    const definition = await definitionBeside(
      String(expect.getState().testPath),
    );
    const kinds = definition.types.filter(
      (kind): kind is NamedKind =>
        kind.name !== undefined &&
        setup.without?.[kind.name] === undefined &&
        setup.unchanging?.[kind.name] === undefined,
    );

    it("take it once `written` answers something new", async () => {
      const held = await setup.hold(setup.sizes[0], true);
      const { marfa } = held;
      try {
        giveCoreTypes(marfa, await readCoreTypes());
        marfa.mapping = {
          version: 1,
          kinds: Object.fromEntries(
            kinds.map(({ name }) => [name, { enabled: true }]),
          ),
          rewrites: [],
        };
        marfa.saveMapping();
        for (let at = 0; at < settling; at += 1)
          expect(await failureOf(held)).toBeUndefined();

        const missed = new Map<string, (() => boolean)[]>();
        for (const { name, type, fields } of kinds) {
          const own = fields.filter(
            (field) =>
              field !== type.link_field &&
              type.fields[field]?.type !== "status",
          );
          missed.set(
            name,
            marfa.rows
              .filter((row) => row.type === type.id && row.state === "active")
              .map((row) =>
                miss(marfa, row, ["title", ...own], setup.versions?.[name]),
              ),
          );
        }
        const state = marfa.connectorState;
        if (state === undefined) throw new Error("no state");
        state["rejoined"] = Object.fromEntries(
          kinds.map(({ type }) => [type.id, 1]),
        );
        held.due?.();
        for (let at = 0; at < reading; at += 1)
          expect(await failureOf(held)).toBeUndefined();
        expect(
          [...missed].flatMap(([name, rows]) =>
            rows.length > 0 && rows.every((taken) => taken()) ? [] : [name],
          ),
        ).toEqual([]);
      } finally {
        await held.stop();
      }
    }, 120_000);
  });
}
