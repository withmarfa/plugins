import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  install,
  serviceNote,
  status,
  statusJson,
  uninstall,
  uninstallPlan,
  type Io,
} from "../src/commands.js";
import { Home, homeFolder } from "../src/home.js";
import {
  launchAgent,
  newService,
  ownedService,
  serviceRecord,
  systemdService,
  writeServiceRecord,
  type Exec,
  type Owned,
  type Place,
} from "../src/service.js";
import { marfaAnswer, scratch } from "./helpers.js";

const defaultLabel = "so.marfa.connector-host";
const hashed = /^so\.marfa\.connector-host\.[0-9a-f]{12}$/;
const link = "https://marfa.example.com/connect#code";

function printed(): Io & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
  };
}

const redeem = () =>
  Promise.resolve(
    marfaAnswer(201, {
      host: { id: "host-1", name: "Studio Mac" },
      key: "marfa_k1_host_secret",
      key_id: "key-1",
    }),
  );

// A service manager that records every call, refuses `print` as launchd does for a label it does not hold, and answers `bootout` as `bootout` says.
function launchd(
  bootout: (target: string) => number = () => 3,
  answers: { print?: number; bootstrap?: number } = {},
): Exec & {
  calls: string[][];
} {
  const calls: string[][] = [];
  const run = (file: string, args: string[]): string => {
    calls.push([file, ...args]);
    const [verb, target = ""] = args;
    const status =
      verb === "print"
        ? (answers.print ?? 113)
        : verb === "bootout"
          ? bootout(target)
          : verb === "bootstrap"
            ? (answers.bootstrap ?? 0)
            : 0;
    if (status === 0) return "";
    throw Object.assign(new Error(`exit ${String(status)}`), {
      status,
      stderr: `Boot-out failed: ${String(status)}: refused\n`,
    });
  };
  return Object.assign(run, { calls });
}

function mac(userHome: string, run: Exec, root?: string): Place {
  return {
    platform: "darwin",
    env: root === undefined ? {} : { MARFA_CONNECTOR_HOST_HOME: root },
    userHome,
    accountHome: userHome,
    uid: 501,
    run,
    wait: () => undefined,
  };
}

function defaultHome(userHome: string): Home {
  return new Home(homeFolder({}, "darwin", userHome));
}

function linkedFolder(home: Home): void {
  mkdirSync(home.root, { recursive: true });
  writeFileSync(home.hostKey, "marfa_k1_host_secret");
}

// The service file `install` writes for the folder `runs`.
function serviceFile(file: string, label: string, runs: string): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(
    file,
    launchAgent(label, {
      args: [join(runs, "current", "bin", "marfa-connector-host")],
      home: runs,
    }),
  );
}

// A host installed in `home` as `install` leaves it: its record, and its service file running it.
function installed(home: Home, place: Place): { label: string; file: string } {
  linkedFolder(home);
  const record = serviceRecord(home.root, place);
  if (record === undefined) throw new Error("no record");
  writeServiceRecord(home, record);
  serviceFile(record.file, record.label, home.root);
  return record;
}

function macSteps(label: string, file: string): string {
  return `[ "$(launchctl print gui/501/${label} 2>/dev/null | sed -n 's/^[[:space:]]*path = //p')" = '${file}' ] && launchctl bootout gui/501/${label}; rm -f '${file}'`;
}

function linuxSteps(unit: string, file: string): string {
  return `[ "$(systemctl --user show --property=FragmentPath --value ${unit})" = '${file}' ] && systemctl --user disable --now ${unit}; rm -f '${file}'; systemctl --user daemon-reload`;
}

function reason(owned: Owned): string {
  if (owned.kind !== "refused") throw new Error(`owned is ${owned.kind}`);
  return owned.reason;
}

