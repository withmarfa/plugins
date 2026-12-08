import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { spawnConnector } from "./child.js";
import { ConnectorSandbox, sandboxWarning } from "./sandbox.js";
import { CodeStore, type Transport } from "./code.js";
import { readIfThere, writeSecret, writeWhole } from "./files.js";
import type { Home } from "./home.js";
import { parseLink } from "./link.js";
import { holder, takeLock, type Lock } from "./lock.js";
import { CappedLog, hostLog } from "./log.js";
import { hostApi, redeem } from "./marfa.js";
import { folderUsers, listProcesses, type ListProcesses } from "./processes.js";
import {
  runEndsMs,
  ServiceRefused,
  shellQuoted,
  updateExit,
  type Program,
  type Service,
} from "./service.js";
import { Supervisor, type HostStatus } from "./supervisor.js";
import {
  compareVersions,
  currentPointsElsewhere,
  dailyUpdate,
  dayMs,
  hostPlatform,
  installedVersion,
  liveStages,
  newestRelease,
  updateLockName,
  updatesOff,
  type ReleaseSource,
  type UpdateOutcome,
} from "./update.js";

export interface HostFile {
  origin: string;
  id: string;
  name: string;
}

export function readHost(home: Home): HostFile | undefined {
  const text = readIfThere(home.hostJson);
  if (text === undefined) return undefined;
  const parsed = JSON.parse(text) as Partial<HostFile>;
  if (
    typeof parsed.origin !== "string" ||
    typeof parsed.id !== "string" ||
    typeof parsed.name !== "string"
  )
    throw new Error(`${home.hostJson} is not a host's file`);
  return { origin: parsed.origin, id: parsed.id, name: parsed.name };
}

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

export class Refused extends Error {
  override name = "Refused";
}

export interface FolderWait {
  monotonic?: () => number;
  ms?: number;
}

// Refused when a `run` that a stopped service would not stop holds the folder: it would keep the old key or write into a removed folder.
export function ownRun(
  home: Home,
  service: Service | undefined,
): number | undefined {
  const pid = holder(home.lock);
  if (pid !== undefined && service?.pid() !== pid)
    throw new Refused(
      `Stop the running host first: marfa-connector-host run, process ${String(pid)}, uses ${home.root}.`,
    );
  return pid;
}

async function folderLock(
  home: Home,
  wait: FolderWait,
  then: string,
): Promise<Lock> {
  const now = wait.monotonic ?? (() => performance.now());
  const until = now() + (wait.ms ?? runEndsMs);
  for (;;) {
    const taken = takeLock(home.lock);
    if ("lock" in taken) return taken.lock;
    if (now() > until)
      throw new Refused(
        `Stop the running host first: marfa-connector-host run${taken.holder === undefined ? "" : `, process ${String(taken.holder)},`} still uses ${home.root}. Once it has stopped, run ${then}.`,
      );
    await new Promise((done) => setTimeout(done, 200));
  }
}

function unmake(root: string, made: string | undefined): void {
  if (made === undefined) return;
  for (let folder = root; ; folder = dirname(folder)) {
    try {
      rmdirSync(folder);
    } catch {
      return;
    }
    if (folder === made || dirname(folder) === folder) return;
  }
}

function sayStopping(
  service: Service | undefined,
  out: ((line: string) => void) | undefined,
): void {
  if (service?.pid() !== undefined)
    out?.(
      "Stopping the service. This can take up to 70 seconds while the host stops its connectors.",
    );
}

function stopService(
  service: Service | undefined,
  out: ((line: string) => void) | undefined,
): boolean {
  if (service === undefined) return false;
  sayStopping(service, out);
  return service.stop();
}

function stopFor(service: Service | undefined, io: Io): boolean {
  try {
    return stopService(service, io.out);
  } catch (error) {
    if (error instanceof ServiceRefused)
      throw new ServiceRefused(`${error.message} The link was not used.`);
    throw error;
  }
}

