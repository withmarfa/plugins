import {
  existsSync,
  mkdirSync,
  readFileSync,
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
import { alive, holder, takeLock, type Lock } from "./lock.js";
import { CappedLog, hostLog } from "./log.js";
import { hostApi, redeem } from "./marfa.js";
import {
  ServiceRefused,
  updateExit,
  writeServiceRecord,
  type Owned,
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
  newestRelease,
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

const runEndsMs = 75_000;

export interface FolderWait {
  monotonic?: () => number;
  ms?: number;
  alive?: (pid: number) => boolean;
}

function ownService(owned: Owned): Service | undefined {
  return owned.kind === "service" ? owned.service : undefined;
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

// `run` frees the lock before its process exits, and launchd's `bootout` answers before then too, so the folder is the caller's only once `stopping`, the run that held it, has exited.
async function folderLock(
  home: Home,
  wait: FolderWait,
  then: string,
  stopping: number | undefined,
): Promise<Lock> {
  const now = wait.monotonic ?? (() => performance.now());
  const living = wait.alive ?? alive;
  const until = now() + (wait.ms ?? runEndsMs);
  for (;;) {
    const taken = takeLock(home.lock);
    if ("lock" in taken) {
      if (stopping === undefined || !living(stopping)) return taken.lock;
      taken.lock.release();
    }
    const pid = "lock" in taken ? stopping : taken.holder;
    if (now() > until)
      throw new Refused(
        `Stop the running host first: marfa-connector-host run${pid === undefined ? "" : `, process ${String(pid)},`} still uses ${home.root}. Once it has stopped, run ${then}.`,
      );
    await new Promise((done) => setTimeout(done, 200));
  }
}

function stopService(service: Service, then: string): void {
  try {
    service.stop();
  } catch (error) {
    if (error instanceof ServiceRefused)
      throw new ServiceRefused(`${error.message} ${then}`);
    throw error;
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

export interface InstallTarget {
  // The service the folder holds now, which `install` stops and, when the new install is not the same service, removes.
  owned: Owned;
  service?: { service: Service; program: Program };
}

// Redeeming ends the old key and gives the new one only in its answer, so redeem only once this process holds the folder's lock with the service stopped: a failure before then leaves the link unused.
export async function install(
  home: Home,
  link: string,
  io: Io,
  target: InstallTarget,
  send: typeof fetch = fetch,
  wait: FolderWait = {},
): Promise<void> {
  const { origin, code } = parseLink(link);
  const next = target.service;
  next?.service.check();
  const old = ownService(target.owned);
  const running = ownRun(home, old);
  const stopped =
    old !== undefined && (running !== undefined || existsSync(old.file));
  if (stopped) stopService(old, "The link was not used.");
  const made = mkdirSync(home.root, { recursive: true, mode: 0o700 });
  let lock: Lock | undefined;
  let redeemed: Awaited<ReturnType<typeof redeem>>;
  try {
    lock = await folderLock(
      home,
      wait,
      "marfa-connector-host install again with the same link, which was not used",
      running,
    );
    redeemed = await redeem(origin, code, send);
  } catch (error) {
    lock?.release();
    unmake(home.root, made);
    if (stopped)
      try {
        old.start();
      } catch (again) {
        io.err(again instanceof Error ? again.message : String(again));
      }
    throw error;
  }
  const replaced =
    old !== undefined &&
    (old.label !== next?.service.label || old.file !== next.service.file);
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
    if (replaced) old.remove();
    writeServiceRecord(
      home,
      next === undefined
        ? "none"
        : { label: next.service.label, file: next.service.file },
    );
  } finally {
    lock.release();
  }
  io.out(`Linked as "${redeemed.host.name}" to ${origin}.`);
  io.out(`Files: ${home.root}`);
  if (replaced && stopped)
    io.out(`Removed the service ${old.label}: ${old.file}`);
  if (next === undefined) {
    io.out(
      "No service was installed. Run `marfa-connector-host run` to run the connectors Marfa assigns to this host.",
    );
    return;
  }
  const notes = next.service.install(next.program);
  io.out(
    `The host runs as the service ${next.service.label}: ${next.service.file}`,
  );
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
  service: {
    installed: boolean;
    file: string | null;
    label: string | null;
  } | null;
  running: boolean;
  pid: number | null;
  polled_at: string | null;
  poll_error: string | null;
}

function readState(
  home: Home,
  owned: Owned,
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
  const service = ownService(owned);
  const installed = service !== undefined && existsSync(service.file);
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
        owned.kind === "unsupported"
          ? null
          : {
              installed,
              file: installed ? service.file : null,
              label: service?.label ?? null,
            },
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
  owned: Owned,
  moduleUrl: string = import.meta.url,
): void {
  io.out(JSON.stringify(readState(home, owned, moduleUrl).report));
}

function serviceLine(owned: Owned, installed: boolean): string | undefined {
  switch (owned.kind) {
    case "service":
      return `Service: ${owned.service.label}, ${installed ? owned.service.file : "not installed"}`;
    case "none":
      return "Service: none, installed with --no-service";
    case "unrecorded":
      return "Service: none recorded in this folder";
    case "unsupported":
      return undefined;
  }
}

export function status(
  home: Home,
  io: Io,
  owned: Owned,
  moduleUrl: string = import.meta.url,
): void {
  const { report, current } = readState(home, owned, moduleUrl);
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
  const line = serviceLine(owned, report.service?.installed === true);
  if (line !== undefined) io.out(line);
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

// Said before the plan when `uninstall` touches no service.
export function serviceNote(owned: Owned, root: string): string | undefined {
  switch (owned.kind) {
    case "none":
      return "This host was installed with --no-service, so no service is stopped or removed.";
    case "unrecorded":
      return `No service is recorded in ${root}, so no service is stopped or removed.`;
    default:
      return undefined;
  }
}

export function uninstallPlan(
  home: Home,
  owned: Owned,
  userHome = homedir(),
): string[] {
  const command = commandLink(userHome);
  const service = ownService(owned);
  return [
    ...(service !== undefined && existsSync(service.file)
      ? [`the service ${service.label}, ${service.file}`]
      : []),
    ...(linkInside(command, home.root) ? [`the command, ${command}`] : []),
    ...(existsSync(home.root)
      ? [
          `the host's folder, with its key, its connectors' keys, their code and the logs: ${home.root}`,
        ]
      : []),
  ];
}

export async function uninstall(
  home: Home,
  owned: Owned,
  wait: FolderWait = {},
  userHome = homedir(),
): Promise<void> {
  const service = ownService(owned);
  const running = ownRun(home, service);
  if (service !== undefined) stopService(service, "Nothing was removed.");
  const command = commandLink(userHome);
  if (existsSync(home.root)) {
    const lock = await folderLock(
      home,
      wait,
      "marfa-connector-host uninstall again",
      running,
    );
    try {
      service?.remove();
      if (linkInside(command, home.root)) rmSync(command);
      rmSync(home.root, { recursive: true, force: true });
    } finally {
      lock.release();
    }
    return;
  }
  service?.remove();
  if (linkInside(command, home.root)) rmSync(command);
}
