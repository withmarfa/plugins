import { describe, expect, it } from "vitest";
import { Pacer, type PacerClock, type PacerOptions } from "../src/pacer.js";
import { Unreachable } from "../src/rows.js";

// ---- A clock that only moves when the test lets it, so that nothing here
// ---- measures elapsed time: a test counts requests and waits. ----

const start = Date.UTC(2026, 11, 3, 12, 0, 0);

class TestClock implements PacerClock {
  mono = 0;
  readonly sleeps: number[] = [];
  private timers: { at: number; wake: () => void }[] = [];
  readonly now = (): number => this.mono;
  readonly wall = (): number => start + this.mono;
  readonly sleep = (ms: number, signal: AbortSignal): Promise<void> => {
    this.sleeps.push(ms);
    return new Promise((resolve, reject) => {
      const timer = {
        at: this.mono + ms,
        wake: () => {
          signal.removeEventListener("abort", aborted);
          resolve();
        },
      };
      const aborted = (): void => {
        this.timers = this.timers.filter((one) => one !== timer);
        reject(signal.reason as Error);
      };
      if (signal.aborted) {
        aborted();
        return;
      }
      signal.addEventListener("abort", aborted, { once: true });
      this.timers.push(timer);
    });
  };
  get sleeping(): number {
    return this.timers.length;
  }
  /** Moves to the earliest timer and wakes it; false when none waits. */
  tick(): boolean {
    this.timers.sort((a, b) => a.at - b.at);
    const next = this.timers.shift();
    if (next === undefined) return false;
    this.mono = Math.max(this.mono, next.at);
    next.wake();
    return true;
  }
}

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

/** Wakes timers one after another until nothing waits and the work is done. */
async function drain<T>(clock: TestClock, work: Promise<T>): Promise<T> {
  let done = false;
  const finishedYet = (): boolean => done;
  const finished = work.finally(() => {
    done = true;
  });
  // Observed so that a rejection is never unhandled while timers are woken.
  finished.catch(() => undefined);
  for (;;) {
    await settle();
    if (finishedYet()) break;
    if (!clock.tick()) {
      await settle();
      if (finishedYet()) break;
      throw new Error("the work waits on nothing the test can wake");
    }
  }
  return finished;
}

const pacer = (clock: PacerClock, options: Partial<PacerOptions> = {}) =>
  new Pacer({ perMinute: 3, clock, ...options });

const answer = (status = 200, headers: Record<string, string> = {}): Response =>
  new Response(null, { status, headers });

function vendor(...answers: Response[]) {
  const sent: number[] = [];
  const queue = [...answers];
  return {
    sent,
    attempt: (clock: TestClock) => () => {
      sent.push(clock.mono);
      return Promise.resolve(queue.shift() ?? answer());
    },
  };
}

const iso = (ms: number): string => new Date(start + ms).toISOString();
const epoch = (ms: number): string => String(Math.floor((start + ms) / 1000));