describe("the service label of a host folder", () => {
  it("is the default label only for the default folder", () => {
    const userHome = scratch();
    const place = mac(userHome, launchd());
    expect(serviceRecord(homeFolder({}, "darwin", userHome), place)).toEqual({
      label: defaultLabel,
      file: join(userHome, "Library", "LaunchAgents", `${defaultLabel}.plist`),
    });
    const other = serviceRecord(join(scratch(), "Test Host"), place);
    expect(other?.label).toMatch(hashed);
    expect(other?.file).toBe(
      join(
        userHome,
        "Library",
        "LaunchAgents",
        `${String(other?.label)}.plist`,
      ),
    );
  });

  it("is not the default label for the default folder under another HOME", () => {
    const userHome = scratch();
    const place: Place = {
      ...mac(userHome, launchd()),
      accountHome: scratch(),
    };
    const record = serviceRecord(homeFolder({}, "darwin", userHome), place);
    expect(record?.label).toMatch(hashed);
    expect(record?.file).toBe(
      join(
        userHome,
        "Library",
        "LaunchAgents",
        `${String(record?.label)}.plist`,
      ),
    );
  });

  it("decides the default folder by device and inode, not by how its path is spelled", () => {
    // macOS reaches every folder of the data volume through `/System/Volumes/Data` too, a path `realpath` leaves as it is; `TMPDIR` may be on another volume.
    const userHome = scratch(
      process.platform === "darwin" ? "/private/tmp" : undefined,
    );
    const root = homeFolder({}, "darwin", userHome);
    mkdirSync(root, { recursive: true });
    const real = realpathSync(root);
    const firmlinked = join("/System/Volumes/Data", real);
    const alias = existsSync(firmlinked) ? firmlinked : real;
    expect(realpathSync.native(alias)).toBe(alias);
    expect(serviceRecord(alias, mac(userHome, launchd()))?.label).toBe(
      defaultLabel,
    );
  });

  it("is the default label when MARFA_CONNECTOR_HOST_HOME names the default folder", () => {
    const userHome = scratch();
    const root = homeFolder({}, "darwin", userHome);
    expect(serviceRecord(root, mac(userHome, launchd(), root))?.label).toBe(
      defaultLabel,
    );
  });

  it("names a systemd unit after the label in the user's systemd folder", () => {
    const userHome = scratch();
    const config = scratch();
    const place: Place = {
      platform: "linux",
      env: { XDG_CONFIG_HOME: config },
      userHome,
      accountHome: userHome,
      uid: 1000,
    };
    expect(serviceRecord(homeFolder({}, "linux", userHome), place)).toEqual({
      label: "marfa-connector-host.service",
      file: join(config, "systemd", "user", "marfa-connector-host.service"),
    });
    const other = serviceRecord(scratch(), place);
    expect(other?.label).toMatch(
      /^marfa-connector-host-[0-9a-f]{12}\.service$/,
    );
    expect(other?.file).toBe(
      join(config, "systemd", "user", String(other?.label)),
    );
  });

  it("follows the resolved folder, so a link to a folder, a folder with spaces and a folder not made yet each keep one label", () => {
    const place = mac(scratch(), launchd());
    const real = join(scratch(), "Marfa Hosts", "Test Host");
    const before = serviceRecord(real, place)?.label;
    mkdirSync(real, { recursive: true });
    const linked = join(scratch(), "Linked Host");
    symlinkSync(real, linked);
    expect(before).toMatch(hashed);
    expect(serviceRecord(real, place)?.label).toBe(before);
    expect(serviceRecord(linked, place)?.label).toBe(before);
    expect(serviceRecord(join(scratch(), "Test Host"), place)?.label).not.toBe(
      before,
    );
  });

  it("names no service on a platform with no service manager", () => {
    const place: Place = { ...mac(scratch(), launchd()), platform: "win32" };
    expect(serviceRecord(scratch(), place)).toBeUndefined();
    expect(ownedService(new Home(scratch()), place)).toEqual({
      kind: "unsupported",
    });
  });
});

describe("the service a host folder owns", () => {
  it("is the one its record names when that service's file runs this folder", () => {
    const userHome = scratch();
    const home = new Home(join(scratch(), "Test Host"));
    const place = mac(userHome, launchd());
    const record = installed(home, place);
    const owned = ownedService(home, place);
    expect(owned.kind === "service" && owned.service.label).toBe(record.label);
    expect(owned.kind === "service" && owned.service.file).toBe(record.file);
  });

  it("reads back a folder whose path XML or systemd must escape", () => {
    const userHome = scratch();
    const root = join(scratch(), `Host & <Co> "50%" $HOME \\ 'q'`);
    const mine = new Home(root);
    const place = mac(userHome, launchd());
    installed(mine, place);
    expect(ownedService(mine, place).kind).toBe("service");

    const config = scratch();
    const linux: Place = {
      platform: "linux",
      env: { XDG_CONFIG_HOME: config },
      userHome,
      accountHome: userHome,
      uid: 1000,
      run: () => "",
    };
    const record = serviceRecord(root, linux);
    if (record === undefined) throw new Error("no record");
    writeServiceRecord(mine, record);
    mkdirSync(join(record.file, ".."), { recursive: true });
    writeFileSync(
      record.file,
      systemdService({ args: ["/node"], home: realpathSync(root) }),
    );
    expect(ownedService(mine, linux).kind).toBe("service");
    writeFileSync(
      record.file,
      systemdService({ args: ["/node"], home: scratch() }),
    );
    expect(reason(ownedService(mine, linux))).toContain(
      "not the one in this folder",
    );
  });

  it("is none for a host installed with --no-service", () => {
    const home = new Home(scratch());
    writeServiceRecord(home, "none");
    expect(ownedService(home, mac(scratch(), launchd()))).toEqual({
      kind: "none",
    });
  });

  it("is the default service for the default folder with no record when its file runs this folder", () => {
    const userHome = scratch();
    const home = defaultHome(userHome);
    linkedFolder(home);
    const file = join(
      userHome,
      "Library",
      "LaunchAgents",
      `${defaultLabel}.plist`,
    );
    serviceFile(file, defaultLabel, home.root);
    const owned = ownedService(home, mac(userHome, launchd()));
    expect(owned.kind === "service" && owned.service.label).toBe(defaultLabel);
  });

  it("is the default service for a file an install before every file named its folder wrote", () => {
    const userHome = scratch();
    const home = defaultHome(userHome);
    linkedFolder(home);
    const file = join(
      userHome,
      "Library",
      "LaunchAgents",
      `${defaultLabel}.plist`,
    );
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(
      file,
      launchAgent(defaultLabel, {
        args: [join(home.root, "current", "bin", "marfa-connector-host")],
        home: "",
      }).replace(/ {2}<key>EnvironmentVariables<\/key>[\s\S]*?<\/dict>\n/, ""),
    );
    expect(readFileSync(file, "utf8")).not.toContain(
      "MARFA_CONNECTOR_HOST_HOME",
    );
    expect(ownedService(home, mac(userHome, launchd())).kind).toBe("service");
  });

  it("is no service for the default folder with no record and no service file", () => {
    const userHome = scratch();
    expect(
      ownedService(defaultHome(userHome), mac(userHome, launchd())),
    ).toEqual({ kind: "unrecorded" });
  });

  it("is no service for any other folder with no record", () => {
    const home = new Home(scratch());
    expect(ownedService(home, mac(scratch(), launchd()))).toEqual({
      kind: "unrecorded",
    });
    expect(serviceNote({ kind: "unrecorded" }, home.root)).toBe(
      `No service is recorded in ${home.root}, so no service is stopped or removed.`,
    );
  });

  it.each([
    ["is not JSON", "{"],
    [
      "names a job that is not a host's",
      { label: "com.apple.Finder", file: "/x/com.apple.Finder.plist" },
    ],
    [
      "names a file that is not the label's",
      { label: defaultLabel, file: "/x/other.plist" },
    ],
    [
      "names a relative file",
      { label: defaultLabel, file: `${defaultLabel}.plist` },
    ],
  ])("is unknown for a record that %s", (_, service) => {
    const home = new Home(scratch());
    mkdirSync(home.root, { recursive: true });
    writeFileSync(
      home.serviceRecord,
      typeof service === "string" ? service : JSON.stringify({ service }),
    );
    expect(reason(ownedService(home, mac(scratch(), launchd())))).toBe(
      `${home.serviceRecord} does not name a service this host installs, so the host cannot tell which service is its own. To go on, delete ${home.serviceRecord} and run the command again.`,
    );
  });

  it("is unknown for the default folder with no record when the default service runs another folder", () => {
    const userHome = scratch();
    const home = defaultHome(userHome);
    linkedFolder(home);
    const elsewhere = join(scratch(), "Older Host");
    mkdirSync(elsewhere);
    const file = join(
      userHome,
      "Library",
      "LaunchAgents",
      `${defaultLabel}.plist`,
    );
    serviceFile(file, defaultLabel, elsewhere);
    const said = reason(ownedService(home, mac(userHome, launchd())));
    expect(said).toContain(elsewhere);
    expect(said).toContain(home.root);
  });

  it("is unknown for a service file that does not say which folder it runs", () => {
    const userHome = scratch();
    const home = defaultHome(userHome);
    linkedFolder(home);
    const file = join(
      userHome,
      "Library",
      "LaunchAgents",
      `${defaultLabel}.plist`,
    );
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "bplist00");
    expect(reason(ownedService(home, mac(userHome, launchd())))).toBe(
      `${file} does not say which folder the service ${defaultLabel} runs, so the host cannot tell whether it is this folder's, ${home.root}. If no host should run as ${defaultLabel}, remove it yourself, then run the command again: ${macSteps(defaultLabel, file)}`,
    );
  });
});