// Redeeming ends the old key and gives the new one only in its answer, so redeem only once this process holds the folder's lock with the service stopped: a failure before then leaves the link unused.
export async function install(
  home: Home,
  link: string,
  io: Io,
  service: { service: Service; program: Program } | undefined,
  send: typeof fetch = fetch,
  wait: FolderWait = {},
): Promise<void> {
  const { origin, code } = parseLink(link);
  service?.service.check();
  ownRun(home, service?.service);
  const stopped = stopFor(service?.service, io);
  const made = mkdirSync(home.root, { recursive: true, mode: 0o700 });
  let lock: Lock | undefined;
  let redeemed: Awaited<ReturnType<typeof redeem>>;
  try {
    lock = await folderLock(
      home,
      wait,
      "marfa-connector-host install again with the same link, which was not used",
    );
    redeemed = await redeem(origin, code, send);
  } catch (error) {
    lock?.release();
    unmake(home.root, made);
    if (stopped)
      try {
        service?.service.start();
      } catch (again) {
        io.err(again instanceof Error ? again.message : String(again));
      }
    throw error;
  }
  try {
    const keepUpdatesOff = updatesOff(home.root);
    rmSync(home.connectors, { recursive: true, force: true });
    writeSecret(home.hostKey, redeemed.key);
    const record: HostFile & { updates?: false } = {
      origin,
      id: redeemed.host.id,
      name: redeemed.host.name,
    };
    if (keepUpdatesOff) record.updates = false;
    writeWhole(home.hostJson, `${JSON.stringify(record, null, 2)}\n`);
  } finally {
    lock.release();
  }
  io.out(`Linked as "${redeemed.host.name}" to ${origin}.`);
  io.out(`Files: ${home.root}`);
  if (service === undefined) {
    io.out(
      "No service was installed. Run `marfa-connector-host run` to run the connectors Marfa assigns to this host.",
    );
    return;
  }
  const notes = service.service.install(service.program);
  io.out(`The host runs as a service: ${service.service.file}`);
  for (const line of notes) io.out(line);
}

export interface RunOptions {
  home: Home;
  env: NodeJS.ProcessEnv;
  execPath: string;
  echo?: (line: string) => void;
  stopped: Promise<void>;
  transport?: Transport;
  send?: typeof fetch;
  // Fetches a release; Marfa is asked with `send`.
  fetch?: typeof fetch;
  tickMs?: number;
  version?: string;
  maintain?: (version: string, signal: AbortSignal) => Promise<UpdateOutcome>;
  checkEveryMs?: number;
}

export async function run(options: RunOptions): Promise<number> {
  const { home } = options;
  const host = readHost(home);
  const key = readIfThere(home.hostKey)?.trim();
  if (host === undefined || key === undefined || key === "")
    throw new Refused(
      `This host is not linked yet. Run: marfa-connector-host install '<link>'`,
    );
  const version =
    options.version ?? installedVersion(home.root, import.meta.url);
  // The lock names the release this process runs, so no update prunes it.
  const taken = takeLock(home.lock, Date.now, version);
  if (!("lock" in taken))
    throw new Refused(
      `Another marfa-connector-host run${taken.holder === undefined ? "" : `, process ${String(taken.holder)},`} already uses ${home.root}.`,
    );
  const { lock } = taken;
  const log = hostLog(new CappedLog(home.hostLog), options.echo);
  const logs = new Map<string, CappedLog>();
  const sandbox = new ConnectorSandbox(options.execPath, log);
  const supervisor = new Supervisor({
    api: hostApi(host.origin, key, options.send),
    code: new CodeStore(home, options.transport),
    home,
    sandbox,
    spawn: spawnConnector(options.execPath, (plugin) => {
      let file = logs.get(plugin);
      if (file === undefined) {
        file = new CappedLog(home.pluginLog(plugin));
        logs.set(plugin, file);
      }
      return file;
    }),
    log,
    origin: host.origin,
    env: options.env,
  });
  const asked = { stop: false };
  void options.stopped.then(() => {
    asked.stop = true;
  });
  let written = "";
  const writeStatus = (): void => {
    const text = `${JSON.stringify(supervisor.status(), null, 2)}\n`;
    if (text === written) return;
    written = text;
    try {
      writeWhole(home.status, text, 0o600);
    } catch {
      // Status is a convenience, and stops nothing.
    }
  };
  log(
    `running as "${host.name}" for ${host.origin}, process ${String(process.pid)}`,
  );
  const maintain =
    options.maintain ??
    ((running: string, signal: AbortSignal) => {
      const request = {
        root: home.root,
        version: running,
        platform: hostPlatform() ?? `${process.platform}-${process.arch}`,
        env: options.env,
        signal,
      };
      return dailyUpdate(
        options.fetch === undefined
          ? request
          : { ...request, fetch: options.fetch },
      );
    });
  // The check runs beside the loop, which keeps supervising while it
  // downloads; one at a time, stopped when the host stops.
  const checks = new AbortController();
  void options.stopped.then(() => {
    checks.abort();
  });
  let checking: Promise<void> | undefined;
  let updatedTo: string | undefined;
  let nextCheck = performance.now();
  try {
    while (!asked.stop) {
      if (
        version !== undefined &&
        (updatedTo !== undefined || currentPointsElsewhere(home.root, version))
      ) {
        log(
          `${updatedTo === undefined ? "current names another version" : `updated to ${updatedTo}`}, so this one is stopping for it`,
        );
        await supervisor.stop();
        return updateExit;
      }
      if (
        version !== undefined &&
        checking === undefined &&
        performance.now() >= nextCheck
      ) {
        nextCheck = performance.now() + (options.checkEveryMs ?? dayMs);
        checking = maintain(version, checks.signal)
          .then(
            (outcome) => {
              if (outcome.kind === "updated") updatedTo = outcome.version;
            },
            (error: unknown) => {
              if (!checks.signal.aborted)
                log(
                  `could not check for an update: ${error instanceof Error ? error.message : String(error)}`,
                );
            },
          )
          .finally(() => {
            checking = undefined;
          });
      }
      if ((await supervisor.step()) === "unlinked") {
        writeStatus();
        return 0;
      }
      writeStatus();
      await Promise.race([
        options.stopped,
        new Promise((done) => setTimeout(done, options.tickMs ?? 1000)),
      ]);
    }
    log("stopping every connector");
    await supervisor.stop();
    log("stopped");
    return 0;
  } finally {
    checks.abort();
    await checking;
    rmSync(home.status, { force: true });
    lock.release();
  }
}

