import { AsyncLocalStorage } from "node:async_hooks";
import type { Logger } from "./log.js";
import { Refusal } from "./marfa.js";
import type { Clock } from "./runtime.js";
import { describeDuration } from "./schedule.js";

// Counted over every time one request is refused.
export const longestWaitMs = 300_000;

// For a `429` with no `Retry-After`, which a proxy in front of Marfa can send.
export const unnamedWaitMs = 15_000;

const shortestWaitMs = 1000;

// Inside the 30 seconds that the host gives a connector it told to stop.
const lastCallMs = 25_000;

export interface Passage {
  // Counted from when the request is sent, not from when it began to wait.
  readonly limitMs?: number;
  // A run's own: it waits only while the run's hold can be trusted, and the run
  // fails if it gives up.
  readonly run?: true;
  // The hold's renewal, which goes before the others when the gate opens.
  readonly leads?: true;
  // The hold's release, which waits past a stop, though not for long.
  readonly last?: true;
  // Ends the wait and never a request already sent.
  readonly ended?: AbortSignal;
  readonly sent?: () => void;
}

export type Open = (signal?: AbortSignal) => Promise<void>;

function settled(work: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    if (signal.aborted) done();
    signal.addEventListener("abort", done, { once: true });
    void work.finally(done);
  });
}

// What every request to Marfa passes. A `429` closes it for the whole process
// until the time Marfa named, since the limit is the key's and not the
// request's.
export class Gate {
  // Once it aborts, no request but the hold's release waits.
  stopping: AbortSignal;
  // Asked each time the gate opens, before a request goes.
  first: () => Promise<void> | undefined = () => undefined;
  trustedUntil: () => number | undefined = () => undefined;

  private opensAt = 0;
  private opened = true;
  private leading: Promise<void> | undefined;
  private said = false;
  private missed: Refusal | undefined;
  private stoppedAt: number | undefined;
  private readonly sparing = new AsyncLocalStorage<true>();

  constructor(
    private readonly clock: Clock,
    private readonly logger: Logger,
    stop: AbortSignal,
  ) {
    this.stopping = stop;
    stop.addEventListener(
      "abort",
      () => {
        this.stoppedAt = this.now();
      },
      { once: true },
    );
  }

  begin(): void {
    this.said = false;
    this.missed = undefined;
  }

  // The first refusal that a request of this run gave up on, whether or not
  // what asked for it caught the error.
  get gaveUp(): Refusal | undefined {
    return this.missed;
  }

  spare<T>(work: () => Promise<T>): Promise<T> {
    return this.sparing.run(true, work);
  }

  get left(): number {
    return Math.max(0, this.opensAt - this.now());
  }

  close(retryAfterMs: number | undefined): void {
    const wait = Math.max(shortestWaitMs, retryAfterMs ?? unnamedWaitMs);
    this.opensAt = Math.max(this.opensAt, this.now() + wait);
    this.opened = false;
  }

  // The owner may have raised the limit since, which only a request can tell.
  tryNow(): void {
    this.opensAt = Math.min(this.opensAt, this.now());
  }

  refusal(): Refusal {
    const { left } = this;
    return new Refusal(
      429,
      "rate_limited",
      `Marfa limits how many requests this connector sends, and takes the next in ${seconds(left)}`,
      {},
      left,
    );
  }

  turn(passage: Passage = {}): Open {
    let by =
      passage.last === true
        ? (this.stoppedAt ?? this.now()) + lastCallMs
        : undefined;
    return async (signal) => {
      const ends = AbortSignal.any(
        [
          signal,
          passage.ended,
          passage.last === true ? undefined : this.stopping,
        ].filter((one) => one !== undefined),
      );
      for (;;) {
        signal?.throwIfAborted();
        const { left } = this;
        if (left === 0) {
          const leading =
            passage.leads === true || passage.last === true
              ? undefined
              : this.opening();
          if (leading === undefined || ends.aborted) return;
          await settled(leading, ends);
          continue;
        }
        if (ends.aborted) throw this.refusal();
        by ??= this.now() + longestWaitMs;
        const trusted =
          passage.run === true || passage.leads === true
            ? this.trustedUntil()
            : undefined;
        if (this.opensAt > Math.min(by, trusted ?? by)) {
          const refusal = this.refusal();
          if (passage.run === true && this.sparing.getStore() === undefined)
            this.missed ??= refusal;
          throw refusal;
        }
        this.say(left);
        await this.clock.sleep(left, ends);
      }
    };
  }

  private opening(): Promise<void> | undefined {
    if (!this.opened) {
      this.opened = true;
      const leading = this.first()?.finally(() => {
        if (this.leading === leading) this.leading = undefined;
      });
      this.leading = leading;
    }
    return this.leading;
  }

  private say(left: number): void {
    if (this.said) return;
    this.said = true;
    this.logger.info(
      `Marfa limits how many requests this connector sends, so it waits ${seconds(left)} and goes on; it waits the same way each time it meets the limit, and says so once a run`,
    );
  }

  private now(): number {
    return this.clock.now().getTime();
  }
}

function seconds(ms: number): string {
  return describeDuration(Math.ceil(ms / 1000) * 1000);
}
