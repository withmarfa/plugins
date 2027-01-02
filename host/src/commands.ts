import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { savedPort } from "@withmarfa/apple-bridge/port";
import { bridgeLines, type BridgeReport } from "./bridge.js";
import { spawnConnector } from "./child.js";
import { ConnectorSandbox, sandboxWarning } from "./sandbox.js";
import { CodeStore, type Transport } from "./code.js";
import { readIfThere, writeSecret, writeWhole } from "./files.js";
import { accountHome, type Home } from "./home.js";
import { parseLink } from "./link.js";
import { alive, holder, takeLock, type Lock } from "./lock.js";
import { CappedLog, hostLog } from "./log.js";
import { hostApi, redeem } from "./marfa.js";
import { messageOf } from "./message.js";
import {
  claimRefusal,
  ServiceRefused,
  updateExit,
  writeServiceRecord,
  type Owned,
  type Program,
  type Service,
} from "./service.js";
import { Supervisor, tickMs, type HostStatus } from "./supervisor.js";
import { lookupMs, machinePorts } from "./this-machine.js";
import {
  compareVersions,
  currentPointsElsewhere,
  dailyUpdate,
  dayMs,
  hostPlatform,
  installedVersion,
  newestRelease,
  retryMs,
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

// Apps read it, and `install.sh` exits with it too.
export const linkedExit = 73;

export class AlreadyLinked extends Refused {
  override name = "AlreadyLinked";
}

// `install.sh` reads these files the same way, so change both together.
function linkedHost(home: Home): HostFile | undefined {
  try {
    const host = readHost(home);
    return readIfThere(home.hostKey)?.trim() ? host : undefined;
  } catch {
    return undefined;
  }
}

function refuseLinked(home: Home): void {
  const host = linkedHost(home);
  if (host === undefined) return;
  throw new AlreadyLinked(
    [
      `This host is already linked: "${host.name}" to ${host.origin}. Nothing was changed, and the new link was not used.`,
      "To replace it, which deletes every connector's key and code on this machine, run the same install command with --replace.",
      "To keep it and only update the host, run: marfa-connector-host update",
    ].join("\n"),
  );
}

const runEndsMs = 75_000;

export interface FolderWait {
  monotonic?: () => number;
  ms?: number;
  alive?: (pid: number) => boolean;
}

// The service this folder owns, or `undefined` when it owns none; refused when the host cannot tell.
export function ownService(owned: Owned, then: string): Service | undefined {
  if (owned.kind === "refused")
    throw new ServiceRefused(`${owned.reason} ${then}`);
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
  replace?: boolean;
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
  if (target.replace !== true) refuseLinked(home);
  const unused = "The link was not used.";
  const next = target.service;
  const old = ownService(target.owned, unused);
  const taken =
    next === undefined
      ? undefined
      : claimRefusal(next.service, target.owned, home);
  if (taken !== undefined) throw new ServiceRefused(`${taken} ${unused}`);
  next?.service.check(old?.label === next.service.label);
  const running = ownRun(home, old);
  if (old !== undefined) stopService(old, unused);
  const made = mkdirSync(home.root, { recursive: true, mode: 0o700 });
  let lock: Lock | undefined;
  let redeemed: Awaited<ReturnType<typeof redeem>>;
  try {
    lock = await folderLock(
      home,
      wait,
      `marfa-connector-host install${target.replace === true ? " --replace" : ""} again with the same link, which was not used`,
      running,
    );
    // Again under the lock: another install may have linked the folder since.
    if (target.replace !== true) refuseLinked(home);
    redeemed = await redeem(origin, code, send);
  } catch (error) {
    lock?.release();
    unmake(home.root, made);
    if (old !== undefined && existsSync(old.file))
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
  const recordBefore = readIfThere(home.serviceRecord);
  try {
    const keepUpdatesOff = updatesOff(home.root);
    rmSync(home.connectors, { recursive: true, force: true });
    rmSync(home.instanceId, { force: true });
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
  if (replaced) io.out(`Removed the service ${old.label}: ${old.file}`);
  if (next === undefined) {
    io.out(
      "No service was installed. Run `marfa-connector-host run` to run the connectors Marfa assigns to this host.",
    );
    return;
  }
  let notes: string[];
  try {
    notes = next.service.install(next.program);
  } catch (error) {
    // A record naming a service that never loaded would make the next install stop whatever job holds that label.
    if (replaced) writeServiceRecord(home, "none");
    else if (recordBefore === undefined)
      rmSync(home.serviceRecord, { force: true });
    else writeWhole(home.serviceRecord, recordBefore);
    throw error;
  }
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
  // Updates the Apple bridge, where this Mac has one.
  maintainBridge?: (signal: AbortSignal) => Promise<void>;
  checkEveryMs?: number;
  retryMs?: number;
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
  const account = accountHome();
  // The Apple bridge runs only on macOS.
  const bridgePort = (): number | undefined =>
    process.platform === "darwin" ? savedPort(account).port : undefined;
  const ports = (bridge: number | undefined): Promise<number[]> =>
    machinePorts(
      host.origin,
      bridge,
      options.env,
      AbortSignal.timeout(lookupMs),
    );
  const instanceId = readIfThere(home.instanceId)?.trim();
  const sandbox = new ConnectorSandbox(options.execPath, log, () =>
    ports(bridgePort()),
  );
  const supervisor = new Supervisor({
    api: hostApi(host.origin, key, options.send, {
      id: instanceId === "" ? undefined : instanceId,
      keep: (id) => {
        try {
          writeWhole(home.instanceId, `${id}\n`);
        } catch (error) {
          log(`could not keep the ID of its Marfa (${messageOf(error)})`);
        }
      },
    }),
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
    bridgePort,
    machinePorts: ports,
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
  const ticking = setInterval(() => {
    supervisor.tick();
  }, tickMs);
  try {
    while (!asked.stop) {
      if (lock.lost()) {
        log(`another run took over ${home.root}, so this one is stopping`);
        await supervisor.stop();
        // A service would start any other exit again, and the two would take the folder from each other in turn.
        return 0;
      }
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
        const failed = (what: string) => (error: unknown) => {
          if (checks.signal.aborted) return;
          nextCheck = performance.now() + (options.retryMs ?? retryMs);
          log(
            `could not ${what}: ${error instanceof Error ? error.message : String(error)}`,
          );
        };
        checking = maintain(version, checks.signal)
          .then((outcome) => {
            if (outcome.kind === "updated") updatedTo = outcome.version;
          }, failed("check for an update"))
          .then(async () => {
            // The release this one stops for checks the bridge as it starts.
            if (updatedTo === undefined && !checks.signal.aborted)
              await options.maintainBridge?.(checks.signal);
          })
          .catch(failed("update the Apple bridge"))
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
  } catch (error) {
    log(
      `failed, so it stops every connector and exits for its service to start it again: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    await supervisor.stop();
    return 1;
  } finally {
    clearInterval(ticking);
    checks.abort();
    await checking;
    try {
      if (!lock.lost()) rmSync(home.status, { force: true });
    } catch {
      // `status` reads it only while a live `run` holds the lock.
    }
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
    return status.polledAt === undefined
      ? []
      : ["No connector is assigned to this host."];
  return status.connectors.flatMap((one) => [
    `${one.plugin} ${one.version}: ${one.state === "running" ? `running${one.pid === undefined ? "" : ` as process ${String(one.pid)}`} since ${one.since ?? "now"}` : one.detail}`,
    ...(typeof one.everyMinutes === "number"
      ? [`  runs every ${String(one.everyMinutes)} minutes`]
      : []),
    ...(one.state === "running" && one.sandboxed === false
      ? [sandboxWarning]
      : []),
    ...(one.waiting === undefined ? [] : [`  ${one.waiting}`]),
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
    // Why the host cannot tell which service is its own, or `null`.
    unknown: string | null;
  } | null;
  running: boolean;
  pid: number | null;
  polled_at: string | null;
  poll_error: string | null;
  degraded: {
    reason: string | null;
    connectors: string[];
    sandboxed: boolean;
  } | null;
  update_error: string | null;
  // `null` when this machine has no Apple bridge.
  bridge: BridgeReport | null;
}

// Connectors without the sandbox come first: they have lost more than this machine.
function degradedBy(current: HostStatus | undefined): StatusReport["degraded"] {
  const running = (current?.connectors ?? []).filter(
    (one) => one.state === "running",
  );
  const unsandboxed = running.filter((one) => one.sandboxed === false);
  const weakened =
    unsandboxed.length > 0
      ? unsandboxed
      : running.filter((one) => one.sandboxReason !== undefined);
  if (weakened.length === 0) return null;
  return {
    reason:
      weakened.find((one) => one.sandboxReason !== undefined)?.sandboxReason ??
      null,
    connectors: weakened.map((one) => one.plugin),
    sandboxed: unsandboxed.length === 0,
  };
}

function readState(
  home: Home,
  owned: Owned,
  moduleUrl: string,
  bridge: BridgeReport | null,
): { report: StatusReport; current: HostStatus | undefined } {
  const host = readHost(home);
  const pid = holder(home.lock);
  const text = readIfThere(home.status);
  // `run` leaves `status.json` behind when it is killed, and holds the lock before it first writes one.
  const current =
    pid === undefined || text === undefined
      ? undefined
      : (JSON.parse(text) as HostStatus);
  const service = owned.kind === "service" ? owned.service : undefined;
  const installed = service !== undefined && existsSync(service.file);
  const updateError = readIfThere(home.updateError)?.trim();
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
              unknown: owned.kind === "refused" ? owned.reason : null,
            },
      running: current !== undefined,
      pid: current === undefined ? null : (pid ?? null),
      polled_at: current?.polledAt ?? null,
      poll_error: current?.pollError ?? null,
      degraded: degradedBy(current),
      update_error:
        updateError === undefined || updateError === "" ? null : updateError,
      bridge,
    },
  };
}

export function statusJson(
  home: Home,
  io: Io,
  owned: Owned,
  moduleUrl: string = import.meta.url,
  bridge: BridgeReport | null = null,
): void {
  io.out(JSON.stringify(readState(home, owned, moduleUrl, bridge).report));
}

function serviceLine(owned: Owned, installed: boolean): string | undefined {
  switch (owned.kind) {
    case "service":
      return `Service: ${owned.service.label}, ${installed ? owned.service.file : "not installed"}`;
    case "none":
      return "Service: none, installed with --no-service";
    case "unrecorded":
      return "Service: none recorded in this folder";
    case "refused":
      return `Service: unknown. ${owned.reason}`;
    case "unsupported":
      return undefined;
  }
}

export function status(
  home: Home,
  io: Io,
  owned: Owned,
  moduleUrl: string = import.meta.url,
  bridge: BridgeReport | null = null,
): void {
  const { report, current } = readState(home, owned, moduleUrl, bridge);
  const sayBridge = (): void => {
    if (bridge !== null) for (const line of bridgeLines(bridge)) io.out(line);
  };
  if (!report.linked) {
    io.out(
      `This host is not linked. Run: marfa-connector-host install '<link>'`,
    );
    sayBridge();
    return;
  }
  io.out(
    `Host "${String(report.name)}" (${String(report.id)}) for ${String(report.origin)}`,
  );
  io.out(`Files: ${report.files}`);
  if (report.release !== null) io.out(`Release: ${report.release}`);
  io.out(`Daily update check: ${report.daily_updates ? "on" : "off"}`);
  if (report.update_error !== null)
    io.out(`Last update check: ${report.update_error}`);
  const line = serviceLine(owned, report.service?.installed === true);
  if (line !== undefined) io.out(line);
  sayBridge();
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
  const { degraded } = report;
  if (degraded !== null) {
    const one = degraded.connectors.length === 1;
    const runs = `Degraded: ${degraded.connectors.join(", ")} ${one ? "runs" : "run"}`;
    io.out(
      degraded.sandboxed
        ? `${runs} in the operating-system sandbox, but ${degraded.reason ?? "the sandbox falls short here"}.`
        : `${runs} without the operating-system sandbox${degraded.reason === null ? "" : ` (${degraded.reason})`}.`,
    );
  }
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

// `folders` are the host's folder as named and as resolved: the link may name either.
function linkInside(link: string, ...folders: string[]): boolean {
  let named: string;
  try {
    const target = readlinkSync(link);
    named = isAbsolute(target) ? target : resolve(dirname(link), target);
  } catch {
    return false;
  }
  let real = named;
  try {
    real = realpathSync.native(named);
  } catch {
    // A link into a folder already gone is compared as written.
  }
  return folders.some((folder) => {
    const prefix = folder.endsWith(sep) ? folder : `${folder}${sep}`;
    return [named, real].some(
      (target) => target === folder || target.startsWith(prefix),
    );
  });
}

// The folder itself when `root` is a link to it, so `uninstall` deletes the host's files and not only the link.
function realFolder(home: Home): string | undefined {
  try {
    return realpathSync.native(home.root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const nothingRemoved = "Nothing was removed.";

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
  const service = ownService(owned, nothingRemoved);
  const folder = realFolder(home);
  return [
    ...(service !== undefined && existsSync(service.file)
      ? [`the service ${service.label}, ${service.file}`]
      : []),
    ...(linkInside(command, home.root, folder ?? home.root)
      ? [`the command, ${command}`]
      : []),
    ...(folder === undefined
      ? []
      : [
          `the host's folder, with its key, its connectors' keys, their code and the logs: ${folder}`,
        ]),
  ];
}

export async function uninstall(
  home: Home,
  owned: Owned,
  wait: FolderWait = {},
  userHome = homedir(),
): Promise<void> {
  const service = ownService(owned, nothingRemoved);
  const running = ownRun(home, service);
  if (service !== undefined) stopService(service, nothingRemoved);
  const command = commandLink(userHome);
  const folder = realFolder(home);
  if (folder === undefined) {
    service?.remove();
    if (linkInside(command, home.root)) rmSync(command);
    return;
  }
  const lock = await folderLock(
    home,
    wait,
    "marfa-connector-host uninstall again",
    running,
  );
  try {
    service?.remove();
    if (linkInside(command, home.root, folder)) rmSync(command);
    rmSync(folder, { recursive: true, force: true });
  } finally {
    lock.release();
  }
}
