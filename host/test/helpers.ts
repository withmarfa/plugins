import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION } from "@withmarfa/client";
import { afterEach } from "vitest";
import { spawnConnector } from "../src/child.js";
import { CodeStore, type Fetched, type Transport } from "../src/code.js";
import { Home } from "../src/home.js";
import { CappedLog } from "../src/log.js";
import type {
  Assigned,
  HostApi,
  Minted,
  Registration,
  SelfAnswer,
  SignInAnswer,
  StartFailure,
} from "../src/marfa.js";
import type { Decision, Mode } from "../src/sandbox.js";
import { pollMs, Supervisor, tickMs } from "../src/supervisor.js";
import type { MachineReach, ThisMachine } from "../src/this-machine.js";

const folders: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

export function scratch(base = tmpdir()): string {
  const folder = mkdtempSync(join(base, "connector-host-"));
  folders.push(folder);
  return folder;
}

export function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

// A connector's code for the tests: it says how it started on standard
// output, then serves until `SIGTERM`, or exits with `exit` after writing
// `error`, each `<at>` replaced by the time, to standard error. `stops-when-woken` is a connector that finds
// itself paused at the run the wake signal starts: it exits 0 then.
// `refused-when-woken` is one that finds its key refused there: it exits 3.
export function connectorCode(
  behavior:
    | { exit: number; error?: string }
    | "serve"
    | "slow-to-listen"
    | "stops-when-woken"
    | "refused-when-woken"
    | "unset-when-woken" = "serve",
): string {
  // A connector built on the kit listens for the wake signal only once it
  // has loaded, and until then the signal ends it.
  const listen =
    behavior === "slow-to-listen"
      ? `setTimeout(() => { process.on("SIGUSR2", () => console.log("WOKEN")); console.log("LISTENING"); }, 500);`
      : behavior === "stops-when-woken"
        ? `process.on("SIGUSR2", () => { console.log("WOKEN"); process.exit(0); });`
        : behavior === "refused-when-woken"
          ? `process.on("SIGUSR2", () => { console.log("WOKEN"); process.exit(3); });`
          : behavior === "unset-when-woken"
            ? `process.on("SIGUSR2", () => { console.log("WOKEN"); process.exit(4); });`
            : `process.on("SIGUSR2", () => console.log("WOKEN"));`;
  const start = `import { createHash } from "node:crypto";
${listen}
process.on("SIGTERM", () => { console.log("TERM"); process.exit(0); });
const env = process.env;
console.log("START " + JSON.stringify({
  // macOS adds this one to every process it starts.
  names: Object.keys(env).filter((name) => name !== "__CF_USER_TEXT_ENCODING").sort(),
  env: Object.fromEntries(Object.entries(env).filter(([name]) => name !== "MARFA_API_KEY")),
  key: createHash("sha256").update(env.MARFA_API_KEY ?? "").digest("hex"),
  args: process.argv.slice(2),
  execArgv: process.execArgv,
}));
`;
  if (
    behavior === "serve" ||
    behavior === "slow-to-listen" ||
    behavior === "stops-when-woken" ||
    behavior === "refused-when-woken" ||
    behavior === "unset-when-woken"
  )
    return `${start}setInterval(() => {}, 60_000);
`;
  return `${start}console.error(${JSON.stringify(behavior.error ?? "<at> error it failed")}.replaceAll("<at>", new Date().toISOString()));
process.exit(${String(behavior.exit)});
`;
}

export class CodeServer {
  readonly files = new Map<string, Buffer>();
  readonly redirects = new Map<string, string>();
  readonly unreachable = new Set<string>();
  readonly asked: string[] = [];
  // Chunks the last answer handed out, so a test can see a fetch was cut.
  handedOut = 0;

  serve(
    name: string,
    text: string,
  ): { url: string; sha256: string; size: number } {
    const url = `https://code.example.com/${name}`;
    const bytes = Buffer.from(text);
    this.files.set(url, bytes);
    return { url, sha256: sha256(bytes), size: bytes.byteLength };
  }

  readonly transport: Transport = (url) => {
    const address = url.toString();
    this.asked.push(address);
    if (this.unreachable.has(address))
      return Promise.reject(
        new TypeError("fetch failed", {
          cause: new Error("getaddrinfo ENOTFOUND code.example.com"),
        }),
      );
    const redirect = this.redirects.get(address);
    const bytes = this.files.get(address);
    let cancelled = false;
    this.handedOut = 0;
    const answer = (status: number, location: string | null): Fetched => ({
      status,
      location,
      body:
        bytes === undefined || status !== 200
          ? null
          : (async function* (self: CodeServer) {
              for (let at = 0; at < bytes.byteLength; at += 16) {
                await Promise.resolve();
                if (cancelled) return;
                self.handedOut += 1;
                yield bytes.subarray(at, at + 16);
              }
            })(this),
      discard: () => {
        cancelled = true;
        return Promise.resolve();
      },
    });
    if (redirect !== undefined) return Promise.resolve(answer(302, redirect));
    return Promise.resolve(
      bytes === undefined ? answer(404, null) : answer(200, null),
    );
  };
}

