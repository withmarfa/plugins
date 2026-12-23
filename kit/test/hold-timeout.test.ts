import { expect, it } from "vitest";
import type { Passage } from "../src/gate.js";
import { Hold } from "../src/hold.js";
import { Logger } from "../src/log.js";
import type { Marfa } from "../src/marfa.js";
import { ManualClock } from "./harness.js";

it.each([1000, 1001, 5000, 1, 12, 180000])(
  "uses a valid integer renewal timeout within the share of a %i ms hold",
  async (ttl) => {
    const clock = new ManualClock();
    const lines: string[] = [];
    const limits: (number | undefined)[] = [];
    const marfa = {
      hold: (_id: string, _process: string, passage: Passage) => {
        limits.push(passage.limitMs);
        return Promise.resolve({
          elsewhere: false,
          renewed: true,
          until: new Date(clock.now().getTime() + ttl).toISOString(),
          ttlMs: ttl,
        });
      },
    } as unknown as Marfa;
    const hold = new Hold(
      marfa,
      "connector",
      "process",
      new Logger((line) => lines.push(line), clock),
      clock,
    );
    try {
      expect(await hold.take()).toEqual({ held: true });
      expect(await hold.renew()).toBeUndefined();
      expect({ calls: limits.length, diagnostics: lines }).toEqual({
        calls: 2,
        diagnostics: [],
      });
      expect(limits.at(-1)).toBe(Math.floor(ttl / 12));
    } finally {
      hold.abandon();
    }
  },
);
