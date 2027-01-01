import { existsSync, mkdirSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readIfThere, writeWhole } from "./files.js";
import type { Home } from "./home.js";
import { takeLock } from "./lock.js";
import { messageOf } from "./message.js";
import type { Publisher } from "./proof.js";
import { shellQuoted } from "./service.js";
import type { Tool } from "./tool.js";
import {
  checkedToday,
  compareVersions,
  dailyChecksOff,
  fetchVouched,
  newestRelease,
  ProofMissing,
  refuse,
  UpdateRefused,
  UpdateWaits,
  wait,
  type VouchedSource,
} from "./update.js";

// Everything a fork changes to install its own build of the bridge.
export const appleBridge: {
  repository: string;
  publisher: Publisher;
  team: string;
  identifier: string;
  macOS: string;
} = {
  repository: "withmarfa/apple-bridge",
  publisher: { repositoryId: "1484586675", ownerId: "271266828" },
  team: "JCVH9W76MS",
  identifier: "so.marfa.apple-bridge",
  macOS: "27",
};

const appName = "Marfa Apple Bridge.app";

export function bridgeArchiveName(version: string): string {
  return `marfa-apple-bridge-${version}.zip`;
}

export const bridgeExits = {
  unsupported: 69,
  putBack: 76,
  refused: 77,
} as const;

export class BridgeRefused extends UpdateRefused {
  override name = "BridgeRefused";

  constructor(
    message: string,
    readonly exit: number,
  ) {
    super(message);
  }
}

export function bridgeExit(error: UpdateRefused): number {
  if (error instanceof BridgeRefused) return error.exit;
  return error instanceof UpdateWaits ? 1 : bridgeExits.refused;
}

const ours = `identifier "${appleBridge.identifier}" and anchor apple generic and certificate leaf[subject.OU] = "${appleBridge.team}"`;
// The two fields mark a Developer ID certificate and the authority that issues it.
const released = `${ours} and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13]`;

const askMs = 20_000;
const checkMs = 2 * 60_000;
// From docs/command-line.md in withmarfa/apple-bridge: an update that goes wrong can take 2 minutes and 40 seconds.
const installMs = 4 * 60_000;
const removeMs = 2 * 60_000;

interface State {
  checked?: number;
  newest?: string;
  error?: string;
  // The release whose `install` was started and is not known to have ended.
  unfinished?: string;
}

// Apps read it in `status --json`: a field is added, never renamed or dropped.
export interface BridgeReport {
  version: string | null;
  path: string;
  // `null` when the signature could not be checked.
  signed_by_withmarfa: boolean | null;
  // As the bridge's own `status --json` names it, or `null` for a copy that has none.
  service: string | null;
  running: boolean | null;
  newest: string | null;
  update_error: string | null;
}

export interface BridgeInstalled {
  release: string;
  newest: string;
  updated: boolean;
}

export interface BridgeMac {
  home: Home;
  platform: NodeJS.Platform;
  // The password database's home, as the bridge finds it, not `HOME`.
  accountHome: string;
  uid: number;
  tool: Tool;
  source?: Omit<VouchedSource, "repository" | "signal">;
}

interface Copy {
  version: string | undefined;
  ours: boolean | undefined;
}