export function assigned(
  plugin: string,
  version: string,
  code: { url: string; sha256: string; size: number } | undefined,
  over: Partial<Assigned> = {},
): Assigned {
  return {
    plugin,
    version,
    fingerprint: sha256(`${plugin}@${version}`),
    connector: {
      source: plugin,
      source_name: plugin,
      kinds: [{ name: "entry", type: `${plugin}.entry`, direction: "in" }],
      runs: { on: "host", every_minutes: 15 },
      ...(code !== undefined && { code }),
    },
    registration_id: null,
    key_minted: false,
    key_id: null,
    sandbox_start_sequence: 0,
    paused: false,
    run_requested_at: null,
    run_every_minutes: 15,
    ...over,
  };
}

export const unanswered = Symbol("unanswered");

export class ScriptedApi implements HostApi {
  connectors: Assigned[] = [];
  answer: SelfAnswer | undefined;
  mintAnswer: Minted | undefined;
  readonly keys: string[] = [];
  readonly reports: StartFailure[] = [];
  readonly sandboxReports: {
    plugin: string;
    keyId: string;
    mode: "on" | "off";
    sequence: number;
  }[] = [];
  sandboxRefused = false;
  polls = 0;
  // The private-hosts value the owner set, a refusal, or no answer until the read is aborted.
  privateHostsAnswer: string | undefined | Error | typeof unanswered =
    undefined;
  readonly privateHostsReads: {
    registration: string;
    key: string;
    setting: string;
  }[] = [];

  // What a held connector's reads answer, or a promise the test settles itself.
  settingsAnswer: string | Error | Promise<string> = "digest-1";
  signIn: SignInAnswer | Error = "token";
  readonly settingsReads: { registration: string; key: string }[] = [];
  signInAsks = 0;

  settingsDigest(
    registration: string,
    key: string,
    signal: AbortSignal,
  ): Promise<string> {
    this.settingsReads.push({ registration, key });
    const answer = this.settingsAnswer;
    signal.throwIfAborted();
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(answer);
  }

  signInAnswer(): Promise<SignInAnswer> {
    this.signInAsks += 1;
    return this.signIn instanceof Error
      ? Promise.reject(this.signIn)
      : Promise.resolve(this.signIn);
  }

  self(): Promise<SelfAnswer> {
    this.polls += 1;
    return Promise.resolve(
      this.answer ?? {
        kind: "ok",
        self: { id: "host-1", name: "Test host", connectors: this.connectors },
      },
    );
  }

  mint(plugin: string): Promise<Minted> {
    if (this.mintAnswer !== undefined) return Promise.resolve(this.mintAnswer);
    const key = `marfa_k1_${plugin}_${String(this.keys.length + 1)}_${sha256(String(Math.random())).slice(0, 24)}`;
    this.keys.push(key);
    return Promise.resolve({
      kind: "ok",
      key,
      keyId: `id-${String(this.keys.length)}`,
    });
  }

  connectorKeyId(key: string): Promise<string> {
    return Promise.resolve(`id-${String(this.keys.indexOf(key) + 1)}`);
  }

  reportSandbox(
    plugin: string,
    keyId: string,
    mode: "on" | "off",
    sequence: number,
    signal?: AbortSignal,
  ): Promise<"accepted" | "conflict"> {
    signal?.throwIfAborted();
    this.sandboxReports.push({ plugin, keyId, mode, sequence });
    return this.sandboxRefused
      ? Promise.reject(new Error("503 unavailable"))
      : Promise.resolve("accepted");
  }

  reportAnswer: "reported" | "key refused" | Error = "reported";
  // What each key registered: the errors told on it, and whether the connector reported its failure itself.
  readonly registered = new Map<
    string,
    { ownFailure: boolean; errors: string[] }
  >();

  reportStartFailure(
    failure: StartFailure,
  ): Promise<"reported" | "known" | "key refused"> {
    if (this.reportAnswer !== "reported")
      return this.reportAnswer instanceof Error
        ? Promise.reject(this.reportAnswer)
        : Promise.resolve(this.reportAnswer);
    const held = this.registered.get(failure.key) ?? {
      ownFailure: false,
      errors: [],
    };
    this.registered.set(failure.key, held);
    if ((failure.ran && held.ownFailure) || held.errors.includes(failure.error))
      return Promise.resolve("known");
    held.errors.push(failure.error);
    this.reports.push(failure);
    return Promise.resolve("reported");
  }

  // What the connectors registered, by the registration's ID.
  readonly registrations = new Map<string, Registration>();
  readonly registrationReads: { id: string; key: string; minted: number }[] =
    [];

  registration(id: string, key: string): Promise<Registration> {
    this.registrationReads.push({ id, key, minted: this.keys.length });
    const held = this.registrations.get(id);
    return held === undefined
      ? Promise.reject(new Error("503 unavailable"))
      : Promise.resolve(held);
  }

