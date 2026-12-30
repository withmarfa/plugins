import { describe, expect, it } from "vitest";
import { withoutAddresses } from "../src/log.js";
import { knownRefused } from "./known-refused-rows.js";
import {
  definitionBeside,
  failureOf,
  giveCoreTypes,
  type NamedKind,
} from "./mapped-runs.js";
import { readCoreTypes } from "./core-types.js";
import type { QuietRun } from "./quiet-run.js";
import type { ScriptedServer } from "./scripted-server.js";

const refusing = 3;
const taking = 2;

// Refuses a row of the type, the last of the first page the connector makes:
// other rows hang from the first.
function refuseOne(marfa: ScriptedServer, type: string): () => string {
  let refused: string | undefined;
  marfa.beforeAnswer = ({ method, path, body }) => {
    if (refused !== undefined || method !== "POST" || path !== "/items/bulk")
      return;
    const { items } = body as { items: { type: string; source_id: string }[] };
    refused = items.findLast((item) => item.type === type)?.source_id;
    if (refused !== undefined)
      marfa.entryRefusals.set(refused, {
        status: 400,
        code: "invalid_properties",
        message: "title is too long",
      });
  };
  return () => refused ?? "no row of the type was made";
}

function activeRows(marfa: ScriptedServer): string[] {
  return marfa.rows
    .filter(({ state }) => state === "active")
    .map(({ type }) => type)
    .sort();
}

export function refusedRows(setup: QuietRun): void {
  describe("a run with one row that Marfa refuses for its values", async () => {
    const definition = await definitionBeside(
      String(expect.getState().testPath),
    );
    const kinds = definition.types.filter(
      (kind): kind is NamedKind =>
        kind.name !== undefined && setup.without?.[kind.name] === undefined,
    );

    async function hold(size = setup.sizes[0]) {
      const held = await setup.hold(size, true);
      giveCoreTypes(held.marfa, await readCoreTypes());
      held.marfa.mapping = {
        version: 1,
        kinds: Object.fromEntries(
          definition.types.flatMap(({ name, enabled }) =>
            name !== undefined && enabled === false
              ? [[name, { enabled: true }]]
              : [],
          ),
        ),
        rewrites: [],
      };
      held.marfa.saveMapping();
      return held;
    }

    const problemsOf = (marfa: ScriptedServer): string[] =>
      Object.keys(marfa.problems.get(marfa.keySource) ?? {}).filter(
        (key) => setup.conditions?.includes(key) !== true,
      );
    const progressOf = (marfa: ScriptedServer): string[] =>
      Object.keys(
        (marfa.connectorState?.["state"] as object | undefined) ?? {},
      ).sort();

    let unrefused: Promise<{ rows: string[]; progress: string[] }> | undefined;
    const whole = () =>
      (unrefused ??= (async () => {
        const held = await hold();
        try {
          for (let at = 0; at < refusing; at += 1)
            expect(await failureOf(held)).toBeUndefined();
          return {
            rows: activeRows(held.marfa),
            progress: progressOf(held.marfa),
          };
        } finally {
          await held.stop();
        }
      })());

    for (const kind of kinds) {
      const known = knownRefused.find(
        (one) =>
          one.connector === definition.name &&
          one.setup === setup.setup &&
          one.kind === kind.name,
      );
      const apart = (types: readonly string[]): string[] =>
        types.filter((type) => known?.holds.includes(type) !== true);
      const said = (marfa: ScriptedServer): string[] =>
        problemsOf(marfa).filter(
          (key) => !known?.conditions?.some((start) => key.startsWith(start)),
        );
      it(`sets a ${kind.name} aside, and brings it once Marfa takes it`, async () => {
        const { rows, progress } = await whole();
        const held = await hold();
        const { marfa } = held;
        try {
          const refused = refuseOne(marfa, kind.type.id);
          for (let at = 0; at < refusing; at += 1)
            expect(await failureOf(held)).toBeUndefined();
          const others = apart(rows);
          others.splice(others.indexOf(kind.type.id), 1);
          expect(apart(activeRows(marfa))).toEqual(others);
          expect(said(marfa)).toEqual([
            withoutAddresses(`refused:${refused()}`),
          ]);
          expect(progressOf(marfa)).toEqual(progress);

          marfa.entryRefusals.clear();
          for (let at = 0; at < taking; at += 1)
            expect(await failureOf(held)).toBeUndefined();
          expect(apart(activeRows(marfa))).toEqual(apart(rows));
          expect(said(marfa)).toEqual([]);
          expect(marfa.connectorState).not.toHaveProperty("waitingRows");
        } finally {
          await held.stop();
        }
      }, 120_000);

      if (setup.undeleted?.[kind.name] !== undefined) continue;
      it.each([
        ["one of several", setup.sizes[0]],
        ["the only one", 1],
      ])(
        `lets go of a ${kind.name} deleted at the service, %s, which never arrives`,
        async (_, size) => {
          const held = await hold(size);
          const { marfa } = held;
          try {
            const refused = refuseOne(marfa, kind.type.id);
            for (let at = 0; at < refusing; at += 1)
              expect(await failureOf(held)).toBeUndefined();
            expect(said(marfa)).toEqual([
              withoutAddresses(`refused:${refused()}`),
            ]);

            held.remove(kind.name, refused());
            marfa.entryRefusals.clear();
            const arrived: string[] = [];
            marfa.beforeAnswer = ({ path, body }) => {
              if (path === "/items/bulk")
                for (const { source_id: id } of (
                  body as { items: { source_id: string }[] }
                ).items)
                  if (id === refused()) arrived.push(id);
            };
            for (let at = 0; at < taking; at += 1)
              expect(await failureOf(held)).toBeUndefined();
            expect(arrived).toEqual([]);
            expect(problemsOf(marfa)).not.toContain(
              withoutAddresses(`refused:${refused()}`),
            );
            expect(marfa.connectorState).not.toHaveProperty("waitingRows");
          } finally {
            await held.stop();
          }
        },
        120_000,
      );
    }
  });
}