describe("stopping a host's service", () => {
  it.each([3, 112, 113])(
    "takes launchctl exit %i as a service that is not loaded",
    (code) => {
      const userHome = scratch();
      const service = newService(
        defaultHome(userHome),
        mac(
          userHome,
          launchd(() => code),
        ),
      );
      expect(() => service?.stop()).not.toThrow();
    },
  );

  it("refuses when launchd does not stop the service", () => {
    const userHome = scratch();
    const service = newService(
      defaultHome(userHome),
      mac(
        userHome,
        launchd(() => 125),
      ),
    );
    expect(() => service?.stop()).toThrow(
      `launchd did not stop the service ${defaultLabel} (Boot-out failed: 125: refused). Run: launchctl bootout gui/501/${defaultLabel}`,
    );
  });

  it.each([
    [5, false],
    [1, true],
  ])("takes systemctl stop exit %i as refused: %s", (code, refused) => {
    const run: Exec = (_, args) => {
      if (args[1] === "stop")
        throw Object.assign(new Error("failed"), { status: code });
      return "";
    };
    const userHome = scratch();
    const service = newService(new Home(homeFolder({}, "linux", userHome)), {
      platform: "linux",
      env: {},
      userHome,
      accountHome: userHome,
      uid: 1000,
      run,
    });
    if (refused)
      expect(() => service?.stop()).toThrow(
        "systemd did not stop the service marfa-connector-host.service (exit 1). Run: systemctl --user stop marfa-connector-host.service",
      );
    else expect(() => service?.stop()).not.toThrow();
  });
});

