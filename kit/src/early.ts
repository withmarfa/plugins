import { accessTokenOf } from "./access-token.js";
import type { SettingsDeclaration } from "./define.js";
import { keepSecret, type Logger } from "./log.js";
import { describe, type RunSetup } from "./run.js";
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
  // Whether `changed` has said true since the last run `ran` was told of.
  private said = false;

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
  // it. A look's run never ends a wait: the next early run would read the
  // vendor again for what that run already carried. A run on its interval
  // restarts a wait under way only while `changed` still says true: one that is
  // always true then ends at one run an interval, and one gone quiet is heard
  // at once however many such runs passed.
  ran(moved: boolean, early: boolean): void {
    const { said } = this;
    this.said = false;
    if (moved) {
      this.waitMs = this.lookMs;
      this.idleAt = undefined;
    } else if (early) {
      this.idleAt = this.clock.now().getTime();
      this.waitMs = Math.min(this.waitMs * 2, this.intervalMs);
    } else if (said && this.idleAt !== undefined) {
      this.idleAt = this.clock.now().getTime();
    }
  }

  // Whether the scheduled run starts now.
  async asks<E extends SettingsDeclaration>(
    setup: Pick<
      RunSetup<E>,
      "connector" | "values" | "signal" | "marfa" | "connectorId"
    >,
  ): Promise<boolean> {
    const { connector, signal } = setup;
    if (connector.changed === undefined) return false;
    const { logger } = this;
    const limit = AbortSignal.any([signal, AbortSignal.timeout(this.limitMs)]);
    let answer: boolean;
    try {
      // Raced, since a check that ignores its signal would hold up every look
      // and the schedule behind it.
      answer = await Promise.race([
        connector.changed({
          env: setup.values,
          signal: limit,
          accessToken: async () => {
            const held = await accessTokenOf(
              setup.marfa,
              setup.connectorId,
              limit,
              () => this.clock.now(),
            );
            keepSecret(logger, held.token);
            return held;
          },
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
    if (!answer) return false;
    this.said = true;
    return (
      this.idleAt === undefined ||
      this.clock.now().getTime() - this.idleAt >= this.waitMs
    );
  }
}
