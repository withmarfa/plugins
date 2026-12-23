export interface Clock {
  now(): Date;
  // Milliseconds that a change to the time of day never moves.
  steady(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

// Counts by whichever clock ran further: the time of day can be set back, and
// the process's own time can stand still while the machine sleeps.
export function stopwatch(clock: Clock): () => number {
  const at = clock.now().getTime();
  const from = clock.steady();
  return () => Math.max(clock.now().getTime() - at, clock.steady() - from);
}

export interface Runtime {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  write(line: string): void;
  // Setup alone prints; the log's `write` otherwise.
  print?(text: string): void;
  readonly clock: Clock;
  readonly requestTimeoutMs: number;
  readonly random: () => number;
  onStop(listener: () => void): void;
  onWake(listener: () => void): void;
}

// A timer can stand still while the machine sleeps, so the time is read again
// this often. One set for longer than 2 ** 31 - 1 fires after a millisecond
// (Node 26).
const rereadMs = 10_000;

export const systemClock: Clock = {
  now: () => new Date(),
  steady: () => performance.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      const slept = stopwatch(systemClock);
      let timer: NodeJS.Timeout | undefined;
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const wait = (): void => {
        const left = ms - slept();
        if (left <= 0) {
          done();
          return;
        }
        timer = setTimeout(wait, Math.min(left, rereadMs));
      };
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener("abort", done, { once: true });
      wait();
    }),
};

export function nodeRuntime(): Runtime {
  return {
    argv: process.argv.slice(2),
    env: process.env,
    write: (line) => {
      process.stderr.write(`${line}\n`);
    },
    print: (text) => {
      process.stdout.write(`${text}\n`);
    },
    clock: systemClock,
    requestTimeoutMs: 60_000,
    random: Math.random,
    onStop: (listener) => {
      let called = false;
      const once = (): void => {
        if (called) return;
        called = true;
        listener();
      };
      process.once("SIGTERM", once);
      process.once("SIGINT", once);
    },
    onWake: (listener) => {
      // Not SIGUSR1: under the permission model Node never delivers it (Node
      // 26).
      try {
        process.on("SIGUSR2", listener);
      } catch {
        return;
      }
    },
  };
}