describe("installing and uninstalling a host beside another", () => {
  it("keeps the folder and the service file when launchd refuses to stop the service", async () => {
    const userHome = scratch();
    const home = defaultHome(userHome);
    const place = mac(
      userHome,
      launchd(() => 125),
    );
    const { file } = installed(home, place);
    await expect(
      uninstall(home, ownedService(home, place), {}, userHome),
    ).rejects.toThrow(
      /^launchd did not stop the service so\.marfa\.connector-host \(.*\)\. Run: launchctl bootout gui\/501\/so\.marfa\.connector-host Nothing was removed\.$/,
    );
    expect(existsSync(file)).toBe(true);
    expect(existsSync(home.hostKey)).toBe(true);
  });

  it("removes a service file launchd holds no job for, then the folder", async () => {
    const userHome = scratch();
    const home = defaultHome(userHome);
    const run = launchd();
    const place = mac(userHome, run);
    const { file } = installed(home, place);
    await uninstall(home, ownedService(home, place), {}, userHome);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(home.root)).toBe(false);
    expect(run.calls).toContainEqual([
      "launchctl",
      "bootout",
      `gui/501/${defaultLabel}`,
    ]);
  });

  it("stops the recorded service and removes the folder when the service's file is already gone", async () => {
    const userHome = scratch();
    const home = new Home(join(scratch(), "Test Host"));
    const run = launchd();
    const place = mac(userHome, run, home.root);
    const record = installed(home, place);
    rmSync(record.file);
    const owned = ownedService(home, place);
    expect(uninstallPlan(home, owned, userHome)).not.toContainEqual(
      expect.stringContaining("the service"),
    );
    await uninstall(home, owned, {}, userHome);
    expect(existsSync(home.root)).toBe(false);
    expect(run.calls).toContainEqual([
      "launchctl",
      "bootout",
      `gui/501/${record.label}`,
    ]);
  });

  it("installs its own service again when HOME has changed since it was installed", async () => {
    const home = new Home(join(scratch(), "Test Host"));
    const before = installed(home, mac(scratch(), launchd(), home.root));
    // The label is loaded: the host's own service runs it.
    const run = launchd(() => 0, { print: 0 });
    const place = mac(scratch(), run, home.root);
    const next = serviceRecord(home.root, place);
    expect(next?.label).toBe(before.label);
    expect(next?.file).not.toBe(before.file);
    await installing(home, place);
    expect(run.calls).toContainEqual([
      "launchctl",
      "bootstrap",
      "gui/501",
      String(next?.file),
    ]);
    expect(existsSync(before.file)).toBe(false);
  });

  it("refuses a recorded default service whose file is gone while launchd holds its label", async () => {
    const userHome = scratch();
    const home = defaultHome(userHome);
    const record = installed(home, mac(userHome, launchd()));
    rmSync(record.file);
    const run = launchd(() => 0, { print: 0 });
    const place = mac(userHome, run);
    const said = reason(ownedService(home, place));
    expect(said).toContain(`launchd has a job named ${defaultLabel}`);
    expect(said).toContain(
      `If no host should run as ${defaultLabel}, remove it yourself, then run the command again: ${macSteps(defaultLabel, record.file)}`,
    );
    expect(said).toContain(`delete ${home.serviceRecord}`);
    await expect(
      uninstall(home, ownedService(home, place), {}, userHome),
    ).rejects.toThrow("Nothing was removed.");
    expect(run.calls.filter((call) => call[1] !== "print")).toEqual([]);
    expect(existsSync(home.hostKey)).toBe(true);
    // The witness: with the label not loaded, the record's service is still its own.
    expect(ownedService(home, mac(userHome, launchd())).kind).toBe("service");
  });

  it("refuses a recorded default unit whose file is gone while systemd knows it from another file", () => {
    const userHome = scratch();
    const env = { XDG_CONFIG_HOME: join(scratch(), "config") };
    const home = new Home(homeFolder({}, "linux", userHome));
    const record = installed(home, linux(userHome, systemd(), env));
    rmSync(record.file);
    const other = join(scratch(), "marfa-connector-host.service");
    const said = reason(
      ownedService(home, linux(userHome, systemd(other), env)),
    );
    expect(said).toContain(
      `systemd knows the unit marfa-connector-host.service from ${other}`,
    );
    expect(said).toContain(
      "If no host should run as marfa-connector-host.service,",
    );
    expect(said).toContain(`delete ${home.serviceRecord}`);
    for (const known of ["", record.file])
      expect(
        ownedService(home, linux(userHome, systemd(known), env)).kind,
      ).toBe("service");
  });

  it("acts on no service for a copied record that names another host's service", async () => {
    const userHome = scratch();
    const run = launchd();
    const original = new Home(join(scratch(), "Host A"));
    const record = installed(original, mac(userHome, run));
    const copy = new Home(join(scratch(), "Host C"));
    linkedFolder(copy);
    writeFileSync(copy.serviceRecord, readFileSync(original.serviceRecord));
    const place = mac(userHome, run, copy.root);
    const owned = ownedService(copy, place);
    expect(reason(owned)).toContain(original.root);
    expect(reason(owned)).toContain(copy.root);
    expect(() => uninstallPlan(copy, owned, userHome)).toThrow(
      "Nothing was removed.",
    );
    await expect(uninstall(copy, owned, {}, userHome)).rejects.toThrow(
      "Nothing was removed.",
    );
    // Gone, the other host's file shows nothing, and the label is still not this folder's.
    rmSync(record.file);
    expect(reason(ownedService(copy, place))).toContain(
      `this folder's service is ${String(serviceRecord(copy.root, place)?.label)}`,
    );
    expect(run.calls).toEqual([]);
    expect(existsSync(copy.hostKey)).toBe(true);
    expect(existsSync(original.hostKey)).toBe(true);
  });

  it("acts on neither service when a host's folder is renamed and a new host is installed at its old path", async () => {
    const userHome = scratch();
    const run = launchd();
    const old = new Home(join(scratch(), "Host A"));
    const record = installed(old, mac(userHome, run));
    const moved = new Home(join(scratch(), "Host B"));
    renameSync(old.root, moved.root);

    const fromMoved = ownedService(moved, mac(userHome, run, moved.root));
    expect(reason(fromMoved)).toContain(old.root);
    expect(reason(fromMoved)).toContain(moved.root);
    expect(reason(fromMoved)).toContain(
      `If you moved this host from ${old.root}, move it back and uninstall it there.`,
    );
    await expect(uninstall(moved, fromMoved, {}, userHome)).rejects.toThrow(
      "Nothing was removed.",
    );

    const place = mac(userHome, run, old.root);
    const next = newService(old, place);
    if (next === undefined) throw new Error("no service");
    expect(next.label).toBe(record.label);
    let asked = 0;
    await expect(
      install(
        old,
        link,
        printed(),
        {
          owned: ownedService(old, place),
          service: {
            service: next,
            program: { args: ["/node"], home: old.root },
          },
        },
        () => {
          asked += 1;
          return redeem();
        },
      ),
    ).rejects.toThrow(
      `${record.file} runs the host in this folder, ${old.root}, as the service ${record.label}, which ${old.serviceRecord} does not name.`,
    );
    expect(asked).toBe(0);
    expect(run.calls).toEqual([]);
    expect(readFileSync(record.file, "utf8")).toContain(
      `<string>${old.root}</string>`,
    );
    expect(existsSync(moved.hostKey)).toBe(true);
  });

  it("does not stop the default service, nor install the host, when that service runs another folder", async () => {
    const userHome = scratch();
    const run = launchd();
    const home = defaultHome(userHome);
    linkedFolder(home);
    const elsewhere = join(scratch(), "Older Host");
    mkdirSync(elsewhere);
    const file = join(
      userHome,
      "Library",
      "LaunchAgents",
      `${defaultLabel}.plist`,
    );
    serviceFile(file, defaultLabel, elsewhere);
    const place = mac(userHome, run);
    await expect(
      uninstall(home, ownedService(home, place), {}, userHome),
    ).rejects.toThrow("Nothing was removed.");
    await expect(
      install(
        home,
        link,
        printed(),
        { owned: ownedService(home, place) },
        redeem,
      ),
    ).rejects.toThrow("The link was not used.");
    expect(run.calls).toEqual([]);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(home.hostKey)).toBe(true);
  });

  it("deletes the folder a link names, and names that folder, when uninstalled through the link", async () => {
    const userHome = scratch();
    const real = new Home(join(scratch(), "Real Host"));
    linkedFolder(real);
    const through = new Home(join(scratch(), "Linked Host"));
    symlinkSync(real.root, through.root);
    writeServiceRecord(through, "none");
    const owned = ownedService(through, mac(userHome, launchd(), through.root));
    expect(uninstallPlan(through, owned, userHome)).toEqual([
      `the host's folder, with its key, its connectors' keys, their code and the logs: ${realpathSync(real.root)}`,
    ]);
    await uninstall(through, owned, {}, userHome);
    expect(existsSync(real.root)).toBe(false);
  });

  it("installs and uninstalls a test host without touching the default host's label, file or folder", async () => {
    const userHome = scratch();
    const main = defaultHome(userHome);
    installed(main, mac(userHome, launchd()));
    const mainFile = join(
      userHome,
      "Library",
      "LaunchAgents",
      `${defaultLabel}.plist`,
    );
    const mainText = readFileSync(mainFile, "utf8");

    const home = new Home(join(scratch(), "Test Host"));
    const run = launchd();
    const place = mac(userHome, run, home.root);
    const next = newService(home, place);
    if (next === undefined) throw new Error("no service");
    const io = printed();
    await install(
      home,
      link,
      io,
      {
        owned: ownedService(home, place),
        service: {
          service: next,
          program: { args: ["/node"], home: home.root },
        },
      },
      redeem,
      { alive: () => false },
    );
    expect(next.label).toMatch(hashed);
    expect(JSON.parse(readFileSync(home.serviceRecord, "utf8"))).toEqual({
      service: { label: next.label, file: next.file },
    });
    expect(io.lines).toContain(
      `The host runs as the service ${next.label}: ${next.file}`,
    );

    await uninstall(home, ownedService(home, place), {}, userHome);
    expect(existsSync(next.file)).toBe(false);
    expect(existsSync(home.root)).toBe(false);
    // The witness that the calls name a target at all is the hashed label they hold.
    expect(run.calls.flat()).toContainEqual(
      expect.stringContaining(next.label),
    );
    for (const call of run.calls)
      expect(call).not.toContain(`gui/501/${defaultLabel}`);
    expect(readFileSync(mainFile, "utf8")).toBe(mainText);
    expect(existsSync(main.hostKey)).toBe(true);
  });

  it("makes no service call for a host installed and uninstalled with --no-service", async () => {
    const userHome = scratch();
    const home = new Home(join(scratch(), "Test Host"));
    const run = launchd();
    const place = mac(userHome, run, home.root);
    await install(
      home,
      link,
      printed(),
      { owned: ownedService(home, place) },
      redeem,
    );
    expect(JSON.parse(readFileSync(home.serviceRecord, "utf8"))).toEqual({
      service: "none",
    });
    const owned = ownedService(home, place);
    expect(serviceNote(owned, home.root)).toBe(
      "This host was installed with --no-service, so no service is stopped or removed.",
    );
    await uninstall(home, owned, {}, userHome);
    expect(existsSync(home.root)).toBe(false);
    expect(run.calls).toEqual([]);
  });

  it("makes no service call installing the default folder with --no-service when it has no record and no service", async () => {
    const userHome = scratch();
    const home = defaultHome(userHome);
    const run = launchd();
    const io = printed();
    await install(
      home,
      link,
      io,
      { owned: ownedService(home, mac(userHome, run)) },
      redeem,
    );
    expect(run.calls).toEqual([]);
    expect(io.lines.join("\n")).not.toContain("Removed the service");
  });

  it("removes the recorded service when the host is installed again with --no-service", async () => {
    const userHome = scratch();
    const home = new Home(join(scratch(), "Test Host"));
    const run = launchd();
    const place = mac(userHome, run, home.root);
    const record = installed(home, place);
    const io = printed();
    await install(home, link, io, { owned: ownedService(home, place) }, redeem);
    expect(existsSync(record.file)).toBe(false);
    expect(io.lines).toContain(
      `Removed the service ${record.label}: ${record.file}`,
    );
    expect(ownedService(home, place)).toEqual({ kind: "none" });
  });
});