  privateHosts(
    registration: string,
    key: string,
    setting: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    this.privateHostsReads.push({ registration, key, setting });
    const answer = this.privateHostsAnswer;
    if (answer === unanswered)
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          reject(new Error("the read timed out"));
        });
      });
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(answer);
  }
}

// The wall and monotonic clocks move together unless the wall clock is set or a Linux machine sleeps.
export class FakeClock {
  at = Date.parse("2026-11-23T09:00:00Z");
  ticks = 1_000_000;
  now = (): number => this.at;
  monotonic = (): number => this.ticks;
  advance(ms: number): void {
    this.at += ms;
    this.ticks += ms;
  }
  set(ms: number): void {
    this.at += ms;
  }
  // No tick of the host's comes while it lasts.
  sleep(ms: number, system: "macOS" | "Linux"): void {
    if (system === "macOS") this.advance(ms);
    else this.set(ms);
  }
}

// With a mode, each connector runs in that mode for real. With a deciding function, each runs outside the sandbox whatever it answers, so the test needs none.
export function supervised(
  env: NodeJS.ProcessEnv = { PATH: process.env["PATH"] },
  decision?: Mode | (() => Promise<Decision>),
  previous?: { home: Home; api: ScriptedApi },
  machine: {
    ports?: (bridge?: number) => readonly number[];
    bridge?: () => number | undefined;
    settingsMs?: number;
    here?: ThisMachine;
  } = {},
) {
  const home = previous?.home ?? new Home(scratch());
  const api = previous?.api ?? new ScriptedApi();
  const server = new CodeServer();
  const clock = new FakeClock();
  const lines: string[] = [];
  const reaches: (MachineReach | undefined)[] = [];
  const modes: (Mode | undefined)[] = [];
  const spawn = spawnConnector(
    process.execPath,
    (plugin) => new CappedLog(home.pluginLog(plugin)),
  );
  const supervisor = new Supervisor({
    api,
    code: new CodeStore(home, server.transport),
    home,
    ...(decision !== undefined && {
      sandbox: {
        decide:
          typeof decision === "function"
            ? decision
            : () => Promise.resolve({ mode: decision }),
      },
    }),
    spawn: (plugin, file, childEnv, everyMinutes, mode, reach) => {
      reaches.push(reach);
      modes.push(mode);
      return spawn(
        plugin,
        file,
        childEnv,
        everyMinutes,
        typeof decision === "function" ? undefined : mode,
        reach,
      );
    },
    log: (line) => lines.push(line),
    origin: "https://marfa.example.com",
    machinePorts: (bridge) =>
      Promise.resolve(machine.ports?.(bridge) ?? [443, 47219]),
    bridgePort: () => machine.bridge?.(),
    ...(machine.settingsMs !== undefined && {
      settingsMs: machine.settingsMs,
    }),
    ...(machine.here !== undefined && { here: machine.here }),
    env,
    now: clock.now,
    monotonic: clock.monotonic,
    stopGraceMs: 5000,
  });
  cleanups.push(() => supervisor.stop());
  const step = async (): Promise<"running" | "unlinked"> => {
    const result = await supervisor.step();
    await supervisor.settled();
    return result;
  };
  const poll = async (): Promise<"running" | "unlinked"> => {
    clock.advance(pollMs);
    return step();
  };
  // Time the computer is awake, which the host's timer ticks through.
  const awake = async (ms: number): Promise<void> => {
    for (let at = 0; at < ms; at += tickMs) {
      clock.advance(tickMs);
      supervisor.tick();
      await step();
    }
  };
  const starts = (plugin: string): StartLine[] =>
    logOf(home, plugin)
      .split("\n")
      .filter((line) => line.startsWith("START "))
      .map((line) => JSON.parse(line.slice(6)) as StartLine);
  // Counted as it is spawned, so a start not yet seen by `starts` still counts.
  const spawned = (plugin: string): number =>
    lines.filter((line) => line.startsWith(`${plugin}: started version`))
      .length;
  return {
    home,
    api,
    server,
    clock,
    lines,
    reaches,
    modes,
    supervisor,
    step,
    poll,
    awake,
    starts,
    spawned,
  };
}

export interface StartLine {
  names: string[];
  env: Record<string, string>;
  key: string;
  args: string[];
  execArgv: string[];
}

export function logOf(home: Home, plugin: string): string {
  try {
    return readFileSync(home.pluginLog(plugin), "utf8");
  } catch {
    return "";
  }
}

export function everyFile(folder: string): string {
  let text = "";
  for (const entry of readdirSync(folder, {
    withFileTypes: true,
    recursive: true,
  })) {
    if (entry.isFile())
      text += readFileSync(join(entry.parentPath, entry.name), "utf8");
  }
  return text;
}

export async function until(
  done: () => boolean | Promise<boolean>,
  said = "the condition never held",
  seconds = 10,
): Promise<void> {
  for (let tries = 0; tries < seconds * 40; tries++) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(said);
}

export function marfaAnswer(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "X-Marfa-Contract": String(CONTRACT_VERSION),
    },
  });
}
