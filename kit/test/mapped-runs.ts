import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import type { Connector, Kind } from "../src/define.js";
import { wireOf } from "../src/shipped.js";
import { readCoreTypes, type ServedType } from "./core-types.js";
import { knownFailures } from "./known-mapped-failures.js";
import type { Held, QuietRun } from "./quiet-run.js";
import type { ScriptedServer } from "./scripted-server.js";

const runs = 3;

const plainType = {
  id: "user.plain",
  label: "Plain",
  fields: { title: { type: "string" }, body: { type: "string" } },
};

type NamedKind = Kind & { readonly name: string };

interface Mapped {
  readonly kind: string;
  // The kind's own type.
  readonly type: string;
  readonly target: string;
}

interface Outcome {
  readonly faults: readonly string[];
  readonly rows: ReadonlyMap<string, number>;
}

async function definitionBeside(testPath: string): Promise<Connector> {
  let folder = dirname(testPath);
  while (!existsSync(join(folder, "package.json"))) folder = dirname(folder);
  const built = (await import(
    pathToFileURL(join(folder, "dist/definition.js")).href
  )) as { connector: (settings: unknown) => Connector; widest?: unknown };
  return built.connector(built.widest ?? {});
}

function giveCoreTypes(
  marfa: ScriptedServer,
  coreTypes: readonly ServedType[],
): void {
  const own = [...marfa.owned.values()].map((held) => held.own);
  for (const type of coreTypes) marfa.types.set(type.id, type);
  // Stored again, since a type takes its parent's fields as it is stored.
  for (const type of own)
    if (!String(type["id"]).startsWith("core.")) marfa.store(type);
}

async function failureOf(held: Held): Promise<string | undefined> {
  const before = held.marfa.runs.length;
  try {
    await held.run();
    return undefined;
  } catch (error) {
    const reported = held.marfa.runs.slice(before).at(-1)?.error;
    return reported ?? (error instanceof Error ? error.message : String(error));
  }
}

function dropsRightly(
  marfa: ScriptedServer,
  key: string,
  mapped: Mapped,
): boolean {
  const [door, kind, connection] = key.split(":");
  if (door !== "mapping-connection" || connection === undefined) return false;
  const { edge, inbound } = wireOf(connection);
  const type = marfa.edgeTypes.get(edge);
  const ends = [type?.["from_type_constraints"], type?.["to_type_constraints"]];
  if (inbound) ends.reverse();
  const [near, far] = ends;
  return (
    (!marfa.admits(far, mapped.target) && marfa.admits(far, mapped.type)) ||
    (kind === mapped.kind && !marfa.admits(near, mapped.target))
  );
}