describe("the status of a host's service", () => {
  function linkedDefault(userHome: string): Home {
    const home = defaultHome(userHome);
    mkdirSync(home.root, { recursive: true });
    writeFileSync(
      home.hostJson,
      JSON.stringify({
        origin: "https://marfa.example.com",
        id: "h",
        name: "Mac",
      }),
    );
    writeFileSync(home.hostKey, "marfa_k1_host_secret");
    return home;
  }

  const serviceLines = (home: Home, owned: Owned): string[] => {
    const io = printed();
    status(home, io, owned);
    return io.lines.filter((line) => line.startsWith("Service:"));
  };

  it("names the label, or why there is none", () => {
    const userHome = scratch();
    const home = linkedDefault(userHome);
    const place = mac(userHome, launchd());
    const { file } = installed(home, place);
    expect(serviceLines(home, ownedService(home, place))).toEqual([
      `Service: ${defaultLabel}, ${file}`,
    ]);
    rmSync(file);
    expect(serviceLines(home, ownedService(home, place))).toEqual([
      `Service: ${defaultLabel}, not installed`,
    ]);
    expect(serviceLines(home, { kind: "none" })).toEqual([
      "Service: none, installed with --no-service",
    ]);
    expect(serviceLines(home, { kind: "unrecorded" })).toEqual([
      "Service: none recorded in this folder",
    ]);
    expect(serviceLines(home, { kind: "unsupported" })).toEqual([]);

    const io = printed();
    statusJson(home, io, { kind: "none" });
    expect(
      (JSON.parse(String(io.lines[0])) as { service: unknown }).service,
    ).toEqual({
      installed: false,
      file: null,
      label: null,
      unknown: null,
    });
  });

  it.each(["EACCES", "ELOOP"])(
    "reports the service as unknown when reading it fails with %s",
    (code) => {
      const userHome = scratch();
      const home = linkedDefault(userHome);
      if (code === "EACCES") {
        writeFileSync(home.serviceRecord, "{}");
        chmodSync(home.serviceRecord, 0);
      } else symlinkSync(home.serviceRecord, home.serviceRecord);
      const owned = ownedService(home, mac(userHome, launchd()));
      expect(serviceLines(home, owned)).toEqual([
        expect.stringMatching(new RegExp(`^Service: unknown\\. .*${code}`)),
      ]);
    },
  );

  it("reports the service as unknown, with the reason, when the record cannot be read", () => {
    const userHome = scratch();
    const home = linkedDefault(userHome);
    writeFileSync(home.serviceRecord, "{");
    const owned = ownedService(home, mac(userHome, launchd()));
    const why = `${home.serviceRecord} does not name a service this host installs, so the host cannot tell which service is its own. To go on, delete ${home.serviceRecord} and run the command again.`;
    expect(serviceLines(home, owned)).toEqual([`Service: unknown. ${why}`]);
    const io = printed();
    statusJson(home, io, owned);
    const report = JSON.parse(String(io.lines[0])) as Record<string, unknown>;
    expect(report["linked"]).toBe(true);
    expect(report["service"]).toEqual({
      installed: false,
      file: null,
      label: null,
      unknown: why,
    });
  });
});

