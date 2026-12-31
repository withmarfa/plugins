import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defineConnector,
  type Connector,
  type Entry,
  type RunContext,
} from "../src/define.js";
import { Gate, type Passage } from "../src/gate.js";
import { Logger } from "../src/log.js";
import { limited, marfaFetch, MarfaUnreachable } from "../src/marfa.js";
import type { Clock } from "../src/runtime.js";
import { start } from "./installed.js";
import {
  Harness,
  inboundConnector,
  ManualClock,
  signed,
  testConnector,
  testFields,
  testSettings,
  testType,
  twoWayConnector,
  vendor,
  type Vendor,
} from "./harness.js";
import type { ScriptedServer } from "./scripted-server.js";

const second = 1000;
const minute = 60_000;
const hour = 60 * minute;
const one = { source_id: "a:1", properties: { title: "One" } };

// Of 60 KB, so that a few hundred take more memory than a run keeps for rows
// that stand as agreed.
const long = (at: number): string => String(at).padEnd(60_000, " long");

async function until(holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error("the condition never held");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("a request that meets the limit", () => {
  type Answer = [status: number, headers?: Record<string, string>];
  let clock: ManualClock;
  let lines: string[];
  let stop: AbortController;
  let gate: Gate;
  beforeEach(() => {
    clock = new ManualClock();
    lines = [];
    stop = new AbortController();
    gate = new Gate(
      clock,
      new Logger((line) => lines.push(line), clock),
      stop.signal,
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function answering(...answers: (Answer | Error)[]): string[] {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      bodies.push(await request.text());
      const [answer] = answers.splice(0, 1);
      if (answer instanceof Error) throw answer;
      const [status, headers] = answer ?? [200];
      return new Response("{}", { status, ...(headers && { headers }) });
    });
    return bodies;
  }

  const send = (
    passage: Passage = {},
    signal?: AbortSignal,
  ): Promise<Response> =>
    marfaFetch(
      5000,
      signal,
      "whole",
      gate,
      passage,
    )("http://marfa.test/", {
      method: "POST",
      body: "the body",
    });

  it("is sent again, whole, once the time that Retry-After names has passed", async () => {
    const bodies = answering([429, { "Retry-After": "42" }], [200]);
    const sent = send();
    await clock.sleeping(42 * second);
    expect(bodies).toEqual(["the body"]);
    await clock.wake(42 * second);
    expect((await sent).status).toBe(200);
    expect(bodies).toEqual(["the body", "the body"]);
  });

  it("holds every other request, which is not sent until the limit ends", async () => {
    const bodies = answering([429, { "Retry-After": "42" }]);
    const first = send();
    await clock.sleeping(42 * second);
    const others = [send(), send()];
    await until(() => clock.waiting === 3);
    expect(bodies).toHaveLength(1);
    for (let at = 0; at < 3; at += 1) await clock.wake(42 * second);
    for (const answer of await Promise.all([first, ...others]))
      expect(answer.status).toBe(200);
    expect(bodies).toHaveLength(4);
  });

  it("is the only one sent again: a 5xx, a 408 or a lost answer may have landed", async () => {
    for (const status of [500, 502, 503, 504, 408]) {
      const bodies = answering([status, { "Retry-After": "1" }]);
      expect((await send()).status).toBe(status);
      expect(bodies).toHaveLength(1);
    }
    const bodies = answering(new TypeError("fetch failed"));
    await expect(send()).rejects.toBeInstanceOf(MarfaUnreachable);
    expect(bodies).toHaveLength(1);
    expect(clock.requested).toEqual([]);
  });

  it("waits fifteen seconds where a proxy's 429 names no time, and as long as one names by date", async () => {
    answering([429], [200]);
    const unnamed = send();
    await clock.wake(15 * second);
    expect((await unnamed).status).toBe(200);
    const now = new Date("2026-09-25T09:00:00.000Z");
    answering(
      [
        429,
        {
          Date: now.toUTCString(),
          "Retry-After": new Date(now.getTime() + 90 * second).toUTCString(),
        },
      ],
      [200],
    );
    const dated = send();
    await clock.wake(90 * second);
    expect((await dated).status).toBe(200);
  });

  it("fails at once, naming the wait, where Marfa asks for over five minutes", async () => {
    answering([429, { "Retry-After": "301" }]);
    const failed: unknown = await send().catch((error: unknown) => error);
    expect(limited(failed)).toBe(true);
    expect(String(failed)).toContain("takes the next in 301s");
    expect(clock.requested).toEqual([]);
  });

  it("waits five minutes in all, however often it is refused", async () => {
    const bodies = answering(
      ...Array.from({ length: 9 }, (): Answer => [
        429,
        { "Retry-After": "60" },
      ]),
    );
    const sent = send().catch((error: unknown) => error);
    for (let at = 0; at < 5; at += 1) await clock.wake(minute);
    expect(limited(await sent)).toBe(true);
    expect(bodies).toHaveLength(6);
  });

  it("fails at once where the run's hold runs out first, and only for a run's own requests", async () => {
    gate.trustedUntil = () => clock.now().getTime() + 50 * second;
    answering([429, { "Retry-After": "60" }]);
    expect(
      limited(await send({ run: true }).catch((error: unknown) => error)),
    ).toBe(true);
    expect(gate.gaveUp?.retryAfterMs).toBe(minute);
    const other = send();
    await clock.wake(minute);
    expect((await other).status).toBe(200);
  });

  it("counts its time limit from when it is sent, not while it waits", async () => {
    vi.stubGlobal(
      "fetch",
      (request: Request, init: RequestInit) =>
        new Promise((resolve, reject) => {
          if (request.url.endsWith("/first"))
            resolve(new Response("{}", { status: 429 }));
          else
            init.signal?.addEventListener("abort", () => {
              reject(init.signal?.reason as Error);
            });
        }),
    );
    await marfaFetch(5000, undefined, "quiet", gate)("http://marfa.test/first");
    let sent = false;
    const slow = marfaFetch(5000, undefined, "whole", gate, {
      limitMs: 20,
      sent: () => {
        sent = true;
      },
    })("http://marfa.test/").catch((error: unknown) => error);
    await clock.sleeping(15 * second);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(sent).toBe(false);
    await clock.wake(15 * second);
    const failed = await slow;
    expect(failed).toBeInstanceOf(MarfaUnreachable);
    expect((failed as MarfaUnreachable).timedOut).toBe(true);
  });

  it("lets the hold's renewal go before any other as the limit ends", async () => {
    const order: string[] = [];
    vi.stubGlobal("fetch", (request: Request) => {
      order.push(new URL(request.url).pathname);
      return Promise.resolve(
        order.length === 1
          ? new Response("{}", {
              status: 429,
              headers: { "Retry-After": "30" },
            })
          : new Response("{}"),
      );
    });
    const to = (path: string, passage: Passage = {}): Promise<Response> =>
      marfaFetch(
        5000,
        undefined,
        "whole",
        gate,
        passage,
      )(`http://marfa.test${path}`);
    gate.first = () => to("/hold", { leads: true }).then(() => undefined);
    const row = to("/row");
    await clock.wake(30 * second);
    await row;
    expect(order).toEqual(["/row", "/hold", "/row"]);
  });

  it("ends every wait at once when told to stop, and sends without waiting after that", async () => {
    answering([429, { "Retry-After": "60" }]);
    const waiting = send().catch((error: unknown) => error);
    await clock.sleeping(minute);
    stop.abort();
    expect(limited(await waiting)).toBe(true);
    await expect(send()).rejects.toThrow("rate_limited");
    clock.advance(minute);
    const bodies = answering([200], [429, { "Retry-After": "60" }]);
    expect((await send()).status).toBe(200);
    await expect(send()).rejects.toThrow("rate_limited");
    expect(bodies).toHaveLength(2);
    expect(clock.waiting).toBe(0);
  });

  it("sends the hold's release once more where the limit ends inside the host's thirty seconds, and gives up at once where not", async () => {
    const bodies = answering([429, { "Retry-After": "20" }]);
    stop.abort();
    const released = send({ last: true });
    await clock.wake(20 * second);
    expect((await released).status).toBe(200);
    expect(bodies).toHaveLength(2);
    answering([429, { "Retry-After": "20" }]);
    await expect(send({ last: true })).rejects.toThrow("rate_limited");
  });

  it("waits no longer for a clock set back, for a request that waits or a later one", async () => {
    answering([429, { "Retry-After": "42" }]);
    const sent = send();
    await clock.sleeping(42 * second);
    clock.advance(2 * second);
    clock.change(-10 * minute);
    const later = send();
    await clock.wake(40 * second);
    expect((await later).status).toBe(200);
    clock.change(-10 * minute);
    expect((await send()).status).toBe(200);
    await clock.wake(42 * second);
    expect((await sent).status).toBe(200);
  });

  it("goes at once after a machine that slept through the wait", async () => {
    answering([429, { "Retry-After": "300" }]);
    void send();
    await clock.sleeping(300 * second);
    // The process's own time can stand still while the machine sleeps.
    clock.change(300 * second);
    expect((await send()).status).toBe(200);
    expect(clock.waiting).toBe(1);
    await clock.wake(300 * second);
  });

  it("lets a request ask again after five minutes where Marfa named a longer wait, and shuts on what that one is told", async () => {
    const bodies = answering(
      [429, { "Retry-After": "2592000" }],
      [429, { "Retry-After": "20" }],
    );
    expect(limited(await send().catch((error: unknown) => error))).toBe(true);
    clock.advance(5 * minute - second);
    await expect(send()).rejects.toThrow("rate_limited");
    expect(bodies).toHaveLength(1);
    clock.advance(second);
    const asked = send();
    await clock.wake(20 * second);
    expect((await asked).status).toBe(200);
    expect(bodies).toHaveLength(3);
  });

  it("is said once a run", async () => {
    answering(
      [429, { "Retry-After": "42" }],
      [429, { "Retry-After": "43" }],
      [200],
      [429, { "Retry-After": "44" }],
    );
    const sent = send();
    await clock.wake(42 * second);
    await clock.wake(43 * second);
    await sent;
    const said = (): string[] =>
      lines.filter((line) => line.includes("Marfa limits how many requests"));
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain("waits 42s");
    gate.begin();
    const next = send();
    await clock.wake(44 * second);
    await next;
    expect(said()).toHaveLength(2);
  });
});

// Time moves by `requestMs` a request, and jumps to the next sleeper's time
// once nothing but sleep is left.
class JumpingClock implements Clock {
  private time = Date.parse("2026-09-25T09:00:00.000Z");
  private readonly sleepers = new Set<{ at: number; wake: () => void }>();
  private slept = 0;
  private inFlight = 0;

  constructor(
    private readonly server: ScriptedServer,
    requestMs: number,
  ) {
    server.beforeAnswer = () => {
      this.advance(requestMs);
    };
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", (...call: Parameters<typeof fetch>) =>
      this.tracked(send(...call)),
    );
  }

  // In flight until its answer's body is read or dropped, however long a busy
  // machine takes.
  private async tracked(sent: Promise<Response>): Promise<Response> {
    this.inFlight += 1;
    const end = (): void => {
      this.inFlight -= 1;
    };
    const answer = await sent.catch((error: unknown) => {
      end();
      throw error;
    });
    if (answer.body === null) {
      end();
      return answer;
    }
    return new Response(
      answer.body.pipeThrough(new TransformStream({ flush: end, cancel: end })),
      answer,
    );
  }

  now(): Date {
    return new Date(this.time);
  }

  steady(): number {
    return this.time;
  }

  after(ms: number, act: () => void): void {
    void this.sleep(ms, new AbortController().signal).then(act);
  }

  sleep(ms: number, signal: AbortSignal): Promise<void> {
    this.slept += 1;
    return new Promise((resolve) => {
      const sleeper = {
        at: this.time + ms,
        wake: () => {
          this.sleepers.delete(sleeper);
          signal.removeEventListener("abort", sleeper.wake);
          resolve();
        },
      };
      this.sleepers.add(sleeper);
      signal.addEventListener("abort", sleeper.wake, { once: true });
      if (signal.aborted || ms <= 0) sleeper.wake();
    });
  }

  private advance(ms: number): void {
    this.time += ms;
    this.server.advance(ms);
    for (const sleeper of [...this.sleepers])
      if (sleeper.at <= this.time) sleeper.wake();
  }

  async through(work: Promise<number>): Promise<number> {
    let code: number | undefined;
    void work.then((ended) => (code = ended));
    let last = "";
    for (let idle = 0; code === undefined; idle += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      const seen = `${String(this.server.requests.length)} ${String(this.slept)}`;
      if (seen !== last || this.inFlight > 0) idle = 0;
      last = seen;
      if (idle < 5 || this.sleepers.size === 0) continue;
      idle = 0;
      const next = Math.min(...[...this.sleepers].map(({ at }) => at));
      this.advance(Math.max(0, next - this.time));
    }
    return code;
  }
}

describe("a run that meets the limit", () => {
  let harness: Harness;
  beforeEach(async () => {
    harness = await Harness.create();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await harness.close();
  });

  const said = (): string => harness.lines.join("\n");
  const every = (held: Vendor, interval: string): Promise<number> =>
    start(testConnector(held), harness.runtime(["--every", interval]));

  // Refuses the next request on a route as the limiter does, and every other
  // until the limit ends.
  const limitNext = (route: string, seconds: number): void => {
    harness.server.refuseNext(
      route,
      429,
      "rate_limited",
      "slow down",
      String(seconds),
    );
  };

  it("finishes in one run over ten windows, each spent early, and keeps its hold throughout", async () => {
    const held = vendor();
    const rows = Array.from({ length: 200 }, (_, at) => ({
      source_id: `a:${String(at)}`,
      properties: { title: String(at) },
    }));
    held.read = async (context) => {
      for (const row of rows) await context.upsert(testType.id, [row]);
    };
    harness.server.limit = { requests: 40, windowMs: minute };
    const clock = new JumpingClock(harness.server, 25);
    const code = await clock.through(
      start(testConnector(held), {
        ...harness.runtime(["--once"]),
        clock,
      }),
    );
    expect(code, said()).toBe(0);
    expect(harness.server.rows).toHaveLength(200);
    expect(harness.server.runs.map(({ outcome }) => outcome)).toEqual([
      "succeeded",
    ]);
    expect(harness.server.limitWindows.length).toBeGreaterThan(10);
    expect(
      harness.server.limitWindows.slice(0, -1).every(({ refused }) => refused),
    ).toBe(true);
    expect(said()).not.toMatch(/hold/);
    expect(new Set(harness.server.holds.map((one) => one.process)).size).toBe(
      1,
    );
    expect(harness.server.holder).toBeUndefined();
    expect(said().match(/Marfa limits how many requests/g)).toHaveLength(1);
  });

  it("fails at once where the limit outlasts five minutes, reports it once Marfa takes requests again, and runs again then", async () => {
    const held = vendor([one]);
    const exit = every(held, "4h");
    await until(() => harness.server.runs.length === 1);
    await harness.clock.sleeping(4 * 60 * minute);
    held.entries = [one, { source_id: "a:2", properties: { title: "Two" } }];
    limitNext("POST /items/lookup", 900);
    await harness.clock.wake(4 * 60 * minute);
    await harness.clock.sleeping(5 * minute);
    expect(harness.server.runs).toHaveLength(1);
    await harness.clock.wake(5 * minute);
    await until(() => harness.server.runs.length === 3);
    expect(harness.server.runs.map(({ outcome }) => outcome)).toEqual([
      "succeeded",
      "failed",
      "succeeded",
    ]);
    expect(harness.server.runs[1]?.error).toContain("rate_limited");
    expect(harness.clock.requested).not.toContain(8 * 60 * minute);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("asks Marfa again at once where the owner asks for a run in a long wait", async () => {
    limitNext("POST /items/lookup", 900);
    const exit = every(vendor([one]), "4h");
    await harness.clock.sleeping(5 * minute);
    expect(harness.server.runs).toEqual([]);
    harness.wake();
    await until(() => harness.server.runs.length === 2);
    expect(harness.server.runs.map(({ outcome }) => outcome)).toEqual([
      "failed",
      "succeeded",
    ]);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("waits for the limit before it reads whether the owner asked for a run, takes the hold and starts", async () => {
    const held = vendor([one]);
    const exit = every(held, "1h");
    await harness.clock.sleeping(60 * minute);
    limitNext("GET /plugins/test/connector", 45);
    harness.wake();
    await harness.clock.wake(45 * second);
    await until(() => harness.server.runs.length === 2);
    expect(harness.lastRun().outcome).toBe("succeeded");
    harness.stop();
    expect(await exit).toBe(0);
  });

  it.each([
    [20, 0],
    [55, 1],
  ])(
    "stops at once in a wait of %i seconds, and leaves %i holds behind",
    async (seconds, left) => {
      const held = vendor([one]);
      const exit = every(held, "1h");
      harness.server.beforeAnswer = (request) => {
        if (request.path !== "/items/lookup") return;
        limitNext("POST /items/lookup", seconds);
        harness.server.beforeAnswer = undefined;
      };
      await harness.clock.sleeping(seconds * second);
      harness.stop();
      const requests = harness.server.requests.length;
      if (left === 0) await harness.clock.wake(seconds * second);
      expect(await exit).toBe(0);
      expect(harness.server.requests.slice(requests)).toHaveLength(1 - left);
      expect(harness.server.holder === undefined ? 0 : 1).toBe(left);
      expect(harness.server.runs).toEqual([]);
    },
  );

  const lookup = (request: { path: string }): boolean =>
    request.path === "/items/lookup";
  const outcomes = (): string[] =>
    harness.server.runs.map(({ outcome }) => outcome);
  // Runs the connector on a clock that jumps, and stops it after `forMs`.
  const running = (
    connector: Connector<typeof testSettings>,
    interval: string,
    forMs: number,
    events: readonly (readonly [ms: number, act: () => void])[] = [],
  ): Promise<number> => {
    const clock = new JumpingClock(harness.server, 25);
    clock.after(forMs, () => {
      harness.stop();
    });
    for (const [ms, act] of events) clock.after(ms, act);
    return clock.through(
      start(connector, { ...harness.runtime(["--every", interval]), clock }),
    );
  };

  it.each([
    [true, 2],
    [false, 1],
  ])(
    "keeps a run the owner asks for while a finished run's report waits: asked %s, %i runs",
    async (asked, runs) => {
      const held = vendor([one]);
      harness.server.shut = {
        from: ({ method, path }) => method === "POST" && path.endsWith("/runs"),
        ms: 900 * second,
      };
      const code = await running(testConnector(held), "4h", 20 * minute, [
        ...(asked
          ? [
              [
                minute,
                () => {
                  harness.wake();
                },
              ] as const,
            ]
          : []),
      ]);
      expect(code).toBe(0);
      expect(held.runs).toBe(runs);
      expect(outcomes()).toEqual(Array(runs).fill("succeeded"));
    },
  );

  it.each(["a person's edit", "a delivery"])(
    "reports a look's run for %s that gave up on the limit, and takes it once the limit ends",
    async (cause) => {
      const held = vendor([
        { source_id: "a:1", properties: { title: "One", vendor_id: "v1" } },
      ]);
      const connector =
        cause === "a delivery" ? inboundConnector(held) : twoWayConnector(held);
      const code = await running(connector, "4h", 10 * minute, [
        [
          15 * second,
          () => {
            if (cause === "a delivery") {
              const said = signed({ ids: ["a:1"] });
              harness.server.deliver(said.body, said.headers);
            } else
              harness.server.edit(harness.server.row("a:1").id, {
                note: "mine",
              });
            let looked = false;
            harness.server.shut = {
              from: ({ method, path }) => {
                looked ||= method === "POST" && path.endsWith("/hold");
                return looked && path === "/events";
              },
              ms: 400 * second,
            };
          },
        ],
      ]);
      expect(code).toBe(0);
      expect(outcomes()).toEqual(["succeeded", "failed", "succeeded"]);
      expect(harness.server.runs[1]?.error).toContain("rate_limited");
      if (cause === "a delivery")
        expect(harness.server.deliveries[0]?.outcome).toBe("processed");
      else expect(held.changes).toHaveLength(1);
    },
  );

  it("runs at once where the owner asks while a look's own read waits", async () => {
    const code = await running(
      twoWayConnector(vendor([one])),
      "4h",
      4 * minute,
      [
        [
          15 * second,
          () => {
            limitNext("GET /events", 900);
          },
        ],
        [
          90 * second,
          () => {
            harness.wake();
          },
        ],
      ],
    );
    expect(code).toBe(0);
    expect(outcomes()).toEqual(["succeeded", "succeeded"]);
  });

  it("asks again at least every five minutes, however long a wait Marfa named, and runs once the owner raised the limit", async () => {
    harness.server.shut = { from: lookup, ms: 30 * 24 * hour };
    let asked = 0;
    const code = await running(testConnector(vendor([one])), "4h", hour, [
      [
        17 * minute,
        () => {
          asked = harness.server.requests.filter(({ path }) =>
            path.endsWith("/heartbeat"),
          ).length;
          harness.server.shut = undefined;
        },
      ],
    ]);
    expect(code).toBe(0);
    expect(asked).toBeGreaterThanOrEqual(3);
    expect(outcomes()).toEqual(["failed", "succeeded"]);
    expect(said().match(/Marfa's limit ends in/g)).toHaveLength(1);
  });

  it("asks again at least every five minutes before it has registered", async () => {
    harness.server.shut = { from: () => true, ms: 30 * 24 * hour };
    const code = await running(testConnector(vendor([one])), "4h", hour, [
      [
        17 * minute,
        () => {
          expect(harness.server.requests.length).toBeGreaterThanOrEqual(3);
          harness.server.shut = undefined;
        },
      ],
    ]);
    expect(code).toBe(0);
    expect(outcomes()).toEqual(["succeeded"]);
  });

  it("backs off once a second run in a row gives up on the limit and lands nothing, as where a proxy always refuses one request", async () => {
    harness.server.refuseWhere(
      "POST /items/lookup",
      ({ body }) => JSON.stringify(body).includes("a:9"),
      429,
      "rate_limited",
    );
    const connector = caught((context) =>
      context.inspect(testType.id, { source_ids: ["a:9"] }),
    );
    expect(await running(connector, "15m", 3 * hour)).toBe(0);
    expect(outcomes()).toEqual(["failed", "failed", "failed", "failed"]);
  });

  it("does not back off where each run lands some rows before the hold runs out", async () => {
    const held = vendor();
    const rows = Array.from({ length: 40 }, (_, at) => ({
      source_id: `a:${String(at)}`,
      properties: { title: String(at) },
    }));
    held.read = async (context) => {
      for (const row of rows) await context.upsert(testType.id, [row]);
    };
    harness.server.limit = { requests: 40, windowMs: 4 * minute };
    expect(await running(testConnector(held), "4h", hour)).toBe(0);
    expect(harness.server.rows).toHaveLength(40);
    expect(outcomes().at(-1)).toBe("succeeded");
    expect(outcomes().filter((one) => one === "failed").length).toBeGreaterThan(
      2,
    );
    expect(said()).not.toContain("the next run is in");
  });

  // One entry at a time, until a run ends well. Calls `cutOff` as each other ends.
  const importing = async (
    entries: readonly Entry[],
    requests: number,
    {
      cutOff,
      checkpoints = false,
    }: { cutOff?: (run: number) => void; checkpoints?: boolean } = {},
  ): Promise<void> => {
    const held = vendor();
    held.read = async (context) => {
      if (outcomes().includes("succeeded")) {
        harness.stop();
        return;
      }
      try {
        for (let at = 0; at < entries.length; at += 20) {
          const scope = context.forScope(`from ${String(at)}`);
          for (const entry of entries.slice(at, at + 20))
            await scope.upsert(testType.id, [entry]);
          if (checkpoints) await scope.state.checkpoint("page", at);
        }
      } catch (error) {
        cutOff?.(held.runs);
        throw error;
      }
    };
    harness.server.limit = { requests, windowMs: 4 * minute };
    expect(await running(testConnector(held), "4h", 24 * hour)).toBe(0);
    expect(outcomes()[0]).toBe("failed");
    expect(outcomes().at(-1)).toBe("succeeded");
  };
  const longEntry = (at: number) => ({
    source_id: `a:${String(at)}`,
    properties: { title: String(at), note: long(at) },
  });

  it.each([
    [500, 100],
    [1200, 400],
  ])(
    "finishes a first import of %i long entries, though a limit of %i requests cuts off run after run",
    async (many, requests) => {
      await importing(
        Array.from({ length: many }, (_, at) => longEntry(at)),
        requests,
      );
      expect(harness.server.rows).toHaveLength(many);
      expect(
        new Set(harness.server.rows.map((row) => row.source_id)).size,
      ).toBe(many);
    },
  );

  it.each([true, false])(
    "keeps what a person did, and writes what the vendor changed, between two runs that the limit cut off, with what was agreed kept: %s",
    async (checkpoints) => {
      const { server } = harness;
      const entries = Array.from({ length: 500 }, (_, at) => longEntry(at));
      const id = (at: number): string => server.row(`a:${String(at)}`).id;
      const ids = new Map<number, string>();
      await importing(entries, 300, {
        checkpoints,
        cutOff: (run) => {
          if (run !== 3) return;
          expect(server.rows.length).toBeGreaterThan(330);
          expect(server.rows.length).toBeLessThan(500);
          for (const at of [320, 321, 322, 323, 324]) ids.set(at, id(at));
          server.edit(id(320), { title: "Mine" });
          server.edit(id(321), { note: "Mine too" });
          server.trash(id(322));
          server.trash(id(323));
          server.purgeById(ids.get(323) ?? "");
          entries[324] = {
            source_id: "a:324",
            properties: { title: "Theirs", note: long(324) },
          };
          entries[325] = {
            source_id: "a:325",
            properties: { title: "325", note: long(1) },
          };
        },
      });
      const standing = (at: number): unknown[] => {
        const row = server.row(`a:${String(at)}`);
        return [row.state, row.properties["title"], row.properties["note"]];
      };
      expect(server.rows).toHaveLength(499);
      expect(server.rows.map((row) => row.id)).not.toContain(ids.get(323));
      expect([320, 321, 322, 324, 325].map(standing)).toEqual([
        ["active", "320", long(320)],
        ["active", "321", long(321)],
        ["trashed", "322", long(322)],
        ["active", "Theirs", long(324)],
        ["active", "325", long(1)],
      ]);
      expect(harness.problems()["remembered"]).toContain("1 entry names a row");
    },
  );

  it("stops at once in a look's wait", async () => {
    const held = vendor([one]);
    const exit = harness.twoWayRunning(held, ["--every", "1h"]);
    await harness.clock.sleeping(10 * second);
    limitNext("GET /events", 61);
    await harness.clock.wake(10 * second);
    await harness.clock.sleeping(61 * second);
    harness.stop();
    expect(await exit).toBe(0);
  });

  const caught = (
    step: (context: RunContext<typeof testSettings>) => Promise<unknown>,
    saved: string[] = [],
  ) =>
    defineConnector({
      name: "test",
      source: "test",
      types: [
        {
          type: testType,
          fields: testFields,
          readOnly: ["note"],
          derived: ["note"],
        },
      ],
      settings: testSettings,
      async run(context) {
        const scope = context.forScope("walk");
        await scope.upsert(testType.id, [one]);
        try {
          await step(context);
          saved.push("read");
        } catch {
          saved.push("caught");
        }
        const { committed } = await scope.state.checkpoint("page", 1);
        saved.push(committed ? "committed" : "blocked");
      },
    });

  it("fails, and saves no progress past it, where the connector caught the refusal", async () => {
    const steps: string[] = [];
    const connector = caught((context) => {
      limitNext("POST /items/lookup", 400);
      return context.inspect(testType.id, { source_ids: ["a:9"] });
    }, steps);
    const exit = start(connector, harness.runtime(["--every", "1h"]));
    await harness.clock.wake(5 * minute);
    await until(() => harness.server.runs.length === 1);
    expect(steps).toEqual(["caught"]);
    expect(harness.lastRun().outcome).toBe("failed");
    expect(harness.kept()["state"] ?? {}).toEqual({});
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("goes on where the connector caught any other failure of one row, as a proxy's 504", async () => {
    const steps: string[] = [];
    const connector = caught((context) => {
      harness.server.refuseNext("POST /items/lookup", 504, "gateway_timeout");
      return context.inspect(testType.id, { source_ids: ["a:9"] });
    }, steps);
    expect(await start(connector, harness.runtime(["--once"]))).toBe(0);
    expect(steps).toEqual(["caught", "committed"]);
  });

  it("says in a look's run that the last scheduled run did not finish, until one does, and starts no run for the rows it left", async () => {
    const linked = {
      source_id: "a:1",
      properties: { title: "One", vendor_id: "v1" },
    };
    const held = vendor([linked]);
    const exit = harness.twoWayRunning(held, ["--every", "1h"]);
    await harness.clock.sleeping(10 * second);
    const unfinished = (): boolean =>
      Object.hasOwn(harness.problems(), "read-unfinished");
    // As a run leaves a row when it fails before it keeps what was agreed.
    harness.server.insert(
      "a:2",
      { title: "Two", vendor_id: "v2" },
      "test.entry",
    );
    await harness.clock.wake(10 * second);
    await harness.clock.sleeping(10 * second);
    expect(harness.server.runs).toHaveLength(1);

    held.fail = new Error("the vendor broke");
    harness.wake();
    await until(() => harness.server.runs.length === 2);
    held.fail = undefined;
    expect(unfinished()).toBe(false);
    harness.server.edit(harness.server.row("a:1").id, { note: "a person's" });
    await harness.clock.wake(10 * second);
    await until(() => harness.server.runs.length === 3);
    expect(harness.lastRun().outcome).toBe("succeeded");
    expect(harness.lastRun().summary).toContain(
      "the last scheduled run did not finish",
    );
    expect(unfinished()).toBe(true);

    await harness.clock.sleeping(10 * second);
    harness.wake();
    await until(() => harness.server.runs.length === 4);
    expect(harness.lastRun().outcome).toBe("succeeded");
    expect(unfinished()).toBe(false);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("does not fail for a derived field, which the next run makes", async () => {
    harness.server.holdMs = 60 * minute;
    const steps: string[] = [];
    const connector = caught(async (context) => {
      harness.server.beforeAnswer = (request) => {
        if (request.method !== "PATCH") return;
        harness.server.beforeAnswer = undefined;
        limitNext(`PATCH ${request.path}`, 400);
      };
      try {
        await context.derive(testType.id, ["a:1"], { note: "made" });
      } finally {
        harness.clock.advance(400 * second);
      }
    }, steps);
    expect(await start(connector, harness.runtime(["--once"]))).toBe(0);
    expect(steps).toEqual(["caught", "committed"]);
  });
});
