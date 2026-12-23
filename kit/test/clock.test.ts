import { afterEach, describe, expect, it, vi } from "vitest";
import { systemClock } from "../src/runtime.js";

function settledWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  return Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) =>
      setTimeout(() => {
        resolve(false);
      }, ms),
    ),
  ]);
}

describe("the system clock", () => {
  it("sleeps for as long as it is asked, past the longest delay a timer holds", async () => {
    const short = new AbortController();
    expect(await settledWithin(systemClock.sleep(5, short.signal), 200)).toBe(
      true,
    );

    const long = new AbortController();
    const sleeping = systemClock.sleep(2 ** 31 + 5000, long.signal);
    expect(await settledWithin(sleeping, 50)).toBe(false);
    long.abort();
    expect(await settledWithin(sleeping, 50)).toBe(true);
  });

  describe("on a machine whose time is changed", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    const sleeping = (ms: number): { done: boolean } => {
      const state = { done: false };
      void systemClock.sleep(ms, new AbortController().signal).then(() => {
        state.done = true;
      });
      return state;
    };

    it("sleeps no longer for a clock set back", async () => {
      vi.useFakeTimers();
      const slept = sleeping(60_000);
      await vi.advanceTimersByTimeAsync(30_000);
      vi.setSystemTime(Date.now() - 600_000);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(slept.done).toBe(false);
      await vi.advanceTimersByTimeAsync(1001);
      expect(slept.done).toBe(true);
    });

    it("ends soon after a machine that slept wakes", async () => {
      vi.useFakeTimers();
      const slept = sleeping(3_600_000);
      vi.setSystemTime(Date.now() + 3_600_000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(slept.done).toBe(true);
    });
  });
});
