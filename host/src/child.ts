import { realpathSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { portVariable } from "@withmarfa/apple-bridge/port";
import { startConnector } from "./launch.js";
import type { CappedLog } from "./log.js";
import { permissionFlags } from "./permission-flags.js";
import type { Mode } from "./sandbox.js";
import type { MachineReach } from "./this-machine.js";

export function childArguments(file: string, everyMinutes: number): string[] {
  return [
    ...permissionFlags(file),
    file,
    "--every",
    `${String(everyMinutes)}m`,
  ];
}

// The signal that wakes a connector for a run now. Not `SIGUSR1`: under the
// permission model Node creates no listener for it, so it never arrives.
export const wakeSignal = "SIGUSR2";

const passed = ["PATH", "HOME", "TZ", "LANG"];

export function childEnvironment(
  host: NodeJS.ProcessEnv,
  origin: string,
  key: string,
  bridge?: number,
): Record<string, string> {
  const env: Record<string, string> = {
    MARFA_API_URL: origin,
    MARFA_API_KEY: key,
    ...(bridge !== undefined && { [portVariable]: String(bridge) }),
  };
  // Telemetry settings pass only when the host itself was told where to send them.
  const telemetry = (host["OTEL_EXPORTER_OTLP_ENDPOINT"] ?? "") !== "";
  for (const [name, value] of Object.entries(host)) {
    if (value === undefined) continue;
    if (
      passed.includes(name) ||
      name.startsWith("LC_") ||
      (telemetry &&
        (name.startsWith("OTEL_") || name.startsWith("MARFA_OTEL_")))
    )
      env[name] = value;
  }
  return env;
}

export interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface Child {
  readonly pid: number | undefined;
  readonly launch?: string;
  readonly sandboxed?: boolean;
  signal(signal: NodeJS.Signals): void;
  readonly exited: Promise<Exit>;
  // The error the connector's kit ended with, or a system error's code. What else it wrote can name this machine or change each time, so only its log has it.
  lastError(): string | undefined;
}

export type Spawn = (
  plugin: string,
  file: string,
  env: Record<string, string>,
  everyMinutes: number,
  mode?: Mode,
  reach?: MachineReach,
) => Child;

// As the kit's `Logger` writes a line.
const kitLine =
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z (info|warn|error) (.*)/;

export function spawnConnector(
  execPath: string,
  logOf: (plugin: string) => CappedLog,
): Spawn {
  return (plugin, file, env, everyMinutes, mode, reach) => {
    // The permission model compares real paths, so a link in the folder's
    // path would refuse the file it names.
    const real = realpathSync(file);
    const args = childArguments(real, everyMinutes);
    const node = realpathSync(execPath);
    const log = logOf(plugin);
    const write = (chunk: Buffer | string): void => {
      try {
        log.append(chunk);
      } catch {
        // A log that cannot be written stops nothing.
      }
    };
    const { child, launch } = startConnector(
      { node, file: real, args, env, ...(reach !== undefined && { reach }) },
      mode ?? "plain",
    );
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let last: string | undefined;
    const read = (line: string): void => {
      const [, level, message] = kitLine.exec(line) ?? [];
      if (level === "error") last = message;
      // The kit went on after the error before it.
      else if (level === "info") last = undefined;
    };
    child.stdout?.on("data", write);
    child.stderr?.on("data", (chunk: Buffer) => {
      write(chunk);
      const lines = (pending + decoder.write(chunk)).split("\n");
      pending = (lines.pop() ?? "").slice(0, 4096);
      lines.forEach(read);
    });
    const exited = new Promise<Exit>((done) => {
      child.once("error", (error: NodeJS.ErrnoException) => {
        write(`${error.message}\n`);
        last = error.code;
        done({ code: null, signal: null });
      });
      child.once("close", (code, signal) => {
        read(pending);
        done({ code, signal });
      });
    });
    return {
      pid: child.pid,
      ...(mode !== undefined && { launch, sandboxed: mode === "on" }),
      signal: (name) => {
        if (child.exitCode === null && child.signalCode === null)
          child.kill(name);
      },
      exited,
      lastError: () => last,
    };
  };
}
