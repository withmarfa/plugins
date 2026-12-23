import type { Passage } from "./gate.js";
import type { Logger } from "./log.js";
import { causeOf, limited, type Cause, type Marfa } from "./marfa.js";
import { describe } from "./run.js";
import { Stopped } from "./rows.js";
import type { Clock } from "./runtime.js";

// The instance's window, which each answer names and which may be any length,
// sets the rest. A renewal is asked a third of it apart, start to start, and
// each is given a twelfth of it to answer. A run is trusted for five sixths of
// it from the last ask that landed, and its signal aborts then; every call the
// run makes to Marfa, its report apart, and every vendor call handed the signal
// is ended by it. A request already received may still land inside the sixth
// left before the hold lapses. One renewal that times out leaves the next asked
// at two thirds of the window, well inside the trust; two in a row fence a run.
const renewalShare = 3;
const timeoutShare = 12;
const trustShare = 5 / 6;

// The server's default window, assumed until an answer names the real one.
const defaultTtlMs = 180_000;

// What a failed renewal says about the connector itself, which no run mends:
// its key or registration is gone, or its address cannot be used.
export type Ended = "key" | "registration" | "address";

const unrenewed = "the hold went unrenewed too long, so this run stops";

export class Hold {
  private fence = new AbortController();
  private holding = false;
  private renewedAt = 0;
  private renewing: Promise<Ended | undefined> | undefined;
  private ttlMs = defaultTtlMs;
  private rearm = new AbortController();
  private lapse: NodeJS.Timeout | undefined;
  private failedBecause: Cause | undefined;
  private fencedFor: string | undefined;

  constructor(
    private readonly marfa: Marfa,
    private readonly connectorId: string,
    readonly process: string,
    private readonly logger: Logger,
    private readonly clock: Clock,
  ) {}

  get signal(): AbortSignal {
    return this.fence.signal;
  }

  async take(): Promise<{ held: true } | { held: false; until: string }> {
    const { answer, asked } = await this.ask({});
    if (answer.elsewhere) return { held: false, until: answer.until };
    this.holding = true;
    if (this.fence.signal.aborted) {
      this.fence = new AbortController();
      this.fencedFor = undefined;
    }
    this.trusted(asked, answer.ttlMs);
    return { held: true };
  }

  // `ended` ends a renewal that waits for Marfa's limit, and never one already
  // sent, which could land after the hold is released.
  renew(ended?: AbortSignal): Promise<Ended | undefined> {
    this.renewing ??= this.renewed(ended).finally(() => {
      this.renewing = undefined;
    });
    return this.renewing;
  }

  // As Marfa's limit ends, ahead of the requests that can spend the next one.
  renewFirst(ended?: AbortSignal): Promise<Ended | undefined> | undefined {
    if (!this.holding || this.fence.signal.aborted) return undefined;
    const age = this.clock.now().getTime() - this.renewedAt;
    return this.renewing === undefined && age <= this.renewEvery / 2
      ? undefined
      : this.renew(ended);
  }

  // Time since the last renewal landed, not a count of failures, decides when
  // to stop.
  private async renewed(ended?: AbortSignal): Promise<Ended | undefined> {
    if (!this.holding || this.fence.signal.aborted) return undefined;
    let answer;
    let asked;
    try {
      ({ answer, asked } = await this.ask({
        leads: true,
        ...(ended !== undefined && { ended }),
      }));
    } catch (error) {
      if (ended?.aborted === true && limited(error)) return undefined;
      this.logger.warn(`the hold could not be renewed: ${describe(error)}`);
      const cause = causeOf(error);
      this.failedBecause = cause;
      this.check();
      return cause === "key" || cause === "registration" || cause === "address"
        ? cause
        : undefined;
    }
    if (answer.elsewhere) {
      this.stop(
        `another process holds this connector until ${answer.until}, so this one stops`,
      );
      this.holding = false;
      return undefined;
    }
    // Another process may have run and written meanwhile.
    if (!answer.renewed) {
      this.stop("the hold lapsed before it was renewed, so this run stops");
      return undefined;
    }
    this.trusted(asked, answer.ttlMs);
    return undefined;
  }

  get fencedBy(): "marfa" | undefined {
    return this.fencedFor === unrenewed && this.failedBecause === "marfa"
      ? "marfa"
      : undefined;
  }

  get lastRenewed(): number {
    return this.renewedAt;
  }

  get trustedUntil(): number | undefined {
    return this.holding && !this.fence.signal.aborted
      ? this.renewedAt + this.ttlMs * trustShare
      : undefined;
  }

  get renewEvery(): number {
    return this.ttlMs / renewalShare;
  }

  get rearmed(): AbortSignal {
    return this.rearm.signal;
  }

  private trusted(asked: number, ttlMs: number): void {
    this.renewedAt = asked;
    this.failedBecause = undefined;
    const before = this.ttlMs;
    this.ttlMs = ttlMs;
    if (ttlMs < before) {
      this.rearm.abort();
      this.rearm = new AbortController();
    }
    clearTimeout(this.lapse);
    // By the process's own timer, which a renewal moves, so the run's signal
    // aborts when the trust runs out even while a call is in flight.
    this.lapse = setTimeout(
      () => {
        this.stop(unrenewed);
      },
      Math.max(0, asked + ttlMs * trustShare - this.clock.now().getTime()),
    );
    this.lapse.unref();
  }

  check(): boolean {
    if (
      this.holding &&
      this.clock.now().getTime() - this.renewedAt > this.ttlMs * trustShare
    ) {
      this.stop(unrenewed);
    }
    return this.fence.signal.aborted;
  }

  abandon(): void {
    clearTimeout(this.lapse);
    this.holding = false;
  }

  async release(): Promise<void> {
    clearTimeout(this.lapse);
    if (!this.holding) return;
    this.holding = false;
    // One already sent would take the hold again if it landed after this.
    await this.renewing;
    clearTimeout(this.lapse);
    try {
      await this.marfa.release(this.connectorId, this.process);
    } catch (error) {
      // A registration that is gone took its hold with it.
      if (causeOf(error) === "registration") return;
      this.logger.warn(`the hold could not be released: ${describe(error)}`);
    }
  }

  // `asked` is when the request that Marfa answered was sent, whatever it
  // waited before that.
  private async ask(passage: Passage) {
    let asked = this.clock.now().getTime();
    const answer = await this.marfa.hold(this.connectorId, this.process, {
      ...passage,
      limitMs: Math.floor(this.ttlMs / timeoutShare),
      sent: () => {
        asked = this.clock.now().getTime();
      },
    });
    return { answer, asked };
  }

  private stop(why: string): void {
    if (this.fence.signal.aborted || !this.holding) return;
    this.fencedFor = why;
    this.logger.warn(why);
    this.fence.abort(new Stopped());
  }
}
