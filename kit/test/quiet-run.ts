import { describe, expect, it } from "vitest";
import { mappedRuns } from "./mapped-runs.js";
import { missedRows } from "./missed-rows.js";
import { refusedRows } from "./refused-rows.js";
import type { ScriptedServer } from "./scripted-server.js";

export const rowsPerRequest = 200;

export interface Held {
  readonly marfa: ScriptedServer;
  run(): Promise<void>;
  stop(): Promise<void>;
  // Deletes the item with this `source_id` at the service, or whatever it goes
  // with there, and makes any check that is not due on every run due.
  remove(kind: string, id: string): void;
  // Makes due what the service asks the connector to wait for between runs.
  due?(): void;
}

export interface QuietRun {
  // `mapped` where the kinds are mapped, which counts no requests.
  hold(size: number, mapped?: boolean): Promise<Held>;
  sizes: readonly [number, number];
  settle?: number;
  // Tells apart two of these for one connector.
  setup?: string;
  // The kinds that `hold` brings no row of, each with the reason.
  without?: Readonly<Record<string, string>>;
  // The kinds that `remove` cannot delete, each with the reason.
  undeleted?: Readonly<Record<string, string>>;
  // The kinds whose items the service never changes, each with the reason.
  unchanging?: Readonly<Record<string, string>>;
  // For a kind whose rows are read again only as one field changes, that field.
  versions?: Readonly<Record<string, string>>;
  // The conditions that a run may raise, mapped or not.
  conditions?: readonly string[];
}

export const lastPart = (id: string): string =>
  id.slice(id.lastIndexOf(":") + 1);

// Moves the times that the connector's saved state holds under these names two
// days back, as though it last ran then.
export function backdate(marfa: ScriptedServer, ...names: string[]): void {
  const twoDays = 2 * 24 * 60 * 60 * 1000;
  const walk = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return;
    for (const [name, held] of Object.entries(value))
      if (names.includes(name) && typeof held === "string")
        (value as Record<string, unknown>)[name] = new Date(
          Date.parse(held) - twoDays,
        ).toISOString();
      else walk(held);
  };
  walk(marfa.connectorState?.["state"]);
}

export async function quietCost(
  connector: QuietRun,
  size: number,
): Promise<{ requests: number; rows: number; asked: string[] }> {
  const held = await connector.hold(size);
  try {
    for (let at = 0; at < (connector.settle ?? 2); at += 1) await held.run();
    const before = held.marfa.requests.length;
    await held.run();
    const asked = held.marfa.requests
      .slice(before)
      .map(
        (one) =>
          `${one.method} ${one.path.replace(/\/[0-9a-f-]{16,}/g, "/{id}")}`,
      );
    return {
      requests: asked.length,
      rows: held.marfa.rows.length,
      asked,
    };
  } finally {
    await held.stop();
  }
}

// Every connector runs this: a run that finds nothing new at the vendor sends
// Marfa no more than one request more for each 200 rows Marfa holds, and runs
// with each kind mapped onto another type fail only as
// `known-mapped-failures.ts` lists. A row that Marfa refuses for its values
// stops nothing else, but for the kinds `known-refused-rows.ts` lists, and never
// arrives once the service has deleted it. A row that missed a change takes it
// once `written` answers something new for its type.
export function quietRun(connector: QuietRun): void {
  describe("a run with nothing new at the vendor", () => {
    it("sends Marfa few requests, whatever it holds", async () => {
      const [small, large] = await Promise.all(
        connector.sizes.map((size) => quietCost(connector, size)),
      );
      if (small === undefined || large === undefined) throw new Error("none");
      expect(large.rows - small.rows).toBeGreaterThanOrEqual(rowsPerRequest);
      expect(
        large.requests - small.requests,
        `${String(small.requests)} requests at ${String(small.rows)} rows, ${String(large.requests)} at ${String(large.rows)}: ${tally(large.asked)}`,
      ).toBeLessThanOrEqual((large.rows - small.rows) / rowsPerRequest);
    }, 120_000);
  });
  mappedRuns(connector);
  refusedRows(connector);
  missedRows(connector);
}

function tally(asked: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const one of asked) counts.set(one, (counts.get(one) ?? 0) + 1);
  return [...counts]
    .sort(([, a], [, b]) => b - a)
    .map(([one, count]) => `${String(count)} ${one}`)
    .join(", ");
}