function systemd(fragment = ""): Exec & { calls: string[] } {
  const calls: string[] = [];
  const run = (_file: string, args: string[]): string => {
    calls.push(args.join(" "));
    return args.includes("--property=FragmentPath") ? `${fragment}\n` : "";
  };
  return Object.assign(run, { calls });
}

function linux(userHome: string, run: Exec, env: NodeJS.ProcessEnv): Place {
  return {
    platform: "linux",
    env,
    userHome,
    accountHome: userHome,
    uid: 1000,
    run,
  };
}

function installing(
  home: Home,
  place: Place,
  send: typeof fetch = redeem,
  replace = false,
) {
  const next = newService(home, place);
  if (next === undefined) throw new Error("no service");
  return install(
    home,
    link,
    printed(),
    {
      owned: ownedService(home, place),
      service: { service: next, program: { args: ["/node"], home: home.root } },
      replace,
    },
    send,
    { alive: () => false },
  );
}

function defaultPlist(userHome: string): string {
  return join(userHome, "Library", "LaunchAgents", `${defaultLabel}.plist`);
}

describe("a Linux host whose XDG folders are its own", () => {
  it("is not the default host, so it never names marfa-connector-host.service", () => {
    const userHome = scratch();
    const config = join(scratch(), "config");
    const env = {
      XDG_DATA_HOME: join(scratch(), "data"),
      XDG_CONFIG_HOME: config,
    };
    const place = linux(userHome, systemd(), env);
    const moved = serviceRecord(homeFolder(env, "linux", userHome), place);
    expect(moved?.label).toMatch(
      /^marfa-connector-host-[0-9a-f]{12}\.service$/,
    );
    expect(moved?.file).toBe(
      join(config, "systemd", "user", String(moved?.label)),
    );
    expect(serviceRecord(homeFolder({}, "linux", userHome), place)?.label).toBe(
      "marfa-connector-host.service",
    );
  });
});