describe("the budget a minute", () => {
  it("lets a budget's worth of requests through at once and holds the next until the first leaves the minute", async () => {
    const clock = new TestClock();
    const paced = pacer(clock);
    const calls = vendor();
    const signal = new AbortController().signal;
    for (let index = 0; index < 4; index += 1)
      await drain(clock, paced.run(calls.attempt(clock), { signal }));
    expect(calls.sent).toHaveLength(4);
    expect(clock.sleeps).toHaveLength(1);
    expect(calls.sent.slice(0, 3)).toEqual([0, 0, 0]);
    // The fourth went after the first request's minute, not before it.
    expect(calls.sent[3]).toBeGreaterThan(60_000);
  });

  it("never lets concurrent requests share more than the budget in any minute", async () => {
    const clock = new TestClock();
    const paced = pacer(clock, { perMinute: 2 });
    const calls = vendor();
    const signal = new AbortController().signal;
    await drain(
      clock,
      Promise.all(
        Array.from({ length: 7 }, () =>
          paced.run(calls.attempt(clock), { signal }),
        ),
      ),
    );
    expect(calls.sent).toHaveLength(7);
    for (const at of calls.sent) {
      const inMinute = calls.sent.filter(
        (other) => other >= at && other < at + 60_000,
      );
      expect(inMinute.length).toBeLessThanOrEqual(2);
    }
  });

  it("shares its budget with a connector that sends its own requests, through permit", async () => {
    const clock = new TestClock();
    const paced = pacer(clock, { perMinute: 2 });
    const signal = new AbortController().signal;
    await paced.permit({ signal });
    await paced.permit({ signal });
    expect(clock.sleeps).toHaveLength(0);
    await drain(clock, paced.permit({ signal }));
    expect(clock.sleeps).toHaveLength(1);
  });

  it("refuses a budget that is not a positive whole number", () => {
    const clock = new TestClock();
    for (const bad of [0, -1, 1.5, Number.NaN])
      expect(() => pacer(clock, { perMinute: bad })).toThrow(RangeError);
  });

  it("does not charge a request that was stopped while it waited", async () => {
    const clock = new TestClock();
    const paced = pacer(clock, { perMinute: 1 });
    const calls = vendor();
    const live = new AbortController().signal;
    await paced.run(calls.attempt(clock), { signal: live });
    const stop = new AbortController();
    const waiting = paced.run(calls.attempt(clock), { signal: stop.signal });
    const outcome = expect(waiting).rejects.toThrow("stopped");
    await settle();
    expect(clock.sleeping).toBe(1);
    stop.abort(new Error("stopped"));
    await outcome;
    expect(clock.sleeping).toBe(0);
    expect(calls.sent).toHaveLength(1);
    // The stopped request took no share: the next one waits for the first
    // request's minute alone, with one wait and one request.
    await drain(clock, paced.run(calls.attempt(clock), { signal: live }));
    expect(calls.sent).toHaveLength(2);
    expect(clock.sleeps).toHaveLength(2);
    expect(clock.mono).toBeLessThanOrEqual(60_001);
  });

  it("stops at once, before sending anything, when it is already stopped", async () => {
    const clock = new TestClock();
    const calls = vendor();
    const stop = new AbortController();
    stop.abort(new Error("stopped"));
    await expect(
      pacer(clock).run(calls.attempt(clock), { signal: stop.signal }),
    ).rejects.toThrow("stopped");
    expect(calls.sent).toHaveLength(0);
  });
});