export class AppleBridge {
  readonly app: string;
  readonly program: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly mac: BridgeMac) {
    this.app = join(
      mac.accountHome,
      "Library",
      "Application Support",
      "WithMarfa",
      "Apple Bridge",
      appName,
    );
    this.program = programIn(this.app);
    this.env = {
      HOME: mac.accountHome,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    };
  }

  get present(): boolean {
    return this.mac.platform === "darwin" && existsSync(this.app);
  }

  get uninstallCommand(): string {
    return `${shellQuoted(this.program)} uninstall`;
  }

  async report(): Promise<BridgeReport | null> {
    if (!this.present) return null;
    const copy = await this.copy();
    const state = this.state();
    return {
      version: copy.version ?? null,
      path: this.app,
      signed_by_withmarfa: copy.ours ?? null,
      ...(await this.service(copy)),
      newest: state.newest ?? null,
      update_error: state.error ?? null,
    };
  }

  async install(): Promise<BridgeInstalled> {
    await this.assertSupported();
    return this.locked(() => this.recorded(false));
  }

  async daily(
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
    now = Date.now(),
  ): Promise<void> {
    if (!this.present || dailyChecksOff(this.mac.home.root, env)) return;
    if (checkedToday(this.state().checked ?? Number.NaN, now)) return;
    if ((await this.copy()).ours === false) return;
    await this.locked(async () => {
      const checked = (): void => {
        this.keep({ checked: now });
      };
      try {
        await this.recorded(true, signal);
        checked();
      } catch (error) {
        // Another try would download the same release to refuse it again.
        if (!signal.aborted && !(error instanceof UpdateWaits)) checked();
        throw error;
      }
    });
  }

  // What the bridge's own `uninstall` said, or `undefined` when there is no copy.
  async remove(): Promise<string | undefined> {
    await this.assertSupported();
    if (!this.present) return undefined;
    return this.locked(async () => {
      this.assertOurs(await this.copy());
      const ran = await this.mac.tool(this.program, ["uninstall"], {
        env: this.env,
        timeoutMs: removeMs,
        detached: true,
      });
      if (ran.code !== 0)
        throw new UpdateWaits(
          `The Apple bridge was not removed. ${ran.err || exited(ran.code)}`,
        );
      rmSync(this.mac.home.bridgeState, { force: true });
      return ran.err;
    });
  }

  private async assertSupported(): Promise<void> {
    const needs = `The Apple bridge needs a Mac with macOS ${appleBridge.macOS} or later`;
    if (this.mac.platform !== "darwin")
      throw new BridgeRefused(
        `${needs}, and this system is ${this.mac.platform}.`,
        bridgeExits.unsupported,
      );
    const version = await this.macOS();
    if (compareVersions(version, appleBridge.macOS) < 0)
      throw new BridgeRefused(
        `${needs}, and this Mac runs ${version}.`,
        bridgeExits.unsupported,
      );
  }

  private async macOS(): Promise<string> {
    const ran = await this.ask("/usr/bin/sw_vers", ["-productVersion"]);
    const version = ran.out.trim();
    if (!systemVersion.test(version))
      throw wait(
        `Could not tell which macOS this Mac runs: ${ran.err || version}.`,
      );
    return version;
  }

  private ask(file: string, args: string[], signal?: AbortSignal) {
    return this.mac.tool(file, args, {
      env: this.env,
      timeoutMs: askMs,
      signal,
    });
  }

  private async plist(
    app: string,
    key: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const ran = await this.ask(
      "/usr/bin/plutil",
      ["-extract", key, "raw", "-o", "-", join(app, "Contents", "Info.plist")],
      signal,
    );
    return ran.code === 0 ? ran.out.trim() : undefined;
  }

  private async copy(): Promise<Copy> {
    const version = await this.plist(this.app, "CFBundleShortVersionString");
    // Without its resources, so a damaged copy of ours is still ours to update.
    const signed = await this.ask("/usr/bin/codesign", [
      "--verify",
      "--ignore-resources",
      `-R=${ours}`,
      this.app,
    ]);
    return {
      version:
        version !== undefined && systemVersion.test(version)
          ? version
          : undefined,
      ours: signed.code === undefined ? undefined : signed.code === 0,
    };
  }

  private assertOurs(copy: Copy): void {
    if (copy.ours === undefined)
      throw wait(`The signature of ${this.app} could not be checked.`);
    if (!copy.ours)
      throw new BridgeRefused(
        `The Apple bridge at ${this.app} is not one that WithMarfa's team signed, so it was left alone. To change or remove it, use what installed it.`,
        bridgeExits.refused,
      );
  }

  private async service(
    copy: Copy,
  ): Promise<Pick<BridgeReport, "service" | "running">> {
    if (copy.ours === true) {
      const ran = await this.ask(this.program, ["status", "--json"]);
      try {
        const { service, running } = JSON.parse(ran.out) as {
          service?: unknown;
          running?: unknown;
        };
        if (typeof service === "string" && typeof running === "boolean")
          return { service, running };
      } catch {
        // Bridges up to 0.0.7 have no `status --json`.
      }
    }
    const job = await this.ask("/bin/launchctl", [
      "print",
      `gui/${String(this.mac.uid)}/so.marfa.apple-bridge`,
    ]);
    return {
      service: null,
      running:
        job.code === undefined
          ? null
          : job.code === 0 &&
            job.out.includes(this.program) &&
            /^\s*pid = \d+$/m.test(job.out),
    };
  }

  private state(): State {
    try {
      return JSON.parse(
        readIfThere(this.mac.home.bridgeState) ?? "{}",
      ) as State;
    } catch {
      return {};
    }
  }

  private keep(change: { [Key in keyof State]: State[Key] | undefined }): void {
    writeWhole(
      this.mac.home.bridgeState,
      `${JSON.stringify({ ...this.state(), ...change })}\n`,
      0o600,
    );
  }

  private async locked<T>(work: () => Promise<T>): Promise<T> {
    const taken = takeLock(this.mac.home.bridgeLock);
    if (!("lock" in taken))
      throw wait(
        `Another command${taken.holder === undefined ? "" : `, process ${String(taken.holder)},`} is installing or removing the Apple bridge. Try again once it has finished.`,
      );
    try {
      return await work();
    } finally {
      taken.lock.release();
    }
  }

  private async recorded(
    onlyUpdate: boolean,
    signal?: AbortSignal,
  ): Promise<BridgeInstalled> {
    try {
      const installed = await this.installNewest(onlyUpdate, signal);
      this.keep({ error: undefined });
      return installed;
    } catch (error) {
      const known =
        error instanceof UpdateRefused ? error : wait(`${messageOf(error)}.`);
      if (signal?.aborted !== true)
        try {
          this.keep({ error: known.message });
        } catch {
          // The record only explains; the install has already failed.
        }
      throw known;
    } finally {
      try {
        this.clearStage();
      } catch {
        // The next install clears it before it unpacks.
      }
    }
  }

  private clearStage(): void {
    rmSync(this.mac.home.bridgeStage, { recursive: true, force: true });
  }

  private async installNewest(
    onlyUpdate: boolean,
    signal: AbortSignal | undefined,
  ): Promise<BridgeInstalled> {
    const before = this.present ? await this.copy() : undefined;
    if (before !== undefined) this.assertOurs(before);
    const source: VouchedSource = {
      ...this.mac.source,
      repository: appleBridge.repository,
      ...(signal === undefined ? {} : { signal }),
    };
    const release = await newestRelease(source);
    const newest = release.version;
    this.keep({ newest });
    if (before?.version !== undefined) {
      const newer = compareVersions(newest, before.version);
      if (newer < 0 || (newer === 0 && this.state().unfinished !== newest))
        return { release: before.version, newest, updated: false };
    }
    const name = bridgeArchiveName(newest);
    let bytes: Buffer;
    try {
      bytes = await fetchVouched(source, release, appleBridge.publisher, name);
    } catch (error) {
      if (!(error instanceof ProofMissing)) throw error;
      throw new BridgeRefused(
        `There is no release of the Apple bridge to install yet: the newest, ${newest}, holds no proof of who built it. Nothing was changed.`,
        1,
      );
    }
    const app = await this.unpack(name, bytes, signal);
    await this.assertRelease(app, newest, signal);
    if (signal?.aborted === true) throw refuse("The update was stopped.");
    if (onlyUpdate && !this.present)
      throw refuse("The Apple bridge was removed during its update.");
    this.keep({ unfinished: newest });
    // Not stopped with the host: the bridge could be left stopped halfway through its own swap.
    const ran = await this.mac.tool(programIn(app), ["install"], {
      env: this.env,
      timeoutMs: installMs,
      detached: true,
    });
    const said = ran.err || exited(ran.code);
    if (ran.code === 0 || ran.code === 3 || ran.code === 4)
      this.keep({ unfinished: undefined });
    if (ran.code === 3)
      throw new BridgeRefused(
        `The Apple bridge ${newest} refused to install itself. ${said}`,
        bridgeExits.refused,
      );
    if (ran.code === 4)
      throw new BridgeRefused(
        `The Apple bridge ${newest} did not start, so the previous version is back. ${said} The daily check tries this release again in a day; to try it now, run \`marfa-connector-host bridge install\`.`,
        bridgeExits.putBack,
      );
    if (ran.code !== 0)
      throw new UpdateWaits(
        `The Apple bridge ${newest} did not finish installing. ${said} To finish, run \`marfa-connector-host bridge install\`.`,
      );
    const after = (await this.copy()).version;
    if (after === undefined)
      throw new UpdateWaits(
        `The Apple bridge ${newest} said that it was installed, but ${this.app} names no version.`,
      );
    return { release: after, newest, updated: after !== before?.version };
  }

  private async unpack(
    name: string,
    bytes: Buffer,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const stage = this.mac.home.bridgeStage;
    this.clearStage();
    mkdirSync(stage, { recursive: true, mode: 0o700 });
    const archive = join(stage, name);
    await writeFile(archive, bytes);
    const unpacked = join(stage, "unpacked");
    const ran = await this.mac.tool(
      "/usr/bin/ditto",
      ["-x", "-k", archive, unpacked],
      { env: this.env, timeoutMs: checkMs, signal },
    );
    if (ran.code !== 0)
      throw wait(`Could not unpack ${name}: ${ran.err || exited(ran.code)}`);
    return join(unpacked, appName);
  }

  private async assertRelease(
    app: string,
    release: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const what = `The Apple bridge ${release}`;
    const signed = await this.mac.tool(
      "/usr/bin/codesign",
      ["--verify", "--strict", `-R=${released}`, app],
      { env: this.env, timeoutMs: checkMs, signal },
    );
    if (signed.code === undefined)
      throw wait(`${what}'s signature could not be checked. ${signed.err}`);
    if (signed.code !== 0)
      throw refuse(
        `${what} is not an app that WithMarfa's team signed, so it was refused: ${signed.err}.`,
      );
    const version = await this.plist(app, "CFBundleShortVersionString", signal);
    if (version !== release)
      throw refuse(
        `${what} says that it is version ${version ?? "unknown"}, so it was refused.`,
      );
    const needs = await this.plist(app, "LSMinimumSystemVersion", signal);
    if (needs === undefined || !systemVersion.test(needs))
      throw refuse(
        `${what} does not say which macOS it needs, so it was refused.`,
      );
    const runs = await this.macOS();
    if (compareVersions(runs, needs) < 0)
      throw new BridgeRefused(
        `${what} needs macOS ${needs} or later, and this Mac runs ${runs}. Nothing was changed.`,
        bridgeExits.unsupported,
      );
  }
}