export function setUpdates(home: Home, on: boolean, io: Io): void {
  const text = readIfThere(home.hostJson);
  if (text === undefined || readHost(home) === undefined)
    throw new Refused(
      `This host is not linked yet. Run: marfa-connector-host install '<link>'`,
    );
  const record = JSON.parse(text) as Record<string, unknown>;
  record["updates"] = on;
  writeWhole(home.hostJson, `${JSON.stringify(record, null, 2)}\n`);
  io.out(
    on
      ? "The daily update check is on."
      : "The daily update check is off. `marfa-connector-host update` still installs a newer release.",
  );
}

function connectorLines(status: HostStatus): string[] {
  if (status.connectors.length === 0)
    return ["No connector is assigned to this host."];
  return status.connectors.flatMap((one) => [
    `${one.plugin} ${one.version}: ${one.state === "running" ? `running${one.pid === undefined ? "" : ` as process ${String(one.pid)}`} since ${one.since ?? "now"}` : one.detail}`,
    ...(typeof one.everyMinutes === "number"
      ? [`  runs every ${String(one.everyMinutes)} minutes`]
      : []),
    ...(one.state === "running" && one.sandboxed === false
      ? [sandboxWarning]
      : []),
    ...(one.lastExit === undefined ? [] : [`  last exit: ${one.lastExit}`]),
    ...(one.nextStart === undefined ? [] : [`  next start: ${one.nextStart}`]),
  ]);
}

// Apps read this: a field is added, never renamed or dropped.
export interface StatusReport {
  linked: boolean;
  name: string | null;
  id: string | null;
  origin: string | null;
  release: string | null;
  files: string;
  daily_updates: boolean;
  service: { installed: boolean; file: string | null } | null;
  running: boolean;
  pid: number | null;
  polled_at: string | null;
  poll_error: string | null;
}

function readState(
  home: Home,
  service: Service | undefined,
  moduleUrl: string,
): { report: StatusReport; current: HostStatus | undefined } {
  const host = readHost(home);
  const pid = holder(home.lock);
  const text = readIfThere(home.status);
  // `run` leaves `status.json` behind when it is killed, and holds the lock before it first writes one.
  const current =
    pid === undefined || text === undefined
      ? undefined
      : (JSON.parse(text) as HostStatus);
  const installed = service?.installed() ?? false;
  return {
    current,
    report: {
      linked: host !== undefined,
      name: host?.name ?? null,
      id: host?.id ?? null,
      origin: host?.origin ?? null,
      release: installedVersion(home.root, moduleUrl) ?? null,
      files: home.root,
      daily_updates: !updatesOff(home.root),
      service:
        service === undefined
          ? null
          : { installed, file: installed ? service.file : null },
      running: current !== undefined,
      pid: current === undefined ? null : (pid ?? null),
      polled_at: current?.polledAt ?? null,
      poll_error: current?.pollError ?? null,
    },
  };
}

