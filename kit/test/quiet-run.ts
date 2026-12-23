import { describe, expect, it } from "vitest";
import { mappedRuns } from "./mapped-runs.js";
import { refusedRows } from "./refused-rows.js";
import type { ScriptedServer } from "./scripted-server.js";

export const rowsPerRequest = 200;

export interface Held {
  readonly marfa: ScriptedServer;
  run(): Promise<void>;
  stop(): Promise<void>;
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
  // The conditions that a run may raise, mapped or not.
  conditions?: readonly string[];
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
// stops nothing else, but for the kinds `known-refused-rows.ts` lists.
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
}

function tally(asked: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const one of asked) counts.set(one, (counts.get(one) ?? 0) + 1);
  return [...counts]
    .sort(([, a], [, b]) => b - a)
    .map(([one, count]) => `${String(count)} ${one}`)
    .join(", ");
}