export function mappedRuns(setup: QuietRun): void {
  describe("a run with a kind mapped onto another type", async () => {
    const definition = await definitionBeside(
      String(expect.getState().testPath),
    );
    const kinds = definition.types.filter(
      (kind): kind is NamedKind => kind.name !== undefined,
    );
    const shipsOff = kinds.filter((kind) => kind.enabled === false);
    const linked = kinds.filter(({ type }) => type.link_field !== undefined);
    const without = setup.without ?? {};

    let coreTypes: readonly ServedType[];
    beforeAll(async () => {
      coreTypes = await readCoreTypes();
    }, 60_000);

    // Every field the kind's own type declares, but the link.
    const withoutLink = (
      marfa: ScriptedServer,
      { type, fields }: NamedKind,
    ): Record<string, { from: string }> => {
      const declared: object = { ...type.fields };
      for (let id: unknown = type.parent; typeof id === "string";) {
        const held = marfa.types.get(id);
        Object.assign(declared, held?.["fields"]);
        id = held?.["parent"];
      }
      return Object.fromEntries(
        fields
          .filter(
            (field) =>
              field !== type.link_field && Object.hasOwn(declared, field),
          )
          .map((field) => [field, { from: field }]),
      );
    };

    async function outcome(
      mapped?: Mapped,
      unnamedLinks = false,
    ): Promise<Outcome> {
      const held = await setup.hold(setup.sizes[0], true);
      const { marfa } = held;
      try {
        giveCoreTypes(marfa, coreTypes);
        marfa.types.set(plainType.id, plainType);
        marfa.mapping = {
          version: 1,
          kinds: {
            ...Object.fromEntries(
              shipsOff.map(({ name }) => [name, { enabled: true }]),
            ),
            ...(unnamedLinks &&
              Object.fromEntries(
                linked.map((kind) => [
                  kind.name,
                  {
                    enabled: true,
                    target_type: kind.type.id,
                    tier: "feed",
                    fields: withoutLink(marfa, kind),
                  },
                ]),
              )),
            ...(mapped !== undefined && {
              [mapped.kind]: {
                enabled: true,
                target_type: mapped.target,
                tier: "feed",
              },
            }),
          },
          rewrites: [],
        };
        marfa.saveMapping();
        const faults = new Set<string>();
        for (let run = 0; run < runs; run += 1) {
          const failure = await failureOf(held);
          if (failure !== undefined) faults.add(`failed: ${failure}`);
          const problems = marfa.problems.get(marfa.keySource) ?? {};
          for (const [key, message] of Object.entries(problems))
            if (
              setup.conditions?.includes(key) !== true &&
              (mapped === undefined || !dropsRightly(marfa, key, mapped))
            )
              faults.add(`${key}: ${message}`);
        }
        const rows = new Map<string, number>();
        for (const { type, state } of marfa.rows)
          if (state === "active") rows.set(type, (rows.get(type) ?? 0) + 1);
        return { faults: [...faults], rows };
      } finally {
        await held.stop();
      }
    }

    let unmapped: Promise<Outcome> | undefined;
    const unmappedOutcome = () => (unmapped ??= outcome());

    it("brings every kind where none is mapped", async () => {
      const { faults, rows } = await unmappedOutcome();
      expect(faults).toEqual([]);
      expect(
        kinds
          .filter(({ type }) => !rows.has(type.id))
          .map(({ name }) => name)
          .sort(),
        "the kinds that bring nothing are those `without` names",
      ).toEqual(Object.keys(without).sort());
    }, 120_000);

    if (linked.length > 0)
      it("brings the same rows where each kind's fields are listed without its link", async () => {
        const { faults, rows } = await outcome(undefined, true);
        expect(faults).toEqual([]);
        expect(rows).toEqual((await unmappedOutcome()).rows);
      }, 120_000);

    async function faultsOf(
      kind: NamedKind,
      target: string,
    ): Promise<readonly string[]> {
      const name = kind.name;
      const { faults, rows } = await outcome({
        kind: name,
        type: kind.type.id,
        target,
      });
      const unmappedRows = (await unmappedOutcome()).rows;
      const arrived = rows.get(target) ?? 0;
      const lacksFile =
        kind.fields.includes("blob_ref") && target === plainType.id;
      const stopped = (fault: string): boolean =>
        lacksFile && fault.startsWith(`mapping-target:${name}: `);
      const expected = lacksFile ? 0 : (unmappedRows.get(kind.type.id) ?? 0);
      const others = [...new Set([...unmappedRows.keys(), ...rows.keys()])]
        .filter((type) => type !== kind.type.id && type !== target)
        .flatMap((type) => {
          const now = rows.get(type) ?? 0;
          const before = unmappedRows.get(type) ?? 0;
          return now === before
            ? []
            : [`${type}: ${String(now)} of ${String(before)} rows`];
        });
      return [
        ...faults.filter((fault) => !stopped(fault)),
        ...(lacksFile && !faults.some(stopped)
          ? ["the kind is not stopped"]
          : []),
        ...(arrived === expected
          ? []
          : [`${String(arrived)} of ${String(expected)} rows arrived`]),
        ...others,
      ];
    }

    for (const kind of kinds) {
      for (const [onto, target] of [
        ["parent", kind.type.parent],
        ["plain", plainType.id],
      ] as const) {
        if (target == null) continue;
        const known = knownFailures.find(
          (one) =>
            one.connector === definition.name &&
            one.setup === setup.setup &&
            one.kind === kind.name &&
            one.target === onto,
        );
        it(`${known === undefined ? "succeeds" : "fails as known"} with ${kind.name} on ${target}`, async () => {
          const faults = await faultsOf(kind, target);
          const seen = known?.seen ?? [];
          expect(
            faults.filter((fault) => !seen.some((one) => fault.includes(one))),
          ).toEqual([]);
          expect(
            seen.filter((one) => !faults.some((fault) => fault.includes(one))),
            "no longer happens, so take it out of known-mapped-failures.ts",
          ).toEqual([]);
        }, 120_000);
      }
    }
  });
}
