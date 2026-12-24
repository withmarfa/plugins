import { realpathSync } from "node:fs";
import { inputPaths, takeInputs, type Inputs } from "./inputs.js";
import type { Log } from "./log.js";
import { probeOperatingSystem, type Shortfalls } from "./probe.js";
import { CheckFailed, SandboxUnavailable } from "./sandbox-plan.js";
import type { MachineReach } from "./this-machine.js";

export const sandboxWarning =
  "This connector is running without the operating-system sandbox, because it could not be started on this machine. It still has the host's usual limits.";

export type Mode = "on" | "off";

export interface Decision {
  mode: Mode | "unknown";
  inputs?: Inputs;
  // Why it is not `on`, or how `on` falls short.
  reason?: string;
  // What may leave this machine of why it is `unknown`: a system error's message can name its owner in a path.
  reported?: string;
}

export interface Machine {
  inputPaths(node: string): Promise<string[]>;
  probe(node: string, reach: MachineReach): Promise<Shortfalls>;
}

export class ConnectorSandbox {
  private pending: Promise<Decision> | undefined;
  private said: string | undefined;

  constructor(
    private readonly node: string,
    private readonly log: Log,
    // The ports of this machine a connector may reach, read again for each probe.
    private readonly ports: () => Promise<readonly number[]>,
    private readonly machine: Machine = {
      inputPaths,
      probe: probeOperatingSystem,
    },
  ) {}

  // No answer is kept: what the sandbox needs from the machine can change either way. Starts at one time share a probe.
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
      const { open, lookups } = await this.machine.probe(node, {
        ports: await this.ports(),
      });
      const short = [open, lookups].filter((reason) => reason !== undefined);
      const reason = short.length === 0 ? undefined : short.join("; ");
      this.say("on", reason);
      return {
        mode: "on",
        inputs,
        ...(reason !== undefined && { reason }),
      };
    } catch (error) {
      const mode = error instanceof SandboxUnavailable ? "off" : "unknown";
      const reason = error instanceof Error ? error.message : String(error);
      this.say(mode, reason);
      if (mode === "off") return { mode, reason };
      const { code } = error as NodeJS.ErrnoException;
      const reported = error instanceof CheckFailed ? error.reported : code;
      return { mode, reason, ...(reported !== undefined && { reported }) };
    }
  }

  private say(mode: Decision["mode"], reason?: string): void {
    const before = this.said;
    this.said =
      mode === "on" && reason === undefined
        ? undefined
        : `${mode} ${reason?.replace(/\d+/g, "") ?? ""}`;
    if (this.said === before) return;
    const how = {
      on: "connectors start in the operating-system sandbox, but",
      off: "connectors start without the operating-system sandbox, under the host's usual limits:",
      unknown:
        "no connector starts until the host can check the operating-system sandbox:",
    }[mode];
    this.log(
      this.said === undefined
        ? "connectors start in the operating-system sandbox again"
        : `${how} ${reason ?? ""}`,
    );
  }
}