describe("an install whose service does not load", () => {
  it("removes the file and the record it wrote, so a retry stops nothing", async () => {
    const userHome = scratch();
    const home = new Home(join(scratch(), "Test Host"));
    const failing = launchd(() => 3, { bootstrap: 5 });
    const place = mac(userHome, failing, home.root);
    const file = String(serviceRecord(home.root, place)?.file);
    await expect(installing(home, place)).rejects.toThrow(
      `launchd did not load the service`,
    );
    expect(existsSync(home.serviceRecord)).toBe(false);
    expect(existsSync(file)).toBe(false);
    const retry = launchd();
    await installing(home, mac(userHome, retry, home.root), redeem, true);
    expect(retry.calls.filter((call) => call[1] === "bootout")).toEqual([]);
    expect(existsSync(file)).toBe(true);
  });

  it("puts back the record and the file of its own service it was replacing", async () => {
    const userHome = scratch();
    const home = new Home(join(scratch(), "Test Host"));
    const place = mac(
      userHome,
      launchd(() => 3, { bootstrap: 5 }),
      home.root,
    );
    const { file } = installed(home, place);
    const record = readFileSync(home.serviceRecord, "utf8");
    const text = readFileSync(file, "utf8");
    await expect(installing(home, place)).rejects.toThrow(
      `launchd did not load the service`,
    );
    expect(readFileSync(home.serviceRecord, "utf8")).toBe(record);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("refuses before it uses the link when launchd already holds the label and no file here runs this folder", async () => {
    const userHome = scratch();
    const home = defaultHome(userHome);
    const run = launchd(() => 3, { print: 0 });
    let asked = 0;
    await expect(
      installing(home, mac(userHome, run), () => {
        asked += 1;
        return redeem();
      }),
    ).rejects.toThrow(
      `If no host should run as ${defaultLabel}, run launchctl bootout gui/501/${defaultLabel}, then run the command again.`,
    );
    expect(asked).toBe(0);
    expect(run.calls.filter((call) => call[1] !== "print")).toEqual([]);
  });

  it.each([
    ["a new host", false],
    ["its own service", true],
  ])(
    "refuses before it uses the link to install %s when launchd has no GUI session, as over SSH",
    async (_, own) => {
      const home = new Home(join(scratch(), "Test Host"));
      const userHome = scratch();
      if (own) installed(home, mac(userHome, launchd(), home.root));
      const run = launchd(() => 112, { print: 112 });
      let asked = 0;
      const refused = installing(home, mac(userHome, run, home.root), () => {
        asked += 1;
        return redeem();
      });
      await expect(refused).rejects.toThrow(
        /logged-in session\. The link was not used\..*--no-service/,
      );
      expect(asked).toBe(0);
      expect(run.calls.filter((call) => call[1] !== "print")).toEqual([]);
    },
  );

  it("refuses before it uses the link when systemd knows the unit from another file", async () => {
    const userHome = scratch();
    const env = { XDG_CONFIG_HOME: join(scratch(), "config") };
    const other = join(scratch(), "marfa-connector-host.service");
    writeFileSync(other, "[Service]\n");
    const home = new Home(homeFolder({}, "linux", userHome));
    const run = systemd(other);
    let asked = 0;
    await expect(
      installing(home, linux(userHome, run, env), () => {
        asked += 1;
        return redeem();
      }),
    ).rejects.toThrow(
      `systemd already knows the unit marfa-connector-host.service from ${other}`,
    );
    expect(asked).toBe(0);
    expect(
      run.calls.filter((call) => /enable|restart|stop/.test(call)),
    ).toEqual([]);
    // The witness: a unit systemd knows from no file is installed.
    const free = systemd();
    await installing(home, linux(userHome, free, env));
    expect(free.calls).toContain("--user enable marfa-connector-host.service");
  });
});

describe("a service file that runs this folder but is not in its record", () => {
  it.each([
    ["no record", undefined],
    ["a record of no service", "none"],
    ["a record of its own service", "own"],
  ])(
    "refuses install and uninstall of a folder with %s while the default service runs it",
    async (_, recorded) => {
      const userHome = scratch();
      const run = launchd();
      const home = new Home(join(scratch(), "Test Host"));
      const place = mac(userHome, run, home.root);
      if (recorded === "own") installed(home, place);
      else {
        linkedFolder(home);
        if (recorded === "none") writeServiceRecord(home, "none");
      }
      const file = defaultPlist(userHome);
      serviceFile(file, defaultLabel, home.root);
      expect(reason(ownedService(home, place))).toContain(
        `If no host should run as ${defaultLabel}, remove it yourself, then run the command again: ${macSteps(defaultLabel, file)}`,
      );
      await expect(
        uninstall(home, ownedService(home, place), {}, userHome),
      ).rejects.toThrow("Nothing was removed.");
      let asked = 0;
      await expect(
        installing(home, place, () => {
          asked += 1;
          return redeem();
        }),
      ).rejects.toThrow("The link was not used.");
      expect(asked).toBe(0);
      expect(run.calls).toEqual([]);
      expect(existsSync(file)).toBe(true);
      expect(existsSync(home.hostKey)).toBe(true);
      rmSync(file);
      expect(ownedService(home, place).kind).not.toBe("refused");
    },
  );

  it("names the systemd steps on Linux", () => {
    const userHome = scratch();
    const config = join(scratch(), "config");
    const home = new Home(join(scratch(), "Test Host"));
    linkedFolder(home);
    const file = join(
      config,
      "systemd",
      "user",
      "marfa-connector-host.service",
    );
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, systemdService({ args: ["/node"], home: home.root }));
    expect(
      reason(
        ownedService(
          home,
          linux(userHome, systemd(), { XDG_CONFIG_HOME: config }),
        ),
      ),
    ).toContain(linuxSteps("marfa-connector-host.service", file));
  });
});

describe("the way out of each refusal", () => {
  it.each([
    ["darwin", "launchctl"],
    ["linux", "systemctl"],
  ] as const)(
    "on %s, stops the job only when %s loaded it from the file the printed steps remove",
    (platform, manager) => {
      const userHome = join(scratch(), "O'Brien $HOME");
      mkdirSync(userHome);
      const bin = scratch();
      const log = join(bin, "calls");
      // A stand-in for the service manager: `print` and `show` name the file it loaded the job from, and a stop is logged.
      writeFileSync(
        join(bin, manager),
        manager === "launchctl"
          ? `#!/bin/sh\ncase "$1" in\n  print) [ -n "$LOADED_FROM" ] || exit 113; printf '\\tpath = %s\\n' "$LOADED_FROM";;\n  bootout) echo "bootout $2" >> "$LOG";;\nesac\n`
          : `#!/bin/sh\ncase "$2" in\n  show) printf '%s\\n' "$LOADED_FROM";;\n  disable) echo "disable $4" >> "$LOG";;\nesac\n`,
        { mode: 0o755 },
      );
      const place =
        platform === "darwin"
          ? mac(userHome, launchd())
          : linux(userHome, systemd(), {});
      const service = newService(new Home(join(scratch(), "Test Host")), place);
      if (service === undefined) throw new Error("no service");
      const paste = (loadedFrom: string): string[] => {
        mkdirSync(join(service.file, ".."), { recursive: true });
        writeFileSync(service.file, "");
        rmSync(log, { force: true });
        execFileSync("/bin/sh", ["-c", service.byHand], {
          env: {
            PATH: `${bin}:/usr/bin:/bin`,
            LOADED_FROM: loadedFrom,
            LOG: log,
          },
        });
        expect(existsSync(service.file)).toBe(false);
        return existsSync(log)
          ? readFileSync(log, "utf8").trim().split("\n")
          : [];
      };
      expect(paste(join(scratch(), "Library", "elsewhere.plist"))).toEqual([]);
      expect(paste("")).toEqual([]);
      expect(paste(service.file)).toEqual([
        platform === "darwin"
          ? `bootout gui/501/${service.label}`
          : `disable ${service.label}`,
      ]);
    },
  );

  it("deletes an unreadable record", () => {
    const home = new Home(scratch());
    writeFileSync(home.serviceRecord, "{");
    const place = mac(scratch(), launchd());
    expect(reason(ownedService(home, place))).toContain(
      `delete ${home.serviceRecord}`,
    );
    rmSync(home.serviceRecord);
    expect(ownedService(home, place).kind).toBe("unrecorded");
  });

  it("removes a service file that names no folder", () => {
    const userHome = scratch();
    const home = defaultHome(userHome);
    linkedFolder(home);
    const file = defaultPlist(userHome);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "bplist00");
    const place = mac(userHome, launchd());
    expect(reason(ownedService(home, place))).toContain(
      macSteps(defaultLabel, file),
    );
    rmSync(file);
    expect(ownedService(home, place).kind).toBe("unrecorded");
  });

  it("deletes a copy's record when the host it copies is still there, keeping that host's service", async () => {
    const userHome = scratch();
    const run = launchd();
    const original = new Home(join(scratch(), "Host A"));
    const record = installed(original, mac(userHome, run));
    const copy = new Home(join(scratch(), "Host C"));
    linkedFolder(copy);
    writeFileSync(copy.serviceRecord, readFileSync(original.serviceRecord));
    const place = mac(userHome, run, copy.root);
    const said = reason(ownedService(copy, place));
    expect(said).toContain(`delete ${copy.serviceRecord}`);
    expect(said).not.toContain("move it back");
    rmSync(copy.serviceRecord);
    await uninstall(copy, ownedService(copy, place), {}, userHome);
    expect(existsSync(copy.root)).toBe(false);
    expect(existsSync(record.file)).toBe(true);
    expect(run.calls).toEqual([]);
  });

  it("removes the default service when it runs a folder that is gone", () => {
    const userHome = scratch();
    const home = defaultHome(userHome);
    linkedFolder(home);
    const file = defaultPlist(userHome);
    serviceFile(file, defaultLabel, join(scratch(), "Deleted Host"));
    expect(reason(ownedService(home, mac(userHome, launchd())))).toContain(
      macSteps(defaultLabel, file),
    );
  });

  it("installs at a renamed host's old path once its service is removed by hand", async () => {
    const userHome = scratch();
    const old = new Home(join(scratch(), "Host A"));
    const record = installed(old, mac(userHome, launchd()));
    renameSync(old.root, join(scratch(), "Host B"));
    const place = mac(userHome, launchd(), old.root);
    const said = reason(ownedService(old, place));
    expect(said).toContain(macSteps(record.label, record.file));
    rmSync(record.file);
    await installing(old, place);
    expect(existsSync(record.file)).toBe(true);
  });
});
