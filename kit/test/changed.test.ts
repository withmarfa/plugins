import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { start } from "./installed.js";
import type { ChangedContext } from "../src/define.js";
import { Refused } from "../src/rows.js";
import { createClient } from "@withmarfa/client";
import { accessTokenRefused } from "../src/access-token.js";
import { Early } from "../src/early.js";
import { Logger } from "../src/log.js";
import { Marfa } from "../src/marfa.js";
import {
  Harness,
  linkedType,
  ManualClock,
  secretToken,
  testConnector,
  testSettings,
  twoWayConnector,
  vendor,
  type Vendor,
} from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

const one = {
  source_id: "a:1",
  properties: { title: "One", vendor_id: "v1" },
};
const look = 10_000;

async function until(holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error("the condition never held");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

type Context = ChangedContext<typeof testSettings>;

interface Checked {
  answer: boolean | Error | ((context: Context) => Promise<boolean>);
  asked: number;
  contexts: Context[];
  // For each run, whether it read whole, and how often `changed` had been asked.
  runs: { whole: boolean; asked: number }[];
}

function checked(answer: Checked["answer"] = false): Checked {
  return { answer, asked: 0, contexts: [], runs: [] };
}

function watching(
  held: Vendor,
  check: Checked,
  built: typeof testConnector | typeof twoWayConnector = twoWayConnector,
) {
  const base = built(held);
  return {
    ...base,
    run: async (context: Parameters<typeof base.run>[0]) => {
      check.runs.push({
        whole: context.hints === undefined,
        asked: check.asked,
      });
      await base.run(context);
    },
    changed: async (context: Context) => {
      check.asked += 1;
      check.contexts.push(context);
      const { answer } = check;
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(context) : answer;
    },
  };
}

function running(
  held: Vendor,
  check: Checked,
  argv: readonly string[] = ["--every", "15m"],
): Promise<number> {
  return start(watching(held, check), harness.runtime(argv));
}

// One look: its sleep ends, and the connector is asleep for the next.
async function looked(): Promise<void> {
  await harness.clock.wake(look);
  await harness.clock.sleeping(look);
}

// How many times `changed` was asked between each run and the one before.
function askedBetween(check: Checked): number[] {
  return check.runs
    .slice(1)
    .map((run, at) => run.asked - (check.runs[at]?.asked ?? 0));
}

describe("changed, for a connector that looks between runs", () => {
  it("starts the scheduled run at a look when it answers true, as a scheduled run in every way", async () => {
    const held = vendor([one]);
    held.conditions = [["vendor-slow", "the vendor answers slowly"]];
    const check = checked();
    const exit = running(held, check, ["--every", "30s"]);
    await harness.clock.sleeping(look);
    expect(held.runs).toBe(1);
    expect(harness.problems()).toHaveProperty("vendor-slow");

    held.conditions = [];
    held.entries = [];
    held.archived = ["v1"];
    check.answer = true;
    await looked();
    expect(check.runs).toEqual([
      { whole: true, asked: 0 },
      { whole: true, asked: 1 },
    ]);
    expect(harness.server.row("a:1").state).toBe("archived");
    expect(harness.problems()).not.toHaveProperty("vendor-slow");
    expect(harness.lines.join("\n")).toContain(
      "the connector says its vendor changed, so the scheduled run starts now",
    );

    // The interval is counted from the early run: two looks later the first
    // run's interval has passed and no run starts, and the third look's sleep
    // ends at the early run's.
    check.answer = false;
    await looked();
    await looked();
    expect(held.runs).toBe(2);
    await harness.clock.wake(look);
    await until(() => held.runs === 3);
    expect(check.runs[2]).toEqual({ whole: true, asked: 3 });
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("starts no run while it answers false", async () => {
    const held = vendor([one]);
    const check = checked(false);
    const exit = running(held, check);
    await harness.clock.sleeping(look);
    for (let at = 0; at < 3; at += 1) await looked();
    expect(check.asked).toBe(3);
    expect(held.runs).toBe(1);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("is handed the settings, an access token door, a signal and a log that reaches the connector's own", async () => {
    const held = vendor([one]);
    const check = checked((context) => {
      context.log.info("asked the vendor");
      context.log.warn(`the vendor's token is ${context.env.test_token}`);
      return Promise.resolve(false);
    });
    const exit = running(held, check);
    await harness.clock.sleeping(look);
    await looked();
    const context = check.contexts[0];
    expect(Object.keys(context ?? {}).sort()).toEqual([
      "accessToken",
      "env",
      "log",
      "signal",
    ]);
    expect(context?.env.test_token).toBe(secretToken);
    expect(context?.signal.aborted).toBe(false);
    const lines = harness.lines.join("\n");
    expect(lines).toContain("asked the vendor");
    expect(lines).toContain("the vendor's token is");
    expect(lines).not.toContain(secretToken);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("is not asked after a failed scheduled run, until one succeeds", async () => {
    const held = vendor([one]);
    held.fail = new Error("the vendor is down");
    const check = checked(true);
    const exit = running(held, check);
    await harness.clock.sleeping(look);
    expect(harness.lastRun().outcome).toBe("failed");
    for (let at = 0; at < 3; at += 1) await looked();
    expect(check.asked).toBe(0);
    expect(held.runs).toBe(1);

    held.fail = undefined;
    harness.wake();
    await until(() => held.runs === 2);
    await harness.clock.sleeping(look);
    expect(harness.lastRun().outcome).toBe("succeeded");
    await harness.clock.wake(look);
    await until(() => held.runs === 3);
    expect(check.runs[2]).toEqual({ whole: true, asked: 1 });
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("doubles the wait after each early run that moved nothing, and ends at one run an interval", async () => {
    const held = vendor([one]);
    const check = checked(true);
    const exit = running(held, check, ["--every", "40s"]);
    await harness.clock.sleeping(look);
    // Enough looks for the wait to reach the interval and three runs to
    // follow on it.
    for (let at = 0; at < 20; at += 1) await looked();
    // One look, then two, then the interval's own three looks, where the
    // fourth sleep ends at the interval and starts its run unasked.
    expect(askedBetween(check).slice(0, 6)).toEqual([1, 2, 3, 3, 3, 3]);
    expect(check.runs.every((run) => run.whole)).toBe(true);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("keeps the wait through a false, starts a true that comes after it at once, and ends it after a run that wrote to Marfa", async () => {
    const held = vendor([one]);
    const check = checked(true);
    const exit = running(held, check);
    await harness.clock.sleeping(look);
    // The first early run and the second, two looks after it.
    for (let at = 0; at < 3; at += 1) await looked();
    expect(askedBetween(check)).toEqual([1, 2]);

    // The wait is four looks: a true two looks after the false starts none.
    check.answer = false;
    await looked();
    check.answer = true;
    for (let at = 0; at < 3; at += 1) await looked();
    expect(askedBetween(check)).toEqual([1, 2, 4]);

    // Quiet for longer than the wait of eight, then a change the run writes.
    check.answer = false;
    for (let at = 0; at < 9; at += 1) await looked();
    held.entries = [{ ...one, properties: { ...one.properties, note: "n" } }];
    check.answer = true;
    await looked();
    expect(askedBetween(check)).toEqual([1, 2, 4, 10]);
    expect(harness.server.row("a:1").properties["note"]).toBe("n");
    await looked();
    expect(askedBetween(check)).toEqual([1, 2, 4, 10, 1]);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("goes on doubling while the answer flips between true and false", async () => {
    const held = vendor([one]);
    // True, false, false, over and over, as a revision that moves with data the
    // run does not write.
    const check = checked(() => Promise.resolve(check.asked % 3 === 1));
    const exit = running(held, check);
    await harness.clock.sleeping(look);
    for (let at = 0; at < 19; at += 1) await looked();
    expect(askedBetween(check)).toEqual([1, 3, 6, 9]);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("starts a run at once for a true after a quiet spell, though runs on the interval came between", async () => {
    const held = vendor([one]);
    const check = checked(true);
    const exit = running(held, check, ["--every", "30s"]);
    await harness.clock.sleeping(look);
    // Two early runs, which bring the wait to the interval.
    for (let at = 0; at < 3; at += 1) await looked();
    // Two runs on the interval, each after two looks that hear nothing.
    check.answer = false;
    for (let at = 0; at < 6; at += 1) await looked();
    expect(askedBetween(check)).toEqual([1, 2, 2, 2]);
    check.answer = true;
    await looked();
    expect(askedBetween(check)).toEqual([1, 2, 2, 2, 1]);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("starts a run at the first true after a run on its interval that moved nothing", async () => {
    const held = vendor([one]);
    const check = checked(false);
    const exit = running(held, check, ["--every", "30s"]);
    await harness.clock.sleeping(look);
    await looked();
    await looked();
    await harness.clock.wake(look);
    await until(() => held.runs === 2);
    await harness.clock.sleeping(look);
    expect(harness.lastRun().summary).toContain("unchanged 1");
    check.answer = true;
    await looked();
    expect(askedBetween(check)).toEqual([2, 1]);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("counts a run that wrote only a connection as one that wrote", async () => {
    const held = vendor([
      one,
      { source_id: "a:2", properties: { title: "Two", vendor_id: "v2" } },
    ]);
    held.connections = [
      {
        id: "test.blocks",
        cardinality: "many-to-many",
        from_type_constraints: ["test.entry"],
        to_type_constraints: ["test.entry"],
      },
    ];
    harness.server.grants = {
      type_permissions: { "test.entry": "write" },
      edge_permissions: { "test.blocks": "write" },
    };
    const check = checked(true);
    const exit = running(held, check);
    await harness.clock.sleeping(look);
    // The first early run moves nothing, so the second is two looks later.
    await looked();
    held.entries = [
      {
        ...one,
        connections: { "test.blocks": [{ type: "test.entry", id: "v2" }] },
      },
      { source_id: "a:2", properties: { title: "Two", vendor_id: "v2" } },
    ];
    await looked();
    await looked();
    expect(askedBetween(check)).toEqual([1, 2]);
    expect(harness.server.edges).toHaveLength(1);
    expect(harness.lastRun().summary).toContain("updated 0");
    await looked();
    expect(askedBetween(check)).toEqual([1, 2, 1]);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("counts a run that wrote only a tag as one that wrote", async () => {
    const held = vendor([{ ...one, tags: ["a"] }]);
    held.tagKind = { tags: true };
    const check = checked(true);
    // Read only, since the look of a connector that carries tags back starts a
    // run for the run's own tag write.
    const exit = start(
      watching(held, check, testConnector),
      harness.runtime(["--every", "15m"]),
    );
    await harness.clock.sleeping(look);
    // The first early run moves nothing, so the second is two looks later.
    await looked();
    held.entries = [{ ...one, tags: ["a", "b"] }];
    await looked();
    await looked();
    expect(askedBetween(check)).toEqual([1, 2]);
    expect(harness.server.tags.get(harness.server.row("a:1").id)).toContain(
      "b",
    );
    expect(harness.lastRun().summary).toContain("updated 0");
    await looked();
    expect(askedBetween(check)).toEqual([1, 2, 1]);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("counts a scheduled run that only carried to the vendor as one that moved", async () => {
    const held = vendor([one]);
    const check = checked(true);
    const exit = running(held, check);
    await harness.clock.sleeping(look);
    // The first early run moves nothing, so the next look starts none.
    await looked();
    await looked();
    expect(askedBetween(check)).toEqual([1]);

    // Run now, before a look can find the edit.
    harness.server.edit(harness.server.row("a:1").id, { title: "Edited" });
    harness.wake();
    await until(() => held.runs === 3);
    await harness.clock.sleeping(look);
    expect(check.runs[2]?.whole).toBe(true);
    expect(harness.lastRun().summary).toContain(
      "created 0, updated 0, archived 0",
    );
    expect(harness.lastRun().summary).toContain("pushed 1");
    await looked();
    expect(askedBetween(check)).toEqual([1, 1, 1]);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("keeps the wait after a look's run that carried to the vendor, so no whole read repeats its carry", async () => {
    const held = vendor([one]);
    const check = checked(true);
    const exit = running(held, check);
    await harness.clock.sleeping(look);
    // Two early runs that move nothing bring the wait to four looks.
    for (let at = 0; at < 3; at += 1) await looked();
    expect(askedBetween(check)).toEqual([1, 2]);

    harness.server.edit(harness.server.row("a:1").id, { title: "Edited" });
    await harness.clock.wake(look);
    await until(() => held.runs === 4);
    await harness.clock.sleeping(look);
    expect(check.runs[3]?.whole).toBe(false);
    expect(harness.lastRun().summary).toContain("pushed 1");
    // The vendor now differs from what the last early run read, so `changed`
    // says true, but the look's run already carried that change: the wait of
    // four looks from the last early run still stands.
    await looked();
    await looked();
    expect(held.runs).toBe(4);
    await looked();
    expect(held.runs).toBe(5);
    expect(check.runs[4]?.whole).toBe(true);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("logs an error once until it answers again, and starts no run for it", async () => {
    const held = vendor([one]);
    const check = checked(new Error(`no answer with ${secretToken}`));
    const exit = running(held, check);
    await harness.clock.sleeping(look);
    for (let at = 0; at < 3; at += 1) await looked();
    const said = (text: string): number =>
      harness.lines.filter((line) => line.includes(text)).length;
    expect(check.asked).toBe(3);
    expect(held.runs).toBe(1);
    expect(said("could not say whether its vendor changed")).toBe(1);
    expect(harness.lines.join("\n")).not.toContain(secretToken);

    check.answer = false;
    await looked();
    expect(said("can say again whether its vendor changed")).toBe(1);
    check.answer = new Error("no answer");
    await looked();
    expect(said("could not say whether its vendor changed")).toBe(2);
    expect(held.runs).toBe(1);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("is handed the access token Marfa gives, kept out of the log", async () => {
    const held = vendor([one]);
    const given: string[] = [];
    const check = checked(async (context) => {
      const { token } = await context.accessToken();
      given.push(token);
      context.log.info(`asked with ${token}`);
      return false;
    });
    const exit = running(held, check);
    await harness.clock.sleeping(look);
    await looked();
    expect(given).toEqual(["ya29.scripted-token-1"]);
    expect(harness.lines.join("\n")).toContain("asked with");
    expect(harness.lines.join("\n")).not.toContain(given[0]);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it.each([
    [
      "the owner has not signed in",
      () => ({
        status: 409,
        body: {
          error: { code: "connector_not_signed_in", message: "not signed in" },
        },
      }),
      "connector_not_signed_in",
    ],
    [
      "Google ended the grant",
      () => ({
        status: 409,
        body: {
          error: {
            code: "connector_sign_in_required",
            message: "grant ended",
            details: { reason: "invalid_grant" },
          },
        },
      }),
      "connector_sign_in_required",
    ],
    [
      "the connector declares no sign-in",
      () => ({
        status: 409,
        body: {
          error: {
            code: "connector_sign_in_not_declared",
            message: "no sign-in declared",
          },
        },
      }),
      "connector_sign_in_not_declared",
    ],
    [
      "Marfa does not answer",
      () => ({ status: 503, body: { error: { code: "unavailable" } } }),
      undefined,
    ],
  ])(
    "starts no run and logs once where %s, then says it can answer again",
    async (_case, door, code) => {
      harness.server.accessToken = door;
      const held = vendor([one]);
      const refusals: unknown[] = [];
      const check = checked(async (context) => {
        try {
          await context.accessToken();
        } catch (error) {
          refusals.push(error);
          throw error;
        }
        return true;
      });
      const exit = running(held, check);
      await harness.clock.sleeping(look);
      for (let at = 0; at < 3; at += 1) await looked();
      const said = (text: string): number =>
        harness.lines.filter((line) => line.includes(text)).length;
      expect(check.asked).toBe(3);
      expect(refusals).toHaveLength(3);
      expect(accessTokenRefused(refusals[0])?.code).toBe(code);
      expect(held.runs).toBe(1);
      expect(said("could not say whether its vendor changed")).toBe(1);

      harness.server.accessToken = undefined;
      await looked();
      expect(said("can say again whether its vendor changed")).toBe(1);
      expect(held.runs).toBe(2);
      harness.stop();
      expect(await exit).toBe(0);
    },
  );

  it("lets a stop through while the token is asked for, with no error logged", async () => {
    harness.server.accessToken = () => ({ status: 200, body: {}, hang: true });
    const held = vendor([one]);
    const check = checked((context) => context.accessToken().then(() => true));
    const exit = running(held, check);
    await harness.clock.sleeping(look);
    await harness.clock.wake(look);
    await until(() => harness.server.accessTokenCalls === 1);
    harness.stop();
    expect(await exit).toBe(0);
    expect(held.runs).toBe(1);
    expect(harness.lines.join("\n")).not.toContain("could not say");
  });

  it("lets a stop through while it is asked, with no error logged", async () => {
    const held = vendor([one]);
    const check = checked(
      (context) =>
        new Promise((_resolve, reject) => {
          context.signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    );
    const exit = running(held, check);
    await harness.clock.sleeping(look);
    await harness.clock.wake(look);
    await until(() => check.asked === 1);
    harness.stop();
    expect(await exit).toBe(0);
    expect(held.runs).toBe(1);
    expect(harness.lines.join("\n")).not.toContain("could not say");
  });

  it("leaves a change waiting in Marfa to the look's own run, and is asked only once nothing waits", async () => {
    const held = vendor([one]);
    const check = checked(true);
    const exit = running(held, check);
    await harness.clock.sleeping(look);
    harness.server.edit(harness.server.row("a:1").id, { title: "Edited" });
    await looked();
    expect(held.changes).toHaveLength(1);
    expect(check.runs).toEqual([
      { whole: true, asked: 0 },
      { whole: false, asked: 0 },
    ]);
    await looked();
    expect(check.runs[2]).toEqual({ whole: true, asked: 1 });
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("follows a carry to the vendor with one early run, and waits before a second", async () => {
    const held = vendor([one]);
    // As a connector whose remembered revision predates its own write.
    let carried = false;
    held.duringChange = () => {
      carried = true;
    };
    const check = checked(() => Promise.resolve(carried));
    const exit = running(held, check);
    await harness.clock.sleeping(look);
    harness.server.edit(harness.server.row("a:1").id, { title: "Edited" });
    await looked();
    expect(harness.lastRun().summary).toContain("pushed 1");
    held.entries = [
      { ...one, properties: { ...one.properties, title: "Edited" } },
    ];
    await looked();
    expect(check.runs.map((run) => run.whole)).toEqual([true, false, true]);
    expect(harness.lastRun().summary).toContain(
      "created 0, updated 0, archived 0, unchanged 1",
    );

    // The follow-up run moved nothing, so a true straight after it starts
    // none; the look after that one does.
    await looked();
    expect(check.runs).toHaveLength(3);
    await looked();
    expect(check.runs).toHaveLength(4);
    harness.stop();
    expect(await exit).toBe(0);
  });
});

describe("changed, for a connector with no inbound that carries nothing back", () => {
  const marfaLooks = (): number =>
    harness.server.requestsTo("GET", "/events").length +
    harness.server.requestsTo("GET", "/connectors/connector-1/deliveries")
      .length;

  it.each([
    ["only reads its vendor", testConnector],
    [
      "has its carry-back turned off",
      (held: Vendor) => ({ ...twoWayConnector(held), carries: () => [] }),
    ],
  ])(
    "looks between runs where it %s, and a true starts the run",
    async (_, built) => {
      const held = vendor([one]);
      let answer = false;
      let asked = 0;
      const definition = {
        ...built(held),
        changed: () => {
          asked += 1;
          return Promise.resolve(answer);
        },
      };
      const exit = start(
        definition,
        harness.runtime(["--every", "15m", "--look-every", "10s"]),
      );
      await harness.clock.sleeping(look);
      const before = marfaLooks();
      await looked();
      expect(asked).toBe(1);
      expect(held.runs).toBe(1);
      // Nothing to carry back and no deliveries, so neither is asked about.
      expect(marfaLooks()).toBe(before);

      answer = true;
      await looked();
      expect(held.runs).toBe(2);
      harness.stop();
      expect(await exit, harness.lines.join("\n")).toBe(0);
    },
  );

  it("reads Marfa's log at a look where it carries back, as the witness", async () => {
    const check = checked(false);
    const exit = running(vendor([one]), check);
    await harness.clock.sleeping(look);
    const before = harness.server.requestsTo("GET", "/events").length;
    await looked();
    expect(harness.server.requestsTo("GET", "/events").length).toBeGreaterThan(
      before,
    );
    harness.stop();
    expect(await exit).toBe(0);
  });
});

describe("changed, under --once", () => {
  it("is not asked", async () => {
    const held = vendor([one]);
    const check = checked(true);
    expect(await running(held, check, ["--once"])).toBe(0);
    expect(held.runs).toBe(1);
    expect(check.asked).toBe(0);
  });
});

function marfaOf(): Marfa {
  return new Marfa(() =>
    createClient({
      baseUrl: harness.server.url,
      credential: harness.server.key,
    }),
  );
}

describe("the limit on an answer", () => {
  it("passes while the access token is asked for, which aborts the request and is logged once", async () => {
    harness.server.accessToken = () => ({ status: 200, body: {}, hang: true });
    const lines: string[] = [];
    const clock = new ManualClock();
    const early = new Early(
      look,
      900_000,
      new Logger((line) => lines.push(line), clock),
      clock,
      20,
    );
    const connector = {
      ...twoWayConnector(vendor([])),
      changed: (context: Context) => context.accessToken().then(() => true),
    };
    const values = { test_token: secretToken, test_region: undefined };
    const setup = {
      connector,
      values,
      signal: new AbortController().signal,
      marfa: marfaOf(),
      connectorId: "c",
    };
    expect(await early.asks(setup)).toBe(false);
    expect(await early.asks(setup)).toBe(false);
    expect(harness.server.accessTokenCalls).toBe(2);
    expect(
      lines.filter((line) => line.includes("could not say whether")),
    ).toHaveLength(1);
  });

  it("takes a check that never answers as an error, so the looks go on", async () => {
    const lines: string[] = [];
    const clock = new ManualClock();
    const early = new Early(
      look,
      900_000,
      new Logger((line) => lines.push(line), clock),
      clock,
      20,
    );
    const signals: AbortSignal[] = [];
    const connector = {
      ...twoWayConnector(vendor([])),
      changed: (context: Context) => {
        signals.push(context.signal);
        return new Promise<boolean>(() => undefined);
      },
    };
    const values = { test_token: secretToken, test_region: undefined };
    const stop = new AbortController();
    expect(
      await early.asks({
        connector,
        values,
        signal: stop.signal,
        marfa: marfaOf(),
        connectorId: "c",
      }),
    ).toBe(false);
    expect(signals[0]?.aborted).toBe(true);
    expect(lines.join("\n")).toContain(
      "could not say whether its vendor changed",
    );
  });
});

describe("the fields a change names, where the vendor holds a value Marfa never took", () => {
  const bare = {
    source_id: "a:1",
    properties: { title: "One", vendor_id: "v1" },
  };
  const theirs = {
    ...bare,
    properties: { ...bare.properties, note: "by the vendor" },
  };
  const named = (held: Vendor): string[][] =>
    held.changes.map(({ changed }) => [...changed].sort());
  const id = (): string => harness.server.row("a:1").id;

  // Both sides fill a note neither held, and the vendor can't be reached.
  async function conflicted(entry = theirs): Promise<Vendor> {
    const held = vendor([bare]);
    await harness.twoWay(held);
    harness.server.edit(id(), { note: "by a person" });
    held.entries = [entry];
    held.unreachable = new Set([id()]);
    expect(await harness.twoWay(held)).toBe(0);
    held.unreachable = undefined;
    held.changes.length = 0;
    return held;
  }

  const note = (): unknown =>
    harness.server.row("a:1").properties["note"] ?? null;

  it.each([
    ["sends the item again", [theirs]],
    ["sends nothing", []],
  ])(
    "leave out one a person cleared after a conflict, whose value lands where the vendor %s",
    async (_how, entries) => {
      const held = await conflicted();
      held.entries = entries;
      harness.server.edit(id(), { note: null });
      expect(await harness.twoWay(held)).toBe(0);
      expect(named(held)).toEqual([]);
      expect(note()).toBe("by the vendor");
      harness.server.edit(id(), { note: null });
      expect(await harness.twoWay(held)).toBe(0);
      expect(named(held)).toEqual([["note"]]);
    },
  );

  it("leave out one emptied to withdraw an edit the vendor refused", async () => {
    const held = vendor([bare]);
    await harness.twoWay(held);
    harness.server.edit(id(), { note: "by a person" });
    held.refused = new Map([[id(), "not that note"]]);
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [theirs];
    expect(await harness.twoWay(held)).toBe(0);
    expect(note()).toBe("by a person");
    held.refused = undefined;
    held.changes.length = 0;
    held.entries = [];
    harness.server.edit(id(), { note: null });
    expect(await harness.twoWay(held)).toBe(0);
    expect(named(held)).toEqual([]);
    expect(note()).toBe("by the vendor");
  });

  // Too long for the agreement to keep.
  const long = "by the vendor".repeat(1000);
  const lengthy = { ...bare, properties: { ...bare.properties, note: long } };

  it("leave out one cleared whose value the agreement can't keep, which waits for a run that reads the item", async () => {
    const held = await conflicted(lengthy);
    held.entries = [];
    harness.server.edit(id(), { note: null });
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.agreements.get(id())?.record["waiting"]).toEqual({
      note: expect.any(String) as string,
    });
    held.entries = [lengthy];
    expect(await harness.twoWay(held)).toBe(0);
    expect(named(held)).toEqual([]);
    expect(note()).toBe(long);
    expect(harness.server.agreements.get(id())?.record).not.toHaveProperty(
      "waiting",
    );
  });

  it("leave out one a put-back emptied before its agreement was saved", async () => {
    const held = await conflicted(lengthy);
    held.entries = [];
    held.declined = new Set([id()]);
    let stopped = true;
    harness.server.refuseWhere(
      "POST /connectors/connector-1/agreements",
      () => stopped && note() === null,
      503,
      "unavailable",
    );
    expect(await harness.twoWay(held)).toBe(1);
    stopped = false;
    expect(note()).toBeNull();
    held.declined = undefined;
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(named(held)).toEqual([]);
    held.entries = [lengthy];
    expect(await harness.twoWay(held)).toBe(0);
    expect(named(held)).toEqual([]);
    expect(note()).toBe(long);
  });

  it("hold one a person cleared after a create that stopped once it was linked, and none the person never set", async () => {
    const held = vendor([]);
    held.finer = () => ["link"];
    await harness.twoWay(held);
    const row = harness.server.insert(
      undefined,
      { title: "One", note: "by a person" },
      linkedType.id,
      "person",
    );
    held.vendorIdFor = () => "v1";
    held.failAfterLink = { id: row.id, error: new Refused("not that note") };
    expect(await harness.twoWay(held)).toBe(0);
    held.failAfterLink = undefined;
    held.refused = new Map([[row.id, "not that note"]]);
    held.entries = [
      {
        ...theirs,
        properties: { ...theirs.properties, link: "https://a.test" },
      },
    ];
    expect(await harness.twoWay(held)).toBe(0);
    held.refused = undefined;
    held.changes.length = 0;
    harness.server.edit(row.id, { note: null });
    expect(await harness.twoWay(held)).toBe(0);
    expect(named(held)).toEqual([["note"]]);
  });

  it("leave out one cleared before the kind was settled as it stood", async () => {
    const held = await conflicted();
    harness.server.edit(id(), { note: null });
    held.carriesFrom = "second";
    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.edit(id(), { title: "Two" });
    expect(await harness.twoWay(held)).toBe(0);
    expect(named(held)).toEqual([["title"]]);
  });

  it.each([
    ["left out", {}],
    ["fixed", { summary: { fixed: "always" } }],
    ["filled from a template", { summary: { template: "{{ title }}!" } }],
  ])(
    "leave out one the mapping has since %s, and one it carries again",
    async (_how, filled) => {
      const map = (version: number, fields: object): void => {
        harness.server.mapping.version = version;
        harness.server.mapping.kinds["entry"] = {
          enabled: true,
          target_type: "common.item",
          tier: "feed",
          fields: { title: { from: "title" }, ...fields },
        };
      };
      harness.server.installType({
        id: "common.item",
        label: "Item",
        fields: {
          title: { type: "string" },
          summary: { type: "string" },
          remark: { type: "string" },
        },
        display_hints: { title_field: "title" },
      });
      map(1, { summary: { from: "note" } });
      const held = vendor([bare]);
      await harness.twoWay(held);
      harness.server.edit(id(), { summary: "by a person" });
      held.entries = [theirs];
      held.unreachable = new Set([id()]);
      expect(await harness.twoWay(held)).toBe(0);
      held.unreachable = undefined;
      held.changes.length = 0;

      map(2, filled);
      harness.server.edit(id(), { title: "Two" });
      expect(await harness.twoWay(held)).toBe(0);
      map(3, { remark: { from: "note" } });
      harness.server.edit(id(), { title: "Three" });
      expect(await harness.twoWay(held)).toBe(0);
      expect(named(held)).toEqual([["title"], ["title"]]);
    },
  );
});