export function statusJson(
  home: Home,
  io: Io,
  service: Service | undefined,
  moduleUrl: string = import.meta.url,
): void {
  io.out(JSON.stringify(readState(home, service, moduleUrl).report));
}

export function status(
  home: Home,
  io: Io,
  service: Service | undefined,
  moduleUrl: string = import.meta.url,
): void {
  const { report, current } = readState(home, service, moduleUrl);
  if (!report.linked) {
    io.out(
      `This host is not linked. Run: marfa-connector-host install '<link>'`,
    );
    return;
  }
  io.out(
    `Host "${String(report.name)}" (${String(report.id)}) for ${String(report.origin)}`,
  );
  io.out(`Files: ${report.files}`);
  if (report.release !== null) io.out(`Release: ${report.release}`);
  io.out(`Daily update check: ${report.daily_updates ? "on" : "off"}`);
  if (report.service !== null)
    io.out(`Service: ${report.service.file ?? "not installed"}`);
  if (current === undefined) {
    io.out("Not running.");
    return;
  }
  io.out(`Running as process ${String(report.pid)}.`);
  io.out(
    report.poll_error !== null
      ? `Could not reach Marfa: ${report.poll_error}`
      : `Last asked Marfa at ${report.polled_at ?? "not yet"}.`,
  );
  for (const line of connectorLines(current)) io.out(line);
}

export interface UpdateCheckOptions extends ReleaseSource {
  json: boolean;
  moduleUrl?: string;
}

export async function updateCheck(
  home: Home,
  io: Io,
  options: UpdateCheckOptions,
): Promise<void> {
  const release = installedVersion(
    home.root,
    options.moduleUrl ?? import.meta.url,
  );
  const { version: newest } = await newestRelease(options);
  const available =
    release !== undefined && compareVersions(newest, release) > 0;
  if (options.json) {
    io.out(JSON.stringify({ release: release ?? null, newest, available }));
    return;
  }
  io.out(
    release === undefined
      ? `The newest release is ${newest}. This copy is not a release installed in ${home.root}, so it cannot update itself.`
      : available
        ? `Release ${newest} is available, and this host is ${release}. Run \`marfa-connector-host update\` to install it.`
        : `This host is already the newest release, ${release}.`,
  );
}

export function logs(home: Home, plugin: string | undefined, io: Io): void {
  const path = plugin === undefined ? home.hostLog : home.pluginLog(plugin);
  if (!existsSync(path)) {
    io.out(
      plugin === undefined
        ? "The host has written no log yet."
        : `${plugin} has written no log yet.`,
    );
    return;
  }
  io.out(readFileSync(path, "utf8").replace(/\n$/, ""));
}

export function commandLink(userHome: string): string {
  return join(userHome, ".local", "bin", "marfa-connector-host");
}

function linkInside(link: string, root: string): boolean {
  let target: string;
  try {
    target = readlinkSync(link);
  } catch {
    return false;
  }
  const resolved = isAbsolute(target) ? target : resolve(dirname(link), target);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return resolved === root || resolved.startsWith(prefix);
}

function serviceLine(service: Service): string {
  return existsSync(service.file)
    ? `the service, ${service.file}`
    : `the service ${service.name}, whose file is already gone`;
}

export function uninstallPlan(
  home: Home,
  service: Service | undefined,
  userHome = homedir(),
): string[] {
  const command = commandLink(userHome);
  return [
    ...(service?.installed() === true ? [serviceLine(service)] : []),
    ...(linkInside(command, home.root) ? [`the command, ${command}`] : []),
    ...(existsSync(home.root)
      ? [
          `the host's folder, with its key, its connectors' keys, their code and the logs: ${home.root}`,
        ]
      : []),
  ];
}

export function leftAlone(service: Service | undefined): string | undefined {
  const other = service?.other();
  return other === undefined
    ? undefined
    : `Left alone: ${service?.name ?? ""}, ${other}.`;
}