const systemVersion = /^\d+(\.\d+){0,2}$/;

function programIn(app: string): string {
  return join(app, "Contents", "MacOS", "apple-bridge");
}

function exited(code: number | undefined): string {
  return code === undefined
    ? "It did not finish."
    : `It exited with ${String(code)}.`;
}

function standing(report: BridgeReport): string {
  switch (report.service) {
    case "turnedOffInLoginItems":
      return "turned off in System Settings > General > Login Items";
    case "anotherProgram":
      return "another program runs as its service";
    case "off":
      return report.running === true ? "off, but still running" : "off";
    default:
      if (report.running === null) return "could not tell whether it runs";
      if (report.running) return "running";
      return report.service === "on" ? "on, but not running" : "not running";
  }
}

export function bridgeLines(report: BridgeReport): string[] {
  const { version, newest } = report;
  return [
    `Apple bridge: ${version ?? "unknown version"}, ${standing(report)}`,
    ...(report.signed_by_withmarfa === false
      ? ["  WithMarfa's team did not sign it, so this host leaves it alone."]
      : []),
    ...(version !== null &&
    newest !== null &&
    compareVersions(version, newest) > 0
      ? [`  It is newer than the newest release, ${newest}, so it stays.`]
      : []),
    ...(report.update_error === null
      ? []
      : [`  Last update check: ${report.update_error}`]),
  ];
}

export function installedLines(
  done: BridgeInstalled,
  report: BridgeReport | null,
  program: string,
): string[] {
  const off =
    report?.service === "off" ||
    (report?.service === null && report.running !== true);
  return [
    done.updated
      ? `The Apple bridge ${done.release} is installed.`
      : compareVersions(done.release, done.newest) > 0
        ? `The Apple bridge here, ${done.release}, is newer than the newest release, ${done.newest}, so it stays.`
        : `The Apple bridge is already the newest release, ${done.release}.`,
    ...(off
      ? [
          `It is off. To turn it on, run:`,
          `  ${shellQuoted(program)} service on`,
        ]
      : report === null
        ? []
        : [`It is ${standing(report)}.`]),
  ];
}
