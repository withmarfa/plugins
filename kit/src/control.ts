import type { Clock } from "./runtime.js";

export const controlReadMs = 10_000;

// A request that arrives while the connector sleeps ends the sleep; any number
// during a run make the sleep after it end at once, so one more run follows and
// never two.
export class Wake {
  private asked = false;
  private napping: AbortController | undefined;

  constructor(private readonly clock: Clock) {}

  request(): void {
    if (this.napping === undefined) this.asked = true;
    else this.napping.abort();
  }

  // A run that starts now answers every request made before it.
  answered(): void {
    this.asked = false;
  }

  async sleep(ms: number, signal: AbortSignal): Promise<boolean> {
    if (this.asked) {
      this.asked = false;
      return true;
    }
    if (signal.aborted) return false;
    const nap = new AbortController();
    this.napping = nap;
    try {
      await this.clock.sleep(ms, AbortSignal.any([signal, nap.signal]));
    } finally {
      this.napping = undefined;
    }
    return nap.signal.aborted;
  }
}