// Refused before anything changes: a job the service manager shows running from the folder, under any name this host reads, or one whose program it does not show.
export function refuseHeldFolder(
  home: Home,
  service: Service | undefined,
): void {
  if (!existsSync(home.root)) return;
  const held = service?.usesFolder();
  if (held !== undefined)
    throw new Refused(
      `Nothing was removed: ${home.root} ${held.certain ? "is" : "may be"} in use by ${held.what}.`,
    );
}

interface Busy {
  by: string;
  then?: string;
}

function folderBusy(home: Home, processes: ListProcesses): Busy | undefined {
  const staging = liveStages(home.root);
  if (staging.length > 0)
    return {
      by: staging
        .map(
          (one) =>
            `an update, process ${String(one.pid)}, staging a release in ${one.path}`,
        )
        .join("; "),
      then: staging
        .map(
          (one) =>
            `If process ${String(one.pid)} is not updating this host, delete ${one.path} and run marfa-connector-host uninstall again.`,
        )
        .join(" "),
    };
  const running = processes();
  if (running === undefined)
    return {
      by: "a process this command could not see, since it could not list them",
    };
  const users = folderUsers(home.root, running);
  if (users.length === 0) return undefined;
  return {
    by: users
      .map((one) => {
        const args =
          one.args.length > 300 ? `${one.args.slice(0, 300)}...` : one.args;
        return `process ${String(one.pid)}, ${args}`;
      })
      .join("; "),
  };
}

function said(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function startedAgain(
  service: Service | undefined,
  stopped: boolean,
  message: string,
): string {
  if (!stopped) return message;
  try {
    service?.start();
    return `${message} The service was started again.`;
  } catch (again) {
    return `${message} ${said(again)}`;
  }
}

function removeAll(
  home: Home,
  service: Service | undefined,
  command: string,
): void {
  const removed: string[] = [];
  if (service !== undefined) {
    const installed = service.installed() ? serviceLine(service) : undefined;
    service.remove();
    if (installed !== undefined) removed.push(installed);
  }
  if (linkInside(command, home.root)) {
    rmSync(command);
    removed.push(`the command, ${command}`);
  }
  try {
    rmSync(home.root, { recursive: true, force: true });
  } catch (error) {
    let left: string;
    try {
      left = readdirSync(home.root).sort().join(", ");
    } catch {
      left = "files this command could not list";
    }
    throw new Refused(
      `The uninstall stopped part way. ${removed.length === 0 ? "" : `Removed: ${removed.join("; ")}. `}${home.root} could not be deleted (${said(error)}), and still holds: ${left}. Once nothing uses it, run: rm -rf ${shellQuoted(home.root)}`,
    );
  }
}

export interface UninstallOptions extends FolderWait {
  processes?: ListProcesses;
  out?: (line: string) => void;
}

export async function uninstall(
  home: Home,
  service: Service | undefined,
  options: UninstallOptions = {},
  userHome = homedir(),
): Promise<void> {
  ownRun(home, service);
  refuseHeldFolder(home, service);
  const command = commandLink(userHome);
  if (!existsSync(home.root)) {
    sayStopping(service, options.out);
    service?.remove();
    if (linkInside(command, home.root)) rmSync(command);
    return;
  }
  const stopped = stopService(service, options.out);
  let lock: Lock;
  try {
    lock = await folderLock(
      home,
      options,
      "marfa-connector-host uninstall again",
    );
  } catch (error) {
    if (error instanceof Refused)
      throw new Refused(startedAgain(service, stopped, error.message));
    throw error;
  }
  try {
    // Held until the folder is gone, so no update places a release in it meanwhile.
    const update = takeLock(join(home.root, updateLockName));
    try {
      const busy =
        "lock" in update
          ? folderBusy(home, options.processes ?? listProcesses)
          : {
              by: `an update${update.holder === undefined ? "" : `, process ${String(update.holder)}`}`,
            };
      if (busy !== undefined)
        throw new Refused(
          startedAgain(
            service,
            stopped,
            `Nothing was removed: ${home.root} is in use by ${busy.by}.${busy.then === undefined ? "" : ` ${busy.then}`}`,
          ),
        );
      removeAll(home, service, command);
    } finally {
      if ("lock" in update) update.lock.release();
    }
  } finally {
    lock.release();
  }
}