describe("the vendor's remaining-requests header", () => {
  const limited = (remaining: number, resetMs = 30_000, limit = 100) => ({
    "x-ratelimit-limit": String(limit),
    "x-ratelimit-remaining": String(remaining),
    "x-ratelimit-reset": epoch(resetMs),
  });

  it("does not slow down while the shared budget is high", async () => {
    const clock = new TestClock();
    const paced = pacer(clock, { perMinute: 100 });
    const calls = vendor(
      ...Array.from({ length: 5 }, () => answer(200, limited(90))),
    );
    const signal = new AbortController().signal;
    for (let index = 0; index < 5; index += 1)
      await drain(clock, paced.run(calls.attempt(clock), { signal }));
    expect(calls.sent).toHaveLength(5);
    expect(clock.sleeps).toHaveLength(0);
  });

  it("spaces requests out as the shared budget runs low", async () => {
    const clock = new TestClock();
    const paced = pacer(clock, { perMinute: 100 });
    const calls = vendor(answer(200, limited(4)), answer(200, limited(3)));
    const signal = new AbortController().signal;
    await drain(clock, paced.run(calls.attempt(clock), { signal }));
    await drain(clock, paced.run(calls.attempt(clock), { signal }));
    await drain(clock, paced.run(calls.attempt(clock), { signal }));
    expect(calls.sent).toHaveLength(3);
    // Each request after the budget was low waited, and none waited past the
    // reset the vendor named.
    expect(clock.sleeps.length).toBeGreaterThanOrEqual(2);
    for (const wait of clock.sleeps) {
      expect(wait).toBeGreaterThan(0);
      expect(wait).toBeLessThanOrEqual(30_000);
    }
  });

  it("slows for a low count with no limit or reset header", async () => {
    const clock = new TestClock();
    const paced = pacer(clock, { perMinute: 100 });
    const calls = vendor(answer(200, { "x-ratelimit-remaining": "2" }));
    const signal = new AbortController().signal;
    await drain(clock, paced.run(calls.attempt(clock), { signal }));
    await drain(clock, paced.run(calls.attempt(clock), { signal }));
    expect(clock.sleeps).toHaveLength(1);
    expect(clock.sleeps[0]).toBeLessThanOrEqual(60_000);
  });

  it("reads the header names a connector gives it", async () => {
    const clock = new TestClock();
    const paced = pacer(clock, {
      perMinute: 100,
      headers: { remaining: "ratelimit-remaining", reset: "ratelimit-reset" },
    });
    // IETF style: the reset is seconds from now.
    const calls = vendor(
      answer(200, { "ratelimit-remaining": "0", "ratelimit-reset": "20" }),
    );
    const signal = new AbortController().signal;
    await drain(clock, paced.run(calls.attempt(clock), { signal }));
    const waits: string[] = [];
    await paced.run(calls.attempt(clock), {
      signal,
      waitUntil: (retryAt) => {
        waits.push(retryAt);
        return Promise.resolve();
      },
    });
    expect(waits).toEqual([iso(20_000)]);
  });

  it("waits through the durable wait, sending nothing, once none remain", async () => {
    const clock = new TestClock();
    const paced = pacer(clock, { perMinute: 100 });
    const calls = vendor(answer(200, limited(0, 25_000)));
    const signal = new AbortController().signal;
    const waits: string[] = [];
    const call = {
      signal,
      waitUntil: (retryAt: string) => {
        waits.push(retryAt);
        expect(calls.sent).toHaveLength(1);
        return Promise.resolve();
      },
    };
    await paced.run(calls.attempt(clock), call);
    await paced.run(calls.attempt(clock), call);
    expect(calls.sent).toHaveLength(2);
    expect(waits).toEqual([iso(25_000)]);
  });

  it("throws Unreachable with the reset when none remain and there is no durable wait", async () => {
    const clock = new TestClock();
    const paced = pacer(clock, { perMinute: 100 });
    const calls = vendor(answer(200, limited(0, 25_000)));
    const signal = new AbortController().signal;
    await paced.run(calls.attempt(clock), { signal });
    const error = await paced
      .run(calls.attempt(clock), { signal })
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Unreachable);
    expect((error as Unreachable).retryAt).toBe(iso(25_000));
    expect((error as Unreachable).requestNotApplied).toBe(true);
    expect(calls.sent).toHaveLength(1);
  });

  it("uses the shared count again once its reset has passed", async () => {
    const clock = new TestClock();
    const paced = pacer(clock, { perMinute: 100 });
    const calls = vendor(answer(200, limited(0, 25_000)));
    const signal = new AbortController().signal;
    await paced.run(calls.attempt(clock), { signal });
    clock.mono = 26_000;
    await paced.run(calls.attempt(clock), { signal });
    expect(calls.sent).toHaveLength(2);
    expect(clock.sleeps).toHaveLength(0);
  });
});

