import { realpathSync } from "node:fs";
import { inputPaths, takeInputs, type Inputs } from "./inputs.js";
import type { Log } from "./log.js";
import { probeOperatingSystem, type ProbeReport } from "./probe.js";

export const sandboxWarning =
  "This connector is running without the operating-system sandbox, because it could not be started on this machine. It still has the host's usual limits.";

export type Mode = "on" | "off";

/** How one start runs. */
export interface Decision {
  mode: Mode;
  /** What the sandbox is given, while the mode is `on`. */
  inputs?: Inputs;
}

/** What a decision asks of this machine, which a test plays. */
export interface Machine {
  inputPaths(node: string): Promise<string[]>;
  probe(node: string): Promise<ProbeReport>;
}

export class ConnectorSandbox {
  private pending: Promise<Decision> | undefined;
  /** Why the last decision was `off`. */
  private reason: string | undefined;

  constructor(
    private readonly node: string,
    private readonly log: Log,
    private readonly machine: Machine = {
      inputPaths,
      probe: probeOperatingSystem,
    },
  ) {}

  /**
   * Probes for each start and keeps no answer, since what the sandbox needs
   * from the machine can change either way. Starts at one time share a probe.
   */
  decide(): Promise<Decision> {
    this.pending ??= this.probe().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async probe(): Promise<Decision> {
    try {
      const node = realpathSync(this.node);
      // Taken before the probe, so a change during it is seen later.
      const inputs = takeInputs(await this.machine.inputPaths(node));
      const report = await this.machine.probe(node);
      if (report.mode === "on") {
        this.say(undefined);
        return { mode: "on", inputs };
      }
      this.say(report.reason ?? "the probe gave no reason");
    } catch (error) {
      this.say(error instanceof Error ? error.message : String(error));
    }
    return { mode: "off" };
  }

  /** Logs a reason once for as long as it stays, whatever process ID or
   *  other number it holds. */
  private say(reason: string | undefined): void {
    const before = this.reason;
    this.reason = reason;
    if (reason?.replace(/\d+/g, "") === before?.replace(/\d+/g, "")) return;
    this.log(
      reason === undefined
        ? "connectors start in the operating-system sandbox again"
        : `connectors start without the operating-system sandbox, under the host's usual limits: ${reason}`,
    );
  }
}
