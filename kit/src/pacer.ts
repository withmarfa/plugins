import { Unreachable } from "./rows.js";

/**
 * The clocks a pacer reads and the way it sleeps. A connector uses the
 * system's; a test supplies its own, so that it counts waits and never
 * measures time.
 */
export interface PacerClock {
  /** Milliseconds on a clock that only moves forward. */
  now(): number;
  /** Milliseconds since the Unix epoch, to compare with what a vendor says. */
  wall(): number;
  /** Resolves after `ms`; rejects with the signal's reason once it aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export interface PacerOptions {
  /** The most requests the pacer starts in any 60 seconds. */
  readonly perMinute: number;
  /** The header names a vendor uses, lowercase. The reset is read as Unix
   *  seconds when it is above a billion, and as seconds from now otherwise. */
  readonly headers?: {
    readonly limit?: string;
    readonly remaining?: string;
    readonly reset?: string;
  };
  /** How long to wait after a 429 with no usable guidance. Default 60,000. */
  readonly defaultRetryMs?: number;
  /** The longest wait the pacer takes from a vendor's word. Default one
   *  hour. */
  readonly maxRetryMs?: number;
  readonly clock?: PacerClock;
}

export interface PacerCall {
  /** The run's `signal`: a stop ends any wait at once. */
  readonly signal: AbortSignal;
  /** The run context's `waitUntil`. With it, a vendor's pause is waited out
   *  durably and the request goes on; without it the pacer throws
   *  `Unreachable` with the deadline. */
  readonly waitUntil?: (retryAt: string) => Promise<void>;
}

const minute = 60_000;
const minimumRetryMs = 1_000;
const epochSeconds = 1e9;

const sleepFor: PacerClock["sleep"] = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const aborted = (): void => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", aborted);
      resolve();
    }, ms);
    signal.addEventListener("abort", aborted, { once: true });
  });

const systemClock: PacerClock = {
  now: () => performance.now(),
  wall: () => Date.now(),
  sleep: sleepFor,
};

interface Observed {
  readonly remaining: number;
  readonly limit: number | undefined;
  /** When the vendor's count starts again, as this machine's wall clock. */
  readonly resetsAt: number | undefined;
  /** Where the monotonic clock stood when it was read. */
  readonly at: number;
  /** Requests started since it was read. */
  started: number;
}

const whole = (value: string | null): number | undefined =>
  value !== null && /^\d+$/.test(value.trim())
    ? Number(value.trim())
    : undefined;

/**
 * Paces a connector's requests to one vendor: a budget of requests a minute,
 * slower as the vendor says the shared budget runs low, and a wait on `429`
 * that follows the vendor's own words. One pacer serves every request to one
 * vendor account, so that concurrent requests share one budget; it is not
 * shared between connectors.
 *
 * `run` wraps a request. It never reads an answer's body except to drop a
 * `429`'s.
 */
export class Pacer {
  private readonly perMinute: number;
  private readonly clock: PacerClock;
  private readonly names: { limit: string; remaining: string; reset: string };
  private readonly defaultRetryMs: number;
  private readonly maxRetryMs: number;
  /** When each request in the last minute started. */
  private started: number[] = [];
  /** No request starts before this, on the monotonic clock. */
  private notBefore = 0;
  /** No request starts before this, by the wall clock: a vendor's pause. */
  private pausedUntil = 0;
  private observed: Observed | undefined;

  constructor(options: PacerOptions) {
    if (!Number.isSafeInteger(options.perMinute) || options.perMinute < 1)
      throw new RangeError("a pacer's budget is a positive whole number");
    this.perMinute = options.perMinute;
    this.clock = options.clock ?? systemClock;
    this.names = {
      limit: options.headers?.limit ?? "x-ratelimit-limit",
      remaining: options.headers?.remaining ?? "x-ratelimit-remaining",
      reset: options.headers?.reset ?? "x-ratelimit-reset",
    };
    this.defaultRetryMs = options.defaultRetryMs ?? minute;
    this.maxRetryMs = options.maxRetryMs ?? 3_600_000;
  }

  /**
   * Sends one request under the budget and returns its answer. A `429` is
   * not returned: the pacer waits as long as the vendor said, durably, and
   * sends the request again.
   *
   * @param attempt makes the request each time it is sent; build its own
   *   time limit inside it, since a wait can come before it.
   */
  async run(
    attempt: () => Promise<Response>,
    call: PacerCall,
  ): Promise<Response> {
    for (;;) {
      await this.permit(call);
      const response = await attempt();
      if (response.status !== 429) {
        this.observe(response.headers);
        return response;
      }
      await response.body?.cancel().catch(() => undefined);
      // The 429's own guidance replaces any count read before it: a count of
      // none left would otherwise hold the pause to the reset, past a
      // shorter Retry-After.
      this.observed = undefined;
      this.pause(this.retryAt(response.headers));
    }
  }

