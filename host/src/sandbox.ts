import { publishProblems, type Published } from "./prepare-state.js";
import { sandboxMode } from "./probe.js";
import { sandboxWarning } from "./sandbox-problems.js";

/** What a start reads once the probe has finished. */
export interface SandboxChoice {
  decided(): "on" | "off" | undefined;
}

export interface PublishRequest {
  plugin: string;
  key: string;
  readOnlyTypes: readonly string[];
  registrationId: string | null;
}

/**
 * Probes once, then publishes `host.sandbox` before a start. The decision
 * stays for every later start: a connector that fails is tried again the
 * same way.
 */
export class ConnectorSandbox implements SandboxChoice {
  private decision: "on" | "off" | undefined;

  constructor(
    private readonly options: {
      node: string;
      origin: string;
      send?: typeof fetch;
    },
  ) {}

  async mode(): Promise<"on" | "off"> {
    if (this.decision !== undefined) return this.decision;
    try {
      this.decision = await sandboxMode(this.options.node);
    } catch {
      this.decision = "off";
    }
    return this.decision;
  }

  decided(): "on" | "off" | undefined {
    return this.decision;
  }

  publish(input: PublishRequest): Promise<Published> {
    return publishProblems({
      origin: this.options.origin,
      key: input.key,
      plugin: input.plugin,
      readOnlyTypes: input.readOnlyTypes,
      registrationId: input.registrationId,
      warning: this.decision === "off" ? sandboxWarning : undefined,
      ...(this.options.send !== undefined && { send: this.options.send }),
    });
  }
}
