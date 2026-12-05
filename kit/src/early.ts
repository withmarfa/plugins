import type {
  Connector,
  SettingsDeclaration,
  SettingValues,
} from "./define.js";
import type { Logger } from "./log.js";
import { describe } from "./run.js";
import type { Clock } from "./runtime.js";

export const answerMs = 10_000;

function ended(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const end = (): void => {
      reject(signal.reason as Error);
    };
    if (signal.aborted) end();
    else signal.addEventListener("abort", end, { once: true });
  });
}

// When a connector's `changed` may start the scheduled run before its interval.
export class Early {
  private waitMs: number;
  private idleAt: number | undefined;
  private failing = false;

  constructor(
    private readonly lookMs: number,
    private readonly intervalMs: number,
    private readonly logger: Logger,
    private readonly clock: Clock,
    private readonly limitMs = answerMs,
  ) {
    this.waitMs = lookMs;
  }

  // Told of each scheduled run that succeeded, and whether `changed` started
  // it. A run on its interval that moved nothing restarts a wait under way, so
  // a `changed` that is always true ends at one run an interval.
  ran(moved: boolean, early: boolean): void {
    if (moved) {
      this.rest();
      return;
    }
    if (!early && this.idleAt === undefined) return;
    this.idleAt = this.clock.now().getTime();
    this.waitMs = Math.min(this.waitMs * 2, this.intervalMs);
  }

  private rest(): void {
    this.waitMs = this.lookMs;
    this.idleAt = undefined;
  }

  // Whether the scheduled run starts now.
  async asks<E extends SettingsDeclaration>(
    connector: Connector<E>,
    env: SettingValues<E>,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (connector.changed === undefined) return false;
    const { logger } = this;
    const limit = AbortSignal.any([signal, AbortSignal.timeout(this.limitMs)]);
    let answer: boolean;
    try {
      // Raced, since a check that ignores its signal would hold up every look
      // and the schedule behind it.
      answer = await Promise.race([
        connector.changed({
          env,
          signal: limit,
          log: {
            info: (message) => {
              logger.info(message);
            },
            warn: (message) => {
              logger.warn(message);
            },
          },
        }),
        ended(limit),
      ]);
    } catch (error) {
      if (signal.aborted) return false;
      if (!this.failing) {
        logger.warn(
          `the connector could not say whether its vendor changed, so its runs keep to their schedule until it can: ${describe(error)}`,
        );
      }
      this.failing = true;
      return false;
    }
    if (this.failing) {
      logger.info("the connector can say again whether its vendor changed");
    }
    this.failing = false;
    if (!answer) {
      this.rest();
      return false;
    }
    return (
      this.idleAt === undefined ||
      this.clock.now().getTime() - this.idleAt >= this.waitMs
    );
  }
}
