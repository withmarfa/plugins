import { spawn } from "node:child_process";

export interface Ran {
  // `undefined` when it could not start, was ended by a signal or ran past its time.
  code: number | undefined;
  out: string;
  err: string;
}

export interface ToolOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  // In a session of its own, so launchd does not end it with the host.
  detached?: boolean;
}

export type Tool = (
  file: string,
  args: string[],
  options: ToolOptions,
) => Promise<Ran>;

export const runTool: Tool = (file, args, options) =>
  new Promise((done) => {
    const child = spawn(file, args, {
      env: options.env,
      detached: options.detached === true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      out += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      err += text;
    });
    const end = (why: string): void => {
      child.kill("SIGKILL");
      // A process it started can hold the pipes open after it.
      child.stdout.destroy();
      child.stderr.destroy();
      finish(undefined, why);
    };
    const stop = (): void => {
      end("It was stopped.");
    };
    const timer = setTimeout(() => {
      end(
        `It did not finish within ${String(options.timeoutMs / 1000)} seconds.`,
      );
    }, options.timeoutMs);
    const finish = (code: number | undefined, why?: string): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
      done({
        code,
        out,
        err: [err.trim(), why].filter((part) => part).join(" "),
      });
    };
    child.on("error", (error) => {
      finish(undefined, error.message);
    });
    child.on("close", (code, signal) => {
      finish(
        code ?? undefined,
        signal === null ? undefined : `It was ended by ${signal}.`,
      );
    });
    options.signal?.addEventListener("abort", stop, { once: true });
    if (options.signal?.aborted === true) stop();
  });
