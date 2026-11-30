import { sandboxMode } from "./probe.js";

export const sandboxWarning =
  "This connector is running without the operating-system sandbox, because it could not be started on this machine. It still has the host's usual limits.";

export type Mode = "on" | "off";

/** What a start reads once the probe has finished. */
export interface SandboxChoice {
  decided(): Mode | undefined;
}

export class ConnectorSandbox implements SandboxChoice {
  private decision?: Mode;

  constructor(private readonly node: string) {}

  async mode(): Promise<Mode> {
    try {
      this.decision ??= await sandboxMode(this.node);
    } catch {
      this.decision = "off";
    }
    return this.decision;
  }

  decided(): Mode | undefined {
    return this.decision;
  }
}
