import { readdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { keySetting } from "@withmarfa/apple-bridge/port";
import {
  childEnvironment,
  wakeSignal,
  type Child,
  type Exit,
  type Spawn,
} from "./child.js";
import { CodeRefused, CodeUnavailable, type CodeStore } from "./code.js";
import { checkWritable, readIfThere, writeSecret } from "./files.js";
import { safePluginName, type Home } from "./home.js";
import type { Log } from "./log.js";
import {
  failureOf,
  type Assigned,
  type Code,
  type HostApi,
  type Minted,
  type Registration,
  type SignInAnswer,
} from "./marfa.js";
import { messageOf } from "./message.js";
import {
  readMintRecord,
  reserveStart,
  writeMintRecord,
  type MintRecord,
} from "./start-sequence.js";
import type { Inputs } from "./inputs.js";
import type { ConnectorSandbox, Mode } from "./sandbox.js";
import {
  lookupMs,
  namesThisMachine,
  type MachineReach,
  type ThisMachine,
} from "./this-machine.js";

const second = 1000;
const minute = 60 * second;

export const pollMs = minute;

export const tickMs = 5 * second;
// A tick this late means the process didn't run, as while the computer sleeps.
const sleptMs = 30 * second;
// A sleeping Mac wakes for a few seconds every few minutes, too briefly for a run.
const awakeMs = minute;

const pollRetryMs = 10 * second;
const longestPollRetryMs = 5 * minute;

const restartMs = 5 * second;
const longestRestartMs = 5 * minute;
const healthyMs = 10 * minute;

// What a held connector was refused can be mended with no change to see, such as a fault of its service.
const settingsRetryMs = 30 * minute;

const codeRetryMs = minute;
const longestCodeRetryMs = 60 * minute;

const uncheckedRetryMs = 5 * second;
const longestUncheckedRetryMs = 5 * minute;

const settingsReadMs = 10 * second;

const fenceCheckMs = minute;
const longestFenceCheckMs = 60 * minute;

// Until the kit listens for the wake signal, the signal ends the process.
const settlingMs = 5 * second;

// A network that comes up can replace the files several times.
const replacedMs = 5 * second;

// The Apple bridge saves a new port before it restarts to listen there.
const bridgeMovedMs = 5 * second;

const replacedAgainMs = minute;
const longestReplacedAgainMs = 15 * minute;
const replacedResetMs = 60 * minute;

export const stopGraceMs = 30 * second;

const reportCap = 2000;

function doubling(first: number, longest: number, count: number): number {
  return Math.min(first * 2 ** Math.max(0, Math.min(count - 1, 20)), longest);
}

function duration(ms: number): string {
  if (ms < minute) return `${String(Math.round(ms / second))} s`;
  return `${String(Math.round(ms / minute))} min`;
}

const exitMeaning: Record<number, string> = {
  1: "it failed",
  2: "its code or command line is wrong",
  3: "Marfa or the kit refused its key",
  4: "a setting is missing or not one it can use",
};

function mintRefusal(refused: Exclude<Minted, { kind: "ok" }>): string {
  switch (refused.kind) {
    case "failed":
      return refused.reason;
    case "unlinked":
      return "Marfa refused this host's key";
    case "unassigned":
      return "Marfa says it is not assigned to this host";
  }
}

function readOnlyTypes(entry: Assigned): string[] {
  return [
    ...new Set(
      entry.connector.kinds
        .filter((kind) => kind.direction === "in")
        .map((kind) => kind.type),
    ),
  ];
}

function because(reason: string | undefined): string {
  return reason === undefined ? "" : `: ${reason}`;
}

function describeExit(exit: Exit): string {
  if (exit.signal !== null) return `was ended by ${exit.signal}`;
  if (exit.code === null) return "could not be started";
  const meaning = exitMeaning[exit.code];
  return `exited ${String(exit.code)}${meaning === undefined ? "" : ` (${meaning})`}`;
}

const shortestEveryMinutes = 5;
const longestEveryMinutes = 1440;
const intervalRefusedDetail =
  "Marfa did not say how often it runs; update Marfa to v0.0.129 or later";

// A Marfa older than v0.0.129 leaves `run_every_minutes` out.
function runInterval(entry: Assigned): number | undefined {
  const every: unknown = entry.run_every_minutes;
  return typeof every === "number" &&
    Number.isInteger(every) &&
    every >= shortestEveryMinutes &&
    every <= longestEveryMinutes
    ? every
    : undefined;
}

const inputsReplacedReason =
  "a system file its sandbox was given has been replaced";
const unassignedReason = "it is no longer assigned to this host";
const bridgeMovedReason = "the Apple bridge's settings name another port";
const fenceReason = "the operating-system sandbox can start again";

function privateHostsSetting(entry: Assigned): string | undefined {
  const name = `${entry.connector.source}_private_hosts`;
  return entry.connector.settings?.some((setting) => setting.name === name)
    ? name
    : undefined;
}

function usesBridge(entry: Assigned): boolean {
  return (
    entry.connector.settings?.some((setting) => setting.name === keySetting) ===
    true
  );
}

type Hold =
  | {
      kind: "definition";
      version: string;
      fingerprint: string;
      sha256: string;
    }
  // Exit 3 after a key minted for an exit 3.
  | {
      kind: "key";
      version: string;
      fingerprint: string;
      keyMinted: boolean;
    }
  | SettingsHold;

// The baseline is what lifted the last hold, or else what is read first once it is held. A change made before that first read waits for `until`.
interface SettingsHold extends ToldBridge {
  kind: "settings";
  version: string;
  until: number;
  // Only a later poll names the registration as it is after the exit, and each poll gives one read.
  readAt: number;
  reading?: boolean;
  settings?: string | undefined;
  signIn?: SignInAnswer | undefined;
  changed?: "settings" | "sign-in";
  readError?: string;
}

interface ToldBridge {
  // The Apple bridge's port it was told, where it uses the bridge.
  bridge?: number | undefined;
  bridgeMovedAt?: number | undefined;
}

// Every wait below is timed on the monotonic clock, which no setting of the
// wall clock moves; the wall clock only dates what `status` shows and tells
// `tick` of a sleep.

interface Running extends ToldBridge {
  child: Child;
  version: string;
  sha256: string;
  everyMinutes: number;
  startedAt: number;
  startedOn: number;
  stopping: boolean;
  pauseWoken: boolean;
  fence?: boolean;
  fenceCheckAt?: number | undefined;
  inputs?: Inputs | undefined;
  replaced?: { inputs: string; since: number } | undefined;
  sandboxReason?: string | undefined;
  // Started before its private hosts were read: its key had no registration yet, or the read failed. A failed read is tried again only once a later poll has answered.
  reachAwaits?: { keyId: string; key: string; failedAt?: number } | undefined;
  reopen?: boolean;
}

interface HeldKey {
  key: string;
  keyId: string | null;
  minted: boolean;
  sequence: number;
  storable: boolean;
}

interface Slot {
  plugin: string;
  entry: Assigned;
  sandboxReport?: {
    keyId: string | null;
    mode: Mode;
    sequence: number;
    credential: string;
    verified: boolean;
    settled: boolean;
    pending?: AbortController;
    attemptedAt?: number;
  };
  reservationFailed?: boolean;
  seenAt: number;
  removed: boolean;
  running?: Running | undefined;
  hold?: Hold | undefined;
  restartAt?: number | undefined;
  // Why the start that `restartAt` tries again did not go through.
  startError?: string | undefined;
  // Exited 0 by itself, as a connector that read a pause does: it starts again only once a later look shows it not paused.
  pausedOn?: number | undefined;
  crashes: number;
  // The version and code it last looked for.
  wanted?: string;
  // The request that ended a wait.
  hurriedFor?: string | undefined;
  lastExit?: (Exit & { on: number }) | undefined;
  // The next start mints, since the last child exited `3` or Marfa refused its key.
  mintFor3: boolean;
  // The key on disk was minted because a child exited `3`.
  mintedFor3: boolean;
  actedRequest?: string | undefined;
  codeFailures: number;
  codeRetryAt?: number | undefined;
  codeError?: string | undefined;
  codeRefusedAt?: number | undefined;
  pruneError?: string | undefined;
  // What the connector last registered, kept from before its key was replaced.
  registration?: Registration;
  fenceChecks: number;
  replacements?: { count: number; at: number };
  unchecked: number;
  uncheckedUntil?: number | undefined;
  uncheckedAt?: number | undefined;
  uncheckedReason?: string | undefined;
  reachError?: string | undefined;
  liftedHold?: SettingsHold | undefined;
  unresolved: Set<string>;
  noCodeVersion?: string | undefined;
  intervalRefused?: string | undefined;
  // The last non-zero exit, until Marfa is told or the connector starts again.
  pending?:
    | (Exit & {
        version: string;
        at: number;
        on: number;
        line: string | undefined;
      })
    | undefined;
  busy: boolean;
  again: boolean;
  work: Promise<void>;
}

function freshSlot(entry: Assigned, seenAt: number): Slot {
  return {
    plugin: entry.plugin,
    entry,
    seenAt,
    removed: false,
    crashes: 0,
    mintFor3: false,
    mintedFor3: false,
    codeFailures: 0,
    fenceChecks: 0,
    unchecked: 0,
    unresolved: new Set(),
    busy: false,
    again: false,
    work: Promise.resolve(),
  };
}

export interface ConnectorStatus {
  plugin: string;
  version: string;
  state: "running" | "stopped";
  detail: string;
  everyMinutes?: number;
  pid?: number;
  launch?: string;
  sandboxed?: boolean;
  sandboxReason?: string;
  // Why the version Marfa asks for does not run yet, while another does.
  waiting?: string;
  since?: string;
  lastExit?: string;
  nextStart?: string;
}

export interface HostStatus {
  pid: number;
  polledAt?: string;
  pollError?: string;
  connectors: ConnectorStatus[];
}

export interface SupervisorOptions {
  api: HostApi;
  code: CodeStore;
  home: Home;
  spawn: Spawn;
  sandbox?: Pick<ConnectorSandbox, "decide">;
  log: Log;
  origin: string;
  env: NodeJS.ProcessEnv;
  // The ports of this machine a sandboxed connector may always reach.
  machinePorts: (bridge: number | undefined) => Promise<readonly number[]>;
  // The port the Apple bridge's own settings name, on a machine it can run on.
  bridgePort: () => number | undefined;
  settingsMs?: number;
  here?: ThisMachine;
  now?: () => number;
  monotonic?: () => number;
  pollMs?: number;
  stopGraceMs?: number;
}

export class Supervisor {
  private readonly slots = new Map<string, Slot>();
  private readonly wall: () => number;
  private readonly now: () => number;
  private readonly pollEvery: number;
  private readonly grace: number;
  private nextPollAt = 0;
  private pollFailures = 0;
  private tickedAt: number | undefined;
  // Set from a sleep until the connectors are woken for it.
  private awakeSince: number | undefined;
  private polledAt: number | undefined;
  private pollError: string | undefined;
  private firstPoll = true;
  private stopping = false;
  private unlinked = false;
  // While another Marfa answers, it refuses every key: nothing starts, and no refusal counts.
  private stranger = false;
  private readonly halt = new AbortController();
  private readonly skipped = new Set<string>();

  constructor(private readonly options: SupervisorOptions) {
    this.wall = options.now ?? Date.now;
    this.now = options.monotonic ?? (() => performance.now());
    this.pollEvery = options.pollMs ?? pollMs;
    this.grace = options.stopGraceMs ?? stopGraceMs;
  }

  private log(line: string): void {
    this.options.log(line);
  }

  // Call every `tickMs` on a timer of its own, since a step can take minutes.
  tick(): void {
    const now = this.now();
    const wall = this.wall();
    const late = wall - (this.tickedAt ?? wall) > sleptMs;
    this.tickedAt = wall;
    // `performance.now()` counts on through a sleep on macOS and stops on Linux
    // (libuv 1.53.0), so only the wall clock shows a sleep on both.
    if (late) {
      this.awakeSince = now;
      return;
    }
    if (this.awakeSince === undefined || now - this.awakeSince < awakeMs)
      return;
    this.awakeSince = undefined;
    this.log(
      "the computer has been awake for a minute since it slept: asking Marfa now and waking every connector",
    );
    for (const slot of this.slots.values()) this.wake(slot, now);
    this.nextPollAt = now;
  }

  async step(): Promise<"running" | "unlinked"> {
    if (this.unlinked) return "unlinked";
    const now = this.now();
    if (now >= this.nextPollAt && !this.stopping) {
      if ((await this.poll()) === "unlinked") return "unlinked";
    }
    for (const slot of this.slots.values()) this.kick(slot);
    return "running";
  }

  async settled(): Promise<void> {
    for (;;) {
      const busy = [...this.slots.values()].filter((slot) => slot.busy);
      if (busy.length === 0) return;
      await Promise.all(busy.map((slot) => slot.work));
    }
  }

  private async poll(): Promise<"ok" | "unlinked"> {
    const answer = await this.options.api.self();
    const now = this.now();
    const wall = this.wall();
    if (answer.kind === "unlinked") {
      await this.unlink();
      return "unlinked";
    }
    if (answer.kind !== "ok") {
      this.pollFailures += 1;
      const wait = doubling(pollRetryMs, longestPollRetryMs, this.pollFailures);
      this.nextPollAt = now + wait;
      this.pollError = answer.reason;
      if (answer.kind === "stranger") this.stranger = true;
      this.log(
        answer.kind === "stranger"
          ? `${answer.reason}. The host keeps every connector's key and code, starts none, and asks again in ${duration(wait)}`
          : `could not ask Marfa what this host runs (${answer.reason}); the connectors keep running, and the host asks again in ${duration(wait)}`,
      );
      return "ok";
    }
    if (this.stranger) this.ownMarfaIsBack();
    this.pollFailures = 0;
    this.pollError = undefined;
    this.polledAt = wall;
    this.nextPollAt = now + this.pollEvery;
    const seen = new Set<string>();
    for (const entry of answer.self.connectors) {
      if (!safePluginName(entry.plugin)) {
        if (!this.skipped.has(entry.plugin))
          this.log(
            `skipping ${JSON.stringify(entry.plugin)}, which is not a plugin's name`,
          );
        this.skipped.add(entry.plugin);
        continue;
      }
      seen.add(entry.plugin);
      const slot = this.slots.get(entry.plugin);
      if (slot === undefined) {
        this.slots.set(entry.plugin, freshSlot(entry, now));
      } else {
        const report = slot.sandboxReport;
        if (report && !report.keyId) report.keyId = entry.key_id;
        if (report?.keyId !== entry.key_id) report?.pending?.abort();
        slot.entry = entry;
        slot.seenAt = now;
        slot.removed = false;
      }
    }
    for (const slot of this.slots.values())
      if (!seen.has(slot.plugin)) {
        slot.removed = true;
        slot.sandboxReport?.pending?.abort();
      }
    if (this.firstPoll) {
      this.firstPoll = false;
      await this.forgetUnassigned(seen);
    }
    return "ok";
  }

  private ownMarfaIsBack(): void {
    this.stranger = false;
    this.log(
      "the Marfa this host is linked to answers again, so its connectors go on with the keys they had",
    );
    for (const slot of this.slots.values()) {
      slot.mintFor3 = false;
      if (slot.hold?.kind === "key") slot.hold = undefined;
      if (slot.pending?.code === 3) slot.pending = undefined;
    }
  }

  private async forgetUnassigned(seen: ReadonlySet<string>): Promise<void> {
    for (const name of await this.kept()) {
      if (seen.has(name)) continue;
      await this.forget(name, unassignedReason);
    }
  }

  private async kept(): Promise<string[]> {
    try {
      return await readdir(this.options.home.connectors);
    } catch {
      return [];
    }
  }

  private async forget(name: string, why: string): Promise<void> {
    try {
      await rm(join(this.options.home.connectors, name), {
        recursive: true,
        force: true,
      });
      this.log(`${name}: deleted its key and code, since ${why}`);
    } catch (error) {
      this.log(
        `${name}: could not delete its key and code (${messageOf(error)}), though ${why}; delete its folder by hand`,
      );
    }
  }

  private async unlink(): Promise<void> {
    this.unlinked = true;
    this.log(
      "Marfa refused this host's key: the host was removed, or linked again on another machine, or this Marfa was put back to a copy from before the host was linked. Its connectors stop, and their keys and code are deleted. To run connectors here again, install with a new link: marfa-connector-host install '<link>' --replace. If Marfa was started on an older copy of its data or with another MARFA_KEY_SALT by mistake, put that right and start this host again instead: it kept its own key",
    );
    await this.stop();
    for (const name of await this.kept())
      await this.forget(name, "Marfa refused this host's key");
    await rmdir(this.options.home.connectors).catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.halt.abort();
    await Promise.all(
      [...this.slots.values()].map((slot) =>
        this.stopChild(slot, "the host is stopping"),
      ),
    );
    await this.settled();
  }

  private kick(slot: Slot): void {
    if (slot.busy) {
      slot.again = true;
      return;
    }
    slot.busy = true;
    slot.work = (async () => {
      try {
        // `kick` sets `again` while `drive` runs.
        const asked = (): boolean => slot.again;
        do {
          slot.again = false;
          await this.drive(slot);
        } while (asked());
      } catch (error) {
        this.putOff(slot, `could not start: ${messageOf(error)}`);
      } finally {
        slot.busy = false;
      }
    })();
  }

  private putOff(slot: Slot, why: string): void {
    slot.crashes += 1;
    const wait = doubling(restartMs, longestRestartMs, slot.crashes);
    slot.restartAt = this.now() + wait;
    slot.startError = why;
    this.log(`${slot.plugin}: ${why}; trying again in ${duration(wait)}`);
  }

  private async reportSandbox(slot: Slot): Promise<void> {
    const report = slot.sandboxReport;
    if (
      !report?.keyId ||
      report.settled ||
      report.pending ||
      report.attemptedAt === slot.seenAt
    )
      return;
    const first = report.attemptedAt === undefined;
    report.attemptedAt = slot.seenAt;
    report.pending = new AbortController();
    const signal = AbortSignal.any([report.pending.signal, this.halt.signal]);
    try {
      // A poll identifies the server's live key. The key file contains only
      // the secret, so use that credential to confirm its ID.
      if (!report.verified) {
        const ownId = await this.options.api.connectorKeyId(
          report.credential,
          signal,
        );
        if (signal.aborted) return;
        if (ownId !== report.keyId) {
          delete slot.sandboxReport;
          return;
        }
        report.verified = true;
      }
      await this.options.api.reportSandbox(
        slot.plugin,
        report.keyId,
        report.mode,
        report.sequence,
        signal,
      );
      if (!signal.aborted) report.settled = true;
    } catch (error) {
      if (first && !signal.aborted)
        this.log(
          `${slot.plugin}: could not report its sandbox mode (${messageOf(error)}); trying again after the next poll`,
        );
    } finally {
      delete report.pending;
    }
  }

  private async drive(slot: Slot): Promise<void> {
    if (this.stopping) return;
    const { plugin } = slot;
    // Set aside by the removal below while `kick` had one more drive to do.
    if (this.slots.get(plugin) !== slot) return;
    if (this.stranger) return;
    if (slot.removed) {
      await this.stopChild(slot, unassignedReason);
      await this.forget(plugin, unassignedReason);
      this.slots.delete(plugin);
      // A poll can assign it again meanwhile. Its key and code are gone, so it starts as a new one does.
      const assignedAgain = (): boolean => !slot.removed;
      if (assignedAgain())
        this.slots.set(plugin, freshSlot(slot.entry, slot.seenAt));
      return;
    }
    await this.reportPending(slot);
    if (slot.sandboxReport?.keyId === slot.entry.key_id) {
      void this.reportSandbox(slot);
    }
    const entry = slot.entry;
    const now = this.now();
    const code = entry.connector.code;
    if (code === undefined) {
      await this.stopChild(slot, `version ${entry.version} carries no code`);
      await this.prune(slot, undefined);
      if (slot.noCodeVersion !== entry.version) {
        slot.noCodeVersion = entry.version;
        this.log(
          `${plugin} ${entry.version}: its plugin carries no code, so nothing runs`,
        );
      }
      return;
    }
    if (entry.paused) {
      await this.pause(slot, entry, code, now);
      return;
    }
    if (slot.pausedOn !== undefined) {
      if (slot.seenAt <= slot.pausedOn) return;
      slot.pausedOn = undefined;
    }
    const everyMinutes = runInterval(entry);
    if (everyMinutes === undefined) {
      await this.refuseInterval(slot, entry);
      return;
    }
    slot.intervalRefused = undefined;
    if (slot.running !== undefined) slot.running.pauseWoken = false;
    const request = entry.run_requested_at;
    const asked = request !== null && request !== slot.actedRequest;
    this.endWait(slot, entry.version, code, asked ? request : undefined);
    const { hold } = slot;
    if (hold !== undefined) {
      if (!this.lifted(hold, entry, code, now, asked)) {
        // Not waited for, so a slow Marfa holds up no start, stop or run the owner asks for.
        if (hold.kind === "settings") void this.readHeld(slot, hold);
        return;
      }
      if (hold.kind === "key") slot.mintedFor3 = false;
      const changed = hold.kind === "settings" ? hold.changed : undefined;
      this.log(
        `${plugin}: ${changed === undefined ? "what held it back" : `its ${changed}`} changed, so it starts again`,
      );
      slot.liftedHold =
        hold.kind === "settings" && changed !== undefined ? hold : undefined;
      slot.hold = undefined;
      slot.restartAt = undefined;
    }
    if (asked) slot.liftedHold = undefined;
    const running = slot.running;
    if (running !== undefined) {
      if (running.stopping) return;
      const current =
        running.sha256 === code.sha256 && running.version === entry.version;
      const everyChanged = running.everyMinutes !== everyMinutes;
      const replaced = current && this.inputsReplaced(slot, running, now);
      const bridgeMoved = current && this.bridgeMoved(running, now);
      const waiting = slot.codeRetryAt !== undefined && now < slot.codeRetryAt;
      if (
        (current &&
          !replaced &&
          running.fence !== true &&
          running.reopen !== true &&
          !bridgeMoved &&
          !everyChanged) ||
        waiting
      ) {
        if (asked) this.wakeFor(slot, request, now);
        if (current) {
          await this.checkFence(slot, running, now);
          await this.checkReach(slot, running);
        }
        return;
      }
      const file = await this.fetchCode(slot, code);
      if (file === undefined) {
        if (asked && slot.running === running)
          this.wakeFor(slot, request, this.now());
        return;
      }
      await this.stopChild(
        slot,
        replaced
          ? inputsReplacedReason
          : !current
            ? `version ${entry.version} replaces ${running.version}`
            : running.fence === true
              ? fenceReason
              : running.reopen === true
                ? "its owner allows it to reach this machine"
                : bridgeMoved
                  ? bridgeMovedReason
                  : `its run interval changed from ${String(running.everyMinutes)} to ${String(everyMinutes)} minutes`,
      );
      if (replaced)
        slot.replacements = {
          count: this.replacements(slot, now) + 1,
          at: now,
        };
      slot.crashes = 0;
      slot.restartAt = undefined;
      await this.start(slot, file, code, request, everyMinutes);
      return;
    }
    if (slot.restartAt !== undefined && now < slot.restartAt) return;
    if (slot.codeRetryAt !== undefined && now < slot.codeRetryAt) return;
    if (slot.uncheckedUntil !== undefined && now < slot.uncheckedUntil) return;
    const file = await this.fetchCode(slot, code);
    if (file === undefined) return;
    await this.start(slot, file, code, request, everyMinutes);
  }

  // Other code, and each run the owner asks for, ends a wait once.
  private endWait(
    slot: Slot,
    version: string,
    code: Code,
    asked: string | undefined,
  ): void {
    const wanted = `${version} ${code.sha256}`;
    const newCode = slot.wanted !== wanted;
    if (newCode) {
      slot.wanted = wanted;
      slot.crashes = 0;
      slot.codeFailures = 0;
      slot.codeError = undefined;
      slot.codeRefusedAt = undefined;
    } else if (asked === undefined || asked === slot.hurriedFor) return;
    const now = this.now();
    const waits = [slot.restartAt, slot.codeRetryAt, slot.uncheckedUntil];
    if (!waits.some((until) => until !== undefined && now < until)) return;
    slot.hurriedFor = asked;
    slot.restartAt = undefined;
    slot.codeRetryAt = undefined;
    slot.uncheckedUntil = undefined;
    this.log(
      `${slot.plugin}: ${newCode ? `Marfa holds other code for it, version ${version}` : "the owner asked for a run"}, so it is tried now`,
    );
  }

  private async refuseInterval(slot: Slot, entry: Assigned): Promise<void> {
    const given: unknown = entry.run_every_minutes;
    const value = given === undefined ? "missing" : JSON.stringify(given);
    await this.stopChild(slot, "Marfa did not say how often it runs");
    slot.crashes = 0;
    slot.restartAt = undefined;
    if (slot.intervalRefused === value) return;
    slot.intervalRefused = value;
    this.log(
      `${slot.plugin}: Marfa did not say how often it runs (run_every_minutes is ${value}), so it does not start; update Marfa to v0.0.129 or later`,
    );
  }

  // One running is woken once, so its next run start reads the pause and it stops itself after the run under way.
  private async pause(
    slot: Slot,
    entry: Assigned,
    code: Code,
    now: number,
  ): Promise<void> {
    const running = slot.running;
    if (running === undefined) {
      // The restart wait from before the pause is dropped, so a resume starts
      // it at the next look. A hold is left as it was.
      slot.crashes = 0;
      slot.restartAt = undefined;
      slot.pausedOn = undefined;
      return;
    }
    if (running.stopping) return;
    if (running.sha256 !== code.sha256 || running.version !== entry.version) {
      await this.stopChild(
        slot,
        `version ${entry.version} replaces ${running.version}`,
      );
      slot.crashes = 0;
      slot.restartAt = undefined;
      return;
    }
    if (this.inputsReplaced(slot, running, now)) {
      // Without them it may never reach Marfa to read that it is paused.
      await this.stopChild(slot, inputsReplacedReason);
      return;
    }
    if (running.pauseWoken || !this.wake(slot, now)) return;
    running.pauseWoken = true;
    this.log(
      `${slot.plugin}: the owner paused it, so it was woken to finish the run under way and stop`,
    );
  }

  // The restart waits for another look, since Marfa can pause or remove the connector during the check.
  private async checkFence(
    slot: Slot,
    running: Running,
    now: number,
  ): Promise<void> {
    if (running.fenceCheckAt === undefined || now < running.fenceCheckAt)
      return;
    slot.fenceChecks += 1;
    running.fenceCheckAt = now + this.fenceWait(slot);
    const decision = await this.options.sandbox?.decide();
    if (decision?.mode !== "on") return;
    running.fence = true;
    slot.again = true;
  }

  private async checkReach(slot: Slot, running: Running): Promise<void> {
    const awaits = running.reachAwaits;
    const { entry } = slot;
    const registration = entry.registration_id;
    if (
      entry.key_id !== awaits?.keyId ||
      registration === null ||
      awaits.failedAt === slot.seenAt
    )
      return;
    const seen = slot.seenAt;
    const setting = privateHostsSetting(entry);
    const allowed =
      setting === undefined
        ? false
        : await this.reachesThisMachine(
            slot,
            registration,
            awaits.key,
            setting,
          );
    if (allowed === undefined) {
      awaits.failedAt = seen;
      return;
    }
    running.reachAwaits = undefined;
    if (!allowed) return;
    running.reopen = true;
    slot.again = true;
  }

  private async reachOf(
    slot: Slot,
    key: string,
    keyId: string | null,
    bridge: number | undefined,
  ): Promise<{ reach: MachineReach; awaits?: Running["reachAwaits"] }> {
    const ports = { ports: await this.options.machinePorts(bridge) };
    const { entry } = slot;
    const setting = privateHostsSetting(entry);
    if (setting === undefined || keyId === null) return { reach: ports };
    // A registration answers only the key it is under, and the poll can still name the key before one minted just now.
    if (entry.key_id !== keyId || entry.registration_id === null)
      return { reach: ports, awaits: { keyId, key } };
    const seen = slot.seenAt;
    const allowed = await this.reachesThisMachine(
      slot,
      entry.registration_id,
      key,
      setting,
    );
    if (allowed === undefined)
      return { reach: ports, awaits: { keyId, key, failedAt: seen } };
    return { reach: allowed ? "all" : ports };
  }

  // Undefined when the setting could not be read, or when no entry is this machine and a name could not be resolved.
  private async reachesThisMachine(
    slot: Slot,
    registration: string,
    key: string,
    setting: string,
  ): Promise<boolean | undefined> {
    const within = (ms: number): AbortSignal =>
      AbortSignal.any([this.halt.signal, AbortSignal.timeout(ms)]);
    let value: string | undefined;
    try {
      value = await this.options.api.privateHosts(
        registration,
        key,
        setting,
        within(this.options.settingsMs ?? settingsReadMs),
      );
      slot.reachError = undefined;
    } catch (error) {
      const reason = messageOf(error);
      if (slot.reachError !== reason && !this.stopping)
        this.log(
          `${slot.plugin}: could not read ${setting} (${reason}); it runs with this machine denied until a read succeeds`,
        );
      slot.reachError = reason;
      return undefined;
    }
    if (value === undefined) return false;
    const { named, unresolved } = await namesThisMachine(
      value,
      setting,
      within(lookupMs),
      this.options.here,
    );
    if (named) return true;
    if (unresolved.length === 0) return false;
    for (const name of unresolved) {
      if (slot.unresolved.has(name) || this.stopping) continue;
      slot.unresolved.add(name);
      this.log(
        `${slot.plugin}: could not resolve ${name}, named in ${setting}; it runs with this machine denied, and the host looks the name up again at each poll`,
      );
    }
    return undefined;
  }

  private async readHeld(slot: Slot, hold: SettingsHold): Promise<void> {
    const { entry, seenAt } = slot;
    const registration = entry.registration_id;
    if (hold.reading === true || registration === null || seenAt <= hold.readAt)
      return;
    hold.reading = true;
    hold.readAt = seenAt;
    // An answer can arrive after the hold it was asked for has gone.
    const stale = (): boolean =>
      slot.hold !== hold ||
      this.stopping ||
      this.stranger ||
      slot.removed ||
      slot.entry.paused;
    try {
      const key = readIfThere(this.options.home.key(slot.plugin));
      if (key === undefined) return;
      const signal = AbortSignal.any([
        this.halt.signal,
        AbortSignal.timeout(this.options.settingsMs ?? settingsReadMs),
      ]);
      const settings = await this.options.api.settingsDigest(
        registration,
        key,
        signal,
      );
      if (stale()) return;
      hold.settings ??= settings;
      if (settings !== hold.settings) {
        hold.changed = "settings";
        // The next hold compares with what lifts this one, and the sign-in was not asked at this read.
        hold.settings = settings;
        hold.signIn = undefined;
      }
      // Signing in again can leave the settings as they were. Once Marfa gave a token, a new sign-in answers the same, so it is not asked again.
      else if (
        entry.connector.sign_in !== undefined &&
        hold.signIn !== "token"
      ) {
        const signIn = await this.options.api.signInAnswer(
          registration,
          key,
          signal,
        );
        if (stale()) return;
        hold.signIn ??= signIn;
        if (signIn !== hold.signIn) {
          hold.changed = "sign-in";
          // A token carried to the next hold would never be asked for again.
          hold.signIn = signIn === "token" ? undefined : signIn;
        }
      }
      delete hold.readError;
      if (hold.changed !== undefined) this.kick(slot);
    } catch (error) {
      if (stale()) return;
      const reason = messageOf(error);
      if (hold.readError !== reason)
        this.log(
          `${slot.plugin}: could not check whether its settings${entry.connector.sign_in === undefined ? "" : " or sign-in"} changed (${reason}); it stays held, and the host checks again after the next poll`,
        );
      hold.readError = reason;
    } finally {
      hold.reading = false;
    }
  }

  private fenceWait(slot: Slot): number {
    return doubling(fenceCheckMs, longestFenceCheckMs, slot.fenceChecks + 1);
  }

  private replacements(slot: Slot, now: number): number {
    const { count, at } = slot.replacements ?? { count: 0, at: now };
    return now - at < replacedResetMs ? count : 0;
  }

  private inputsReplaced(slot: Slot, running: Running, now: number): boolean {
    if (running.inputs === undefined) return false;
    const inputs = running.inputs.now();
    if (inputs === running.inputs.taken) {
      running.replaced = undefined;
      return false;
    }
    if (running.replaced?.inputs !== inputs)
      running.replaced = { inputs, since: now };
    if (now - running.replaced.since < replacedMs) return false;
    const count = this.replacements(slot, now);
    return (
      count === 0 ||
      now - (slot.replacements?.at ?? now) >=
        doubling(replacedAgainMs, longestReplacedAgainMs, count)
    );
  }

  private bridgeMoved(told: ToldBridge, now: number): boolean {
    if (
      told.bridge === undefined ||
      told.bridge === this.options.bridgePort()
    ) {
      told.bridgeMovedAt = undefined;
      return false;
    }
    told.bridgeMovedAt ??= now;
    return now - told.bridgeMovedAt >= bridgeMovedMs;
  }

  private wake(slot: Slot, now: number): boolean {
    const running = slot.running;
    if (running === undefined || running.stopping) return false;
    if (now - running.startedAt < settlingMs) return false;
    running.child.signal(wakeSignal);
    return true;
  }

  // The request stays pending until the signal is sent: each step tries again, and a start acts on it first.
  private wakeFor(slot: Slot, request: string, now: number): void {
    if (!this.wake(slot, now)) return;
    slot.actedRequest = request;
    this.log(`${slot.plugin}: the owner asked for a run, so it was woken`);
  }

  private lifted(
    hold: Hold,
    entry: Assigned,
    code: Code,
    now: number,
    asked: boolean,
  ): boolean {
    switch (hold.kind) {
      case "definition":
        return (
          entry.version !== hold.version ||
          entry.fingerprint !== hold.fingerprint ||
          code.sha256 !== hold.sha256
        );
      case "key":
        return (
          asked ||
          entry.version !== hold.version ||
          entry.fingerprint !== hold.fingerprint ||
          entry.key_minted !== hold.keyMinted
        );
      case "settings":
        return (
          asked ||
          hold.changed !== undefined ||
          entry.version !== hold.version ||
          now >= hold.until ||
          this.bridgeMoved(hold, now)
        );
    }
  }

  private async fetchCode(slot: Slot, code: Code): Promise<string | undefined> {
    const { version } = slot.entry;
    try {
      const file = await this.options.code.ensure(
        slot.plugin,
        code,
        this.halt.signal,
      );
      slot.codeFailures = 0;
      slot.codeRetryAt = undefined;
      slot.codeError = undefined;
      slot.codeRefusedAt = undefined;
      return file;
    } catch (error) {
      if (this.stopping) return undefined;
      const message =
        error instanceof CodeRefused || error instanceof CodeUnavailable
          ? error.message
          : `could not keep its code: ${messageOf(error)}`;
      slot.codeFailures += 1;
      const wait = doubling(codeRetryMs, longestCodeRetryMs, slot.codeFailures);
      slot.codeRetryAt = this.now() + wait;
      slot.codeError = message;
      this.log(
        `${slot.plugin} ${version}: ${message}${slot.running === undefined ? "" : `; version ${slot.running.version} keeps running`}; trying again in ${duration(wait)}`,
      );
      if (error instanceof CodeRefused && slot.running === undefined) {
        slot.codeRefusedAt ??= this.now();
        await this.reportNotStarted(
          slot,
          version,
          slot.codeRefusedAt,
          `its code was refused: ${error.reported}`,
        );
      }
      return undefined;
    }
  }

  private async prune(slot: Slot, keep: string | undefined): Promise<void> {
    try {
      await this.options.code.prune(slot.plugin, keep);
      slot.pruneError = undefined;
    } catch (error) {
      const why = messageOf(error);
      if (slot.pruneError !== why)
        this.log(`${slot.plugin}: could not delete old code (${why})`);
      slot.pruneError = why;
    }
  }

  // Undefined once it has put the start off, with why.
  private async keyFor(
    slot: Slot,
    entry: Assigned,
  ): Promise<HeldKey | undefined> {
    const { plugin } = slot;
    const { home } = this.options;
    let keyId = entry.key_id;
    let key = readIfThere(home.key(plugin));
    const marker = home.minted(plugin);
    let record: MintRecord | undefined;
    let storable = true;
    try {
      record = readMintRecord(marker);
      // A lost version marker already calls for a fresh key. Confirm the
      // replacement can be kept before revoking a cached credential.
      if ((record?.version ?? null) === null && key !== undefined) {
        record = { version: null, start_sequence: 0 };
        writeMintRecord(marker, record);
      }
    } catch (error) {
      storable = false;
      this.storageFailed(slot, error);
    }
    const mintedFor = record?.version;
    const cause =
      key === undefined
        ? "it held none"
        : slot.mintFor3
          ? "Marfa or the kit refused the last one"
          : storable && mintedFor !== entry.version
            ? `version ${entry.version} replaces ${mintedFor ?? "an unknown version"}`
            : undefined;
    if (cause !== undefined) {
      const folder = home.connector(plugin);
      const unkept = (error: unknown): void => {
        // The message names a temporary file, a new one each time.
        const { code } = error as NodeJS.ErrnoException;
        this.putOff(
          slot,
          `not started, since its key could not be kept in ${folder} (${code ?? messageOf(error)})`,
        );
      };
      // Each mint revokes the last key and is written in the owner's audit log.
      try {
        checkWritable(folder);
      } catch (error) {
        unkept(error);
        return undefined;
      }
      if (key !== undefined && entry.registration_id !== null)
        await this.keepRegistration(slot, entry.registration_id, key);
      const minted = await this.options.api.mint(plugin);
      if (minted.kind !== "ok") {
        if (minted.kind !== "failed") this.nextPollAt = this.now();
        this.putOff(slot, `could not mint its key (${mintRefusal(minted)})`);
        return undefined;
      }
      key = minted.key;
      keyId = minted.keyId;
      try {
        writeSecret(home.key(plugin), key);
      } catch (error) {
        unkept(error);
        return undefined;
      }
      if (storable) {
        try {
          writeMintRecord(marker, {
            version: entry.version,
            start_sequence: record?.start_sequence ?? 0,
          });
        } catch (error) {
          storable = false;
          this.storageFailed(slot, error);
        }
      }
      slot.mintedFor3 = slot.mintFor3;
      slot.mintFor3 = false;
      this.log(`${plugin}: minted its key, since ${cause}`);
    }
    if (key === undefined) return undefined;
    return {
      key,
      keyId,
      minted: cause !== undefined,
      sequence: record?.start_sequence ?? 0,
      storable,
    };
  }

  private async keepRegistration(
    slot: Slot,
    id: string,
    key: string,
  ): Promise<void> {
    try {
      slot.registration = await this.options.api.registration(id, key);
    } catch (error) {
      this.log(
        `${slot.plugin}: could not read its registration (${messageOf(error)}), so a failed start may be reported without its description`,
      );
    }
  }

  private storageFailed(slot: Slot, error: unknown): void {
    if (!slot.reservationFailed)
      this.log(
        `${slot.plugin}: could not record its launch sequence (${messageOf(error)})`,
      );
    slot.reservationFailed = true;
  }

  private async start(
    slot: Slot,
    file: string,
    code: Code,
    request: string | null,
    everyMinutes: number,
  ): Promise<void> {
    const { plugin, entry } = slot;
    const home = this.options.home;
    const held = await this.keyFor(slot, entry);
    if (held === undefined) return;
    const { key, keyId } = held;
    const cancelled = (): boolean => this.stopping || slot.removed;
    if (cancelled()) return;
    const decision = await this.options.sandbox?.decide();
    if (cancelled()) return;
    const mode = decision?.mode;
    if (mode === "unknown") {
      slot.unchecked += 1;
      const wait = doubling(
        uncheckedRetryMs,
        longestUncheckedRetryMs,
        slot.unchecked,
      );
      slot.uncheckedUntil = this.now() + wait;
      this.log(
        `${plugin}: not started, since the host could not check the operating-system sandbox; trying again in ${duration(wait)}`,
      );
      slot.uncheckedReason = decision?.reason;
      slot.uncheckedAt ??= this.now();
      await this.reportNotStarted(
        slot,
        entry.version,
        slot.uncheckedAt,
        `its host could not check the operating-system sandbox${because(decision?.reported)}`,
      );
      return;
    }
    slot.unchecked = 0;
    slot.uncheckedUntil = undefined;
    slot.uncheckedAt = undefined;
    const bridge = this.options.bridgePort();
    const told = usesBridge(entry) ? bridge : undefined;
    const reached =
      mode === "on" ? await this.reachOf(slot, key, keyId, bridge) : undefined;
    if (cancelled()) return;
    slot.sandboxReport?.pending?.abort();
    delete slot.sandboxReport;
    let sequence: number | undefined;
    if (mode && held.storable) {
      try {
        const latest = slot.entry;
        const observed =
          held.minted && latest.key_id !== keyId
            ? 0
            : latest.sandbox_start_sequence;
        sequence = reserveStart(
          home.minted(plugin),
          entry.version,
          held.sequence,
          observed,
        );
        slot.reservationFailed = false;
      } catch (error) {
        this.storageFailed(slot, error);
      }
    }
    const child = this.options.spawn(
      plugin,
      file,
      childEnvironment(this.options.env, this.options.origin, key, told),
      everyMinutes,
      mode,
      reached?.reach,
    );
    const running: Running = {
      child,
      version: entry.version,
      sha256: code.sha256,
      everyMinutes,
      startedAt: this.now(),
      startedOn: this.wall(),
      stopping: false,
      pauseWoken: false,
      inputs: decision?.inputs,
      sandboxReason: decision?.reason,
      reachAwaits: reached?.awaits,
      bridge: told,
    };
    if (mode === "off")
      running.fenceCheckAt = running.startedAt + this.fenceWait(slot);
    else slot.fenceChecks = 0;
    slot.running = running;
    // Put-offs are counted as crashes are, and say nothing of how the connector runs.
    if (slot.startError !== undefined) slot.crashes = 0;
    slot.startError = undefined;
    slot.pending = undefined;
    // The connector reads the request as its first run starts.
    if (request !== null) slot.actedRequest = request;
    this.log(
      `${plugin}: started version ${entry.version}${child.pid === undefined ? "" : ` as process ${String(child.pid)}`}`,
    );
    void child.exited.then((exit) => {
      this.exited(slot, running, exit);
    });
    if (mode && sequence !== undefined) {
      slot.sandboxReport = {
        keyId,
        mode,
        sequence,
        credential: key,
        verified: held.minted,
        settled: false,
      };
      if (slot.entry === entry || slot.entry.key_id === keyId)
        void this.reportSandbox(slot);
    }
    await this.prune(slot, code.sha256);
  }

  private exited(slot: Slot, running: Running, exit: Exit): void {
    const now = this.now();
    const wall = this.wall();
    if (slot.running === running) slot.running = undefined;
    slot.lastExit = { ...exit, on: wall };
    const { plugin } = slot;
    if (running.stopping) {
      this.log(`${plugin}: stopped, ${describeExit(exit)}`);
      return;
    }
    if (now - running.startedAt >= healthyMs) {
      slot.crashes = 0;
      slot.mintedFor3 = false;
      slot.liftedHold = undefined;
    }
    const entry = slot.entry;
    const said = `${plugin}: ${describeExit(exit)}`;
    if (exit.code === 0 && entry.paused) {
      slot.crashes = 0;
      slot.restartAt = undefined;
      this.log(
        `${said} while paused, as it stops itself; it starts again when the owner resumes it`,
      );
    } else if (exit.code === 0) {
      // Unasked, a connector exits 0 only when its run start read a pause
      // this host has not seen yet. Started again before a look shows the
      // pause, it would register again and exit before its run.
      slot.crashes = 0;
      slot.restartAt = undefined;
      slot.pausedOn = slot.seenAt;
      this.log(
        `${said} by itself, as a paused connector does; it starts again once Marfa says it is not paused`,
      );
    } else if (exit.code === 2) {
      slot.hold = {
        kind: "definition",
        version: entry.version,
        fingerprint: entry.fingerprint,
        sha256: running.sha256,
      };
      this.log(
        `${said}; it starts again once Marfa holds another version of it`,
      );
    } else if (exit.code === 3 && this.stranger) {
      this.log(
        `${said}; it starts again once the Marfa this host is linked to answers`,
      );
    } else if (exit.code === 3 && !slot.mintedFor3) {
      slot.mintFor3 = true;
      this.log(`${said}; it starts again on a new key`);
    } else if (exit.code === 3) {
      slot.hold = {
        kind: "key",
        version: entry.version,
        fingerprint: entry.fingerprint,
        keyMinted: entry.key_minted,
      };
      // Another Marfa may have refused the key, which only a poll tells.
      this.nextPollAt = now;
      this.log(
        `${said} again, on a key minted since the first refusal; it starts again once Marfa holds another version or key for it, or when the owner asks it to run`,
      );
    } else if (exit.code === 4) {
      const last =
        slot.liftedHold?.version === entry.version
          ? slot.liftedHold
          : undefined;
      slot.hold = {
        kind: "settings",
        version: entry.version,
        until: now + settingsRetryMs,
        readAt: now,
        bridge: running.bridge,
        settings: last?.settings,
        signIn: last?.signIn,
      };
      // The baseline is read after a poll, so the next poll is now.
      this.nextPollAt = now;
      this.log(
        `${said}; it starts again once its ${entry.connector.sign_in === undefined ? "settings change" : "settings change, or a sign-in it was missing is made"}, when the owner asks it to run, or in ${duration(settingsRetryMs)}`,
      );
    } else {
      slot.crashes += 1;
      const wait = doubling(restartMs, longestRestartMs, slot.crashes);
      slot.restartAt = now + wait;
      this.log(`${said}; it starts again in ${duration(wait)}`);
    }
    // Only the host sends the wake signal, so an end by it is no failure of the connector's.
    if (exit.code !== 0 && exit.signal !== wakeSignal)
      slot.pending = {
        ...exit,
        version: running.version,
        at: now,
        on: wall,
        line: running.child.lastError(),
      };
    this.kick(slot);
  }

  // While the connector is stopped, nothing else registers with its key.
  private async reportPending(slot: Slot): Promise<void> {
    const pending = slot.pending;
    if (
      pending === undefined ||
      slot.running !== undefined ||
      slot.seenAt <= pending.at
    )
      return;
    slot.pending = undefined;
    const key = readIfThere(this.options.home.key(slot.plugin));
    if (key === undefined) return;
    const told = await this.reportFailure(
      slot,
      key,
      pending.version,
      pending.on,
      `${describeExit(pending)}${because(pending.line)}`,
      true,
    );
    if (!told) slot.pending = { ...pending, at: slot.seenAt };
  }

  // Told only once it has failed again after a later poll, so a fault that mends itself by then raises nothing.
  private async reportNotStarted(
    slot: Slot,
    version: string,
    since: number,
    why: string,
  ): Promise<void> {
    if (slot.seenAt <= since) return;
    const held = await this.keyFor(slot, slot.entry);
    if (held === undefined || this.stopping || slot.removed) return;
    await this.reportFailure(
      slot,
      held.key,
      version,
      this.wall(),
      `was not started: ${why}`,
      false,
    );
  }

  private async reportFailure(
    slot: Slot,
    key: string,
    version: string,
    on: number,
    why: string,
    ran: boolean,
  ): Promise<boolean> {
    const error = `${failureOf(version)}${why}`.replaceAll(key, "[redacted]");
    try {
      const answer = await this.options.api.reportStartFailure({
        key,
        registration: slot.registration ?? {
          name: slot.plugin,
          description: null,
          readOnlyTypes: readOnlyTypes(slot.entry),
        },
        at: new Date(on),
        version,
        error:
          error.length > reportCap
            ? `${error.slice(0, reportCap - 1)}…`
            : error,
        ran,
      });
      if (answer === "key refused") {
        slot.mintFor3 = true;
        throw new Error("Marfa refused the connector's key");
      }
      if (answer === "reported")
        this.log(
          `${slot.plugin}: reported the failure to Marfa as a failed run`,
        );
      return true;
    } catch (failure) {
      this.log(
        `${slot.plugin}: could not report the failure to Marfa (${messageOf(failure)}); trying again later`,
      );
      return false;
    }
  }

  private async stopChild(slot: Slot, why: string): Promise<void> {
    const running = slot.running;
    if (running === undefined) return;
    if (!running.stopping) {
      running.stopping = true;
      this.log(`${slot.plugin}: stopping, since ${why}`);
      running.child.signal("SIGTERM");
    }
    const timer = setTimeout(() => {
      running.child.signal("SIGKILL");
    }, this.grace);
    try {
      await running.child.exited;
    } finally {
      clearTimeout(timer);
    }
  }

  // No key, ever.
  status(): HostStatus {
    const iso = (ms: number): string => new Date(ms).toISOString();
    const now = this.now();
    const wall = this.wall();
    const dated = (deadline: number): number => wall + (deadline - now);
    const connectors = [...this.slots.values()]
      .filter((slot) => !slot.removed)
      .map((slot): ConnectorStatus => {
        const { entry, running } = slot;
        const exit = slot.lastExit;
        const every = running?.everyMinutes ?? runInterval(entry);
        const base = {
          plugin: slot.plugin,
          version: entry.version,
          ...(every !== undefined && { everyMinutes: every }),
          ...(exit !== undefined && {
            lastExit: `${describeExit(exit)} at ${iso(exit.on)}`,
          }),
        };
        if (running !== undefined)
          return {
            ...base,
            version: running.version,
            state: "running",
            detail: running.stopping
              ? "stopping"
              : entry.paused
                ? "paused by the owner; finishing the run under way"
                : "running",
            ...(running.child.pid !== undefined && { pid: running.child.pid }),
            ...(running.child.launch !== undefined && {
              launch: running.child.launch,
            }),
            ...(running.child.sandboxed !== undefined && {
              sandboxed: running.child.sandboxed,
            }),
            ...(running.sandboxReason !== undefined && {
              sandboxReason: running.sandboxReason,
            }),
            ...(slot.codeError !== undefined && {
              waiting: `version ${entry.version} waits: ${slot.codeError}`,
            }),
            since: iso(running.startedOn),
          };
        const stopped = (detail: string, next?: number): ConnectorStatus => ({
          ...base,
          state: "stopped",
          detail,
          ...(next !== undefined && { nextStart: iso(dated(next)) }),
        });
        if (entry.connector.code === undefined)
          return stopped("its plugin carries no code");
        if (entry.paused) return stopped("paused by the owner");
        if (slot.pausedOn !== undefined)
          return stopped(
            "it stopped itself for a pause; it starts again once Marfa says it is not paused",
          );
        if (every === undefined) return stopped(intervalRefusedDetail);
        const hold = slot.hold;
        if (hold?.kind === "definition")
          return stopped(
            "its code or command line is wrong; it waits for another version",
          );
        if (hold?.kind === "settings")
          return stopped(
            entry.connector.sign_in === undefined
              ? "a setting is missing or wrong; it waits for the owner to change its settings or ask for a run"
              : hold.signIn === "token"
                ? "a setting or the sign-in account is missing or wrong; it waits for the owner to change its settings, or to sign in again and ask for a run"
                : "a setting or the sign-in is missing or wrong; it waits for the owner to change its settings, sign in again or ask for a run",
            this.stranger ? undefined : hold.until,
          );
        if (this.stranger)
          return stopped(
            "it starts again once the Marfa this host is linked to answers",
          );
        if (hold?.kind === "key")
          return stopped(
            "its key was refused twice; it waits for another version or key, or for the owner to run it",
          );
        if (slot.codeError !== undefined)
          return stopped(slot.codeError, slot.codeRetryAt);
        if (slot.uncheckedUntil !== undefined)
          return stopped(
            `the host could not check the operating-system sandbox${because(slot.uncheckedReason)}`,
            slot.uncheckedUntil,
          );
        if (slot.restartAt !== undefined)
          return stopped(
            slot.startError ?? "waiting to start again",
            slot.restartAt,
          );
        return stopped("starting");
      });
    return {
      pid: process.pid,
      ...(this.polledAt !== undefined && { polledAt: iso(this.polledAt) }),
      ...(this.pollError !== undefined && { pollError: this.pollError }),
      connectors,
    };
  }
}