  /** Reads the vendor's remaining-requests headers from an answer, for a
   *  connector whose transport is not `fetch`. `run` calls it itself. */
  observe(headers: Headers): void {
    const remaining = whole(headers.get(this.names.remaining));
    if (remaining === undefined) return;
    const resetsAt = this.resetOf(headers);
    this.observed = {
      remaining,
      limit: whole(headers.get(this.names.limit)),
      resetsAt,
      at: this.clock.now(),
      started: 0,
    };
    this.space(this.clock.now(), this.clock.wall(), false);
  }

  private guess(): number {
    return this.clock.wall() + this.defaultRetryMs;
  }

  /** How far the vendor's clock is ahead of this one, from its `Date`. */
  private skew(headers: Headers): number {
    const date = headers.get("date");
    const said = date === null ? NaN : Date.parse(date);
    return Number.isFinite(said) ? said - this.clock.wall() : 0;
  }

  private resetOf(headers: Headers): number | undefined {
    const value = whole(headers.get(this.names.reset));
    if (value === undefined) return undefined;
    const wall = this.clock.wall();
    const at =
      value > epochSeconds
        ? value * 1000 - this.skew(headers)
        : wall + value * 1000;
    return at > wall ? Math.min(at, wall + this.maxRetryMs) : undefined;
  }

  /** When a request refused with 429 may go again: Retry-After, then the
   *  reset header, then the default. */
  private retryAt(headers: Headers): number {
    const wall = this.clock.wall();
    const header = headers.get("retry-after")?.trim() ?? "";
    let at: number | undefined;
    if (/^\d+(?:\.\d+)?$/.test(header)) {
      at = wall + Number(header) * 1000;
    } else {
      const date = Date.parse(header);
      // An HTTP date has letters; "-3" is not one, whatever Date.parse makes of it.
      if (/[A-Za-z]/.test(header) && Number.isFinite(date)) {
        const corrected = date - this.skew(headers);
        at = corrected > wall ? corrected : undefined;
      }
    }
    at ??= this.resetOf(headers) ?? wall + this.defaultRetryMs;
    return Math.min(
      Math.max(at, wall + minimumRetryMs),
      wall + this.maxRetryMs,
    );
  }

  private pause(until: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, until);
  }

  /**
   * Resolves when one more request may start, and counts it, for a connector
   * that sends its own requests and handles a `429` itself. `run` is this
   * and more.
   */
  async permit(call: PacerCall): Promise<void> {
    for (;;) {
      call.signal.throwIfAborted();
      const wall = this.clock.wall();
      if (this.pausedUntil > wall) {
        const until = this.pausedUntil;
        const retryAt = new Date(until).toISOString();
        if (call.waitUntil === undefined)
          throw new Unreachable("vendor rate limit", {
            retryAt,
            requestNotApplied: true,
          });
        try {
          await call.waitUntil(retryAt);
        } catch (cause) {
          call.signal.throwIfAborted();
          throw cause;
        }
        // The deadline has passed; clear it unless it moved while waiting.
        if (this.pausedUntil === until) this.pausedUntil = 0;
        if (
          this.observed?.resetsAt !== undefined &&
          this.observed.resetsAt <= until
        )
          this.observed = undefined;
        continue;
      }
      const now = this.clock.now();
      this.started = this.started.filter((at) => at > now - minute);
      let wait = Math.max(0, this.notBefore - now);
      const oldest = this.started[0];
      if (this.started.length >= this.perMinute && oldest !== undefined)
        wait = Math.max(wait, oldest + minute - now + 1);
      if (wait > 0) {
        await this.clock.sleep(wait, call.signal);
        continue;
      }
      this.started.push(now);
      this.space(now, wall, true);
      return;
    }
  }

  /** Spreads what the vendor says is left over the time until it resets,
   *  or pauses until then when none is left. A request that starts counts
   *  against what was read. */
  private space(now: number, wall: number, starting: boolean): void {
    const seen = this.observed;
    if (seen === undefined) return;
    const over =
      seen.resetsAt === undefined
        ? now - seen.at >= minute
        : wall >= seen.resetsAt;
    if (over) {
      this.observed = undefined;
      return;
    }
    if (starting) seen.started += 1;
    const left = seen.remaining - seen.started;
    const low =
      seen.limit === undefined ? 5 : Math.max(1, Math.ceil(seen.limit * 0.2));
    if (left > low) return;
    const horizon =
      seen.resetsAt === undefined
        ? minute
        : Math.min(seen.resetsAt - wall, minute);
    if (left <= 0) {
      this.pause(seen.resetsAt ?? this.guess());
      return;
    }
    this.notBefore = now + horizon / (left + 1);
  }
}