describe("a 429", () => {
  const retried = async (
    headers: Record<string, string>,
    options: Partial<PacerOptions> = {},
  ) => {
    const clock = new TestClock();
    const paced = pacer(clock, options);
    const calls = vendor(answer(429, headers), answer(200));
    const waits: string[] = [];
    const response = await paced.run(calls.attempt(clock), {
      signal: new AbortController().signal,
      waitUntil: (retryAt) => {
        waits.push(retryAt);
        return Promise.resolve();
      },
    });
    return { waits, sent: calls.sent, status: response.status };
  };

  it("waits as long as Retry-After says, in seconds, then sends the same request again", async () => {
    const { waits, sent, status } = await retried({ "retry-after": "42" });
    expect(waits).toEqual([iso(42_000)]);
    expect(sent).toHaveLength(2);
    expect(status).toBe(200);
  });

  it("reads Retry-After as an HTTP date", async () => {
    const date = new Date(start + 90_000).toUTCString();
    const { waits } = await retried({ "retry-after": date });
    expect(waits).toEqual([new Date(Date.parse(date)).toISOString()]);
  });

  it("prefers Retry-After to the reset header", async () => {
    const { waits } = await retried({
      "retry-after": "10",
      "x-ratelimit-reset": epoch(50_000),
    });
    expect(waits).toEqual([iso(10_000)]);
  });

  it("keeps Retry-After over a later reset when the same 429 says none are left", async () => {
    const { waits, sent } = await retried({
      "retry-after": "10",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "60",
    });
    expect(waits).toEqual([iso(10_000)]);
    expect(sent).toHaveLength(2);
  });

  it("does not hold the next request to the reset a 429's Retry-After came before", async () => {
    const clock = new TestClock();
    const paced = pacer(clock);
    const calls = vendor(
      answer(429, {
        "retry-after": "10",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "60",
      }),
      answer(200),
      answer(200),
    );
    const waits: string[] = [];
    const call = {
      signal: new AbortController().signal,
      waitUntil: (retryAt: string) => {
        waits.push(retryAt);
        clock.mono = Date.parse(retryAt) - start;
        return Promise.resolve();
      },
    };
    await paced.run(calls.attempt(clock), call);
    await paced.run(calls.attempt(clock), call);
    expect(waits).toEqual([iso(10_000)]);
    expect(calls.sent).toEqual([0, 10_000, 10_000]);
  });

  it("falls back to the reset header, in Unix seconds, when Retry-After is missing or unusable", async () => {
    expect(
      (await retried({ "x-ratelimit-reset": epoch(33_000) })).waits,
    ).toEqual([iso(33_000)]);
    expect(
      (
        await retried({
          "retry-after": "soon",
          "x-ratelimit-reset": epoch(33_000),
        })
      ).waits,
    ).toEqual([iso(33_000)]);
  });

  it("waits the default when the vendor gives no guidance at all", async () => {
    expect((await retried({})).waits).toEqual([iso(60_000)]);
    expect((await retried({}, { defaultRetryMs: 5_000 })).waits).toEqual([
      iso(5_000),
    ]);
    expect((await retried({ "retry-after": "-3" })).waits).toEqual([
      iso(60_000),
    ]);
  });

  it("never waits less than a second, so a vendor that says 0 cannot be hit in a loop", async () => {
    expect((await retried({ "retry-after": "0" })).waits).toEqual([iso(1_000)]);
  });

  it("holds a wait to the longest the connector allows", async () => {
    const week = String(7 * 24 * 3600);
    expect((await retried({ "retry-after": week })).waits).toEqual([
      iso(3_600_000),
    ]);
    expect(
      (await retried({ "retry-after": week }, { maxRetryMs: 120_000 })).waits,
    ).toEqual([iso(120_000)]);
  });

  describe("when the vendor's clock differs from this one", () => {
    const ahead = 10 * 60_000;
    const vendorDate = (): string =>
      new Date(start + ahead).toUTCString().replace(/ GMT$/, " GMT");

    it("measures a reset time against the vendor's own Date header", async () => {
      // The vendor says it is ten minutes later than it is here and that the
      // reset is 20 seconds after its own now.
      const { waits } = await retried({
        date: vendorDate(),
        "x-ratelimit-reset": epoch(ahead + 20_000),
      });
      expect(waits).toEqual([iso(20_000)]);
    });

    it("measures an HTTP-date Retry-After the same way", async () => {
      const { waits } = await retried({
        date: vendorDate(),
        "retry-after": new Date(start + ahead + 30_000).toUTCString(),
      });
      expect(waits).toEqual([iso(30_000)]);
    });

    it("does not trust a reset that is already past by this clock, with no Date header to correct it", async () => {
      const { waits } = await retried({ "x-ratelimit-reset": epoch(-300_000) });
      expect(waits).toEqual([iso(60_000)]);
    });

    it("does not trust a reset in the past even after correction", async () => {
      const { waits } = await retried({
        date: vendorDate(),
        "x-ratelimit-reset": epoch(ahead - 90_000),
      });
      expect(waits).toEqual([iso(60_000)]);
    });
  });

  it("holds a request that has no durable wait with Unreachable, carrying the deadline and that the request was not applied", async () => {
    const clock = new TestClock();
    const paced = pacer(clock);
    const calls = vendor(answer(429, { "retry-after": "30" }));
    const error = await paced
      .run(calls.attempt(clock), { signal: new AbortController().signal })
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Unreachable);
    expect((error as Unreachable).retryAt).toBe(iso(30_000));
    expect((error as Unreachable).requestNotApplied).toBe(true);
    expect(calls.sent).toHaveLength(1);
  });

  it("counts the retry against the budget like any other request", async () => {
    const clock = new TestClock();
    const paced = pacer(clock, { perMinute: 2 });
    const calls = vendor(answer(429, { "retry-after": "1" }), answer(200));
    const call = {
      signal: new AbortController().signal,
      waitUntil: () => Promise.resolve(),
    };
    await paced.run(calls.attempt(clock), call);
    // Two requests used the budget of two; a third waits for the minute.
    await drain(clock, paced.run(calls.attempt(clock), call));
    expect(calls.sent).toHaveLength(3);
    expect(clock.sleeps).toHaveLength(1);
  });

  it("holds every concurrent request while one waits out a 429", async () => {
    const clock = new TestClock();
    const paced = pacer(clock, { perMinute: 10 });
    const calls = vendor(answer(429, { "retry-after": "30" }), answer(200));
    const releases: (() => void)[] = [];
    const waits: string[] = [];
    const call = {
      signal: new AbortController().signal,
      waitUntil: (retryAt: string) => {
        waits.push(retryAt);
        return new Promise<void>((resolve) => {
          releases.push(resolve);
        });
      },
    };
    const first = paced.run(calls.attempt(clock), call);
    await settle();
    expect(calls.sent).toHaveLength(1);
    // A request that starts during the wait sends nothing until it ends.
    const second = paced.run(calls.attempt(clock), call);
    await settle();
    expect(calls.sent).toHaveLength(1);
    expect(waits.every((one) => one === iso(30_000))).toBe(true);
    clock.mono = 30_000;
    for (const release of releases) release();
    await Promise.all([first, second]);
    expect(calls.sent).toHaveLength(3);
  });

  it("ends a durable wait at once when stopped, and sends nothing more", async () => {
    const clock = new TestClock();
    const paced = pacer(clock);
    const calls = vendor(answer(429, { "retry-after": "30" }));
    const stop = new AbortController();
    const waiting = paced.run(calls.attempt(clock), {
      signal: stop.signal,
      waitUntil: () =>
        new Promise<void>((_resolve, reject) => {
          stop.signal.addEventListener(
            "abort",
            () => {
              reject(new Error("the wait failed"));
            },
            { once: true },
          );
        }),
    });
    const outcome = expect(waiting).rejects.toThrow("stopped");
    await settle();
    expect(calls.sent).toHaveLength(1);
    stop.abort(new Error("stopped"));
    await outcome;
    expect(calls.sent).toHaveLength(1);
  });

  it("passes on a durable wait that failed for another reason", async () => {
    const clock = new TestClock();
    const paced = pacer(clock);
    const calls = vendor(answer(429, { "retry-after": "30" }));
    await expect(
      paced.run(calls.attempt(clock), {
        signal: new AbortController().signal,
        waitUntil: () => Promise.reject(new Error("state not saved")),
      }),
    ).rejects.toThrow("state not saved");
    expect(calls.sent).toHaveLength(1);
  });

  it("gives back an answer that is not a 429 as it came, and never reads its body", async () => {
    const clock = new TestClock();
    const paced = pacer(clock);
    const body = new Response("forbidden", { status: 403 });
    const calls = vendor(body);
    const response = await paced.run(calls.attempt(clock), {
      signal: new AbortController().signal,
    });
    expect(response).toBe(body);
    expect(response.bodyUsed).toBe(false);
  });
});
