import { realpathSync } from "node:fs";
import { inputPaths, takeInputs, type Inputs } from "./inputs.js";
import type { Log } from "./log.js";
import { probeOperatingSystem } from "./probe.js";
import { SandboxUnavailable } from "./sandbox-plan.js";

export const sandboxWarning =
  "This connector is running without the operating-system sandbox, because it could not be started on this machine. It still has the host's usual limits.";

export type Mode = "on" | "off";

/** How one start runs. While it is `unknown`, the connector is not started. */
export interface Decision {
  mode: Mode | "unknown";
  /** What the sandbox is given, while the mode is `on`. */
  inputs?: Inputs;
}

/** What a decision asks of this machine, which a test plays. */
export interface Machine {
  inputPaths(node: string): Promise<string[]>;
  /** Throws unless the sandbox works. */
  probe(node: string): Promise<void>;
}

export class ConnectorSandbox {
  private pending: Promise<Decision> | undefined;
  /** What was last logged: why the mode was not `on`. */
  private said: string | undefined;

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
      await this.machine.probe(node);
      this.say("on");
      return { mode: "on", inputs };
    } catch (error) {
      const mode = error instanceof SandboxUnavailable ? "off" : "unknown";
      this.say(mode, error instanceof Error ? error.message : String(error));
      return { mode };
    }
  }

  /** Logs a reason once for as long as it stays, whatever process ID or
   *  other number it holds. */
  private say(mode: Decision["mode"], reason?: string): void {
    const before = this.said;
    this.said =
      mode === "on"
        ? undefined
        : `${mode} ${reason?.replace(/\d+/g, "") ?? ""}`;
    if (this.said === before) return;
    this.log(
      mode === "on"
        ? "connectors start in the operating-system sandbox again"
        : `${mode === "off" ? "connectors start without the operating-system sandbox, under the host's usual limits" : "no connector starts until the host can check the operating-system sandbox"}: ${reason ?? ""}`,
    );
  }
}
