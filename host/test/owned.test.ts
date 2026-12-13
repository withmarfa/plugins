import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
  newService,
  ownedService,
  ServiceRefused,
  serviceRecord,
  writeServiceRecord,
  type Exec,
  type Place,
} from "../src/service.js";
import { marfaAnswer, scratch } from "./helpers.js";

const defaultLabel = "so.marfa.connector-host";
const hashed = /^so\.marfa\.connector-host\.[0-9a-f]{12}$/;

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
function launchd(bootout: (target: string) => number = () => 3): Exec & {
  calls: string[][];
} {
  const calls: string[][] = [];
  const run = (file: string, args: string[]): string => {
    calls.push([file, ...args]);
    const [verb, target = ""] = args;
    const status =
      verb === "print" ? 113 : verb === "bootout" ? bootout(target) : 0;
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
  it("is the one its record names", () => {
    const userHome = scratch();
    const home = new Home(scratch());
    const place = mac(userHome, launchd());
    const record = serviceRecord(home.root, place);
    if (record === undefined) throw new Error("no record");
    writeServiceRecord(home, record);
    const owned = ownedService(home, place);
    expect(owned.kind === "service" && owned.service.label).toBe(record.label);
    expect(owned.kind === "service" && owned.service.file).toBe(record.file);
  });

  it("is none for a host installed with --no-service", () => {
    const home = new Home(scratch());
    writeServiceRecord(home, "none");
    expect(ownedService(home, mac(scratch(), launchd()))).toEqual({
      kind: "none",
    });
  });

  it("is the default label for the default folder with no record", () => {
    const userHome = scratch();
    const owned = ownedService(defaultHome(userHome), mac(userHome, launchd()));
    expect(owned.kind === "service" && owned.service.label).toBe(defaultLabel);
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
  ])("refuses a record that %s", (_, service) => {
    const home = new Home(scratch());
    mkdirSync(home.root, { recursive: true });
    writeFileSync(
      home.serviceRecord,
      typeof service === "string" ? service : JSON.stringify({ service }),
    );
    expect(() => ownedService(home, mac(scratch(), launchd()))).toThrow(
      ServiceRefused,
    );
  });
});

describe("stopping a host's service", () => {
  it.each([3, 113])(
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
    linkedFolder(home);
    const place = mac(
      userHome,
      launchd(() => 125),
    );
    const owned = ownedService(home, place);
    const file = owned.kind === "service" ? owned.service.file : "";
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "plist");
    await expect(uninstall(home, owned, {}, userHome)).rejects.toThrow(
      /^launchd did not stop the service so\.marfa\.connector-host \(.*\)\. Run: launchctl bootout gui\/501\/so\.marfa\.connector-host Nothing was removed\.$/,
    );
    expect(existsSync(file)).toBe(true);
    expect(existsSync(home.hostKey)).toBe(true);
  });

  it("removes a service file launchd holds no job for, then the folder", async () => {
    const userHome = scratch();
    const home = defaultHome(userHome);
    linkedFolder(home);
    const run = launchd();
    const owned = ownedService(home, mac(userHome, run));
    const file = owned.kind === "service" ? owned.service.file : "";
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "plist");
    await uninstall(home, owned, {}, userHome);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(home.root)).toBe(false);
    expect(run.calls).toContainEqual([
      "launchctl",
      "bootout",
      `gui/501/${defaultLabel}`,
    ]);
  });

  it("uninstalls a host whose recorded service file is already gone", async () => {
    const userHome = scratch();
    const home = new Home(join(scratch(), "Test Host"));
    linkedFolder(home);
    const run = launchd();
    const place = mac(userHome, run, home.root);
    const record = serviceRecord(home.root, place);
    if (record === undefined) throw new Error("no record");
    writeServiceRecord(home, record);
    const owned = ownedService(home, place);
    expect(uninstallPlan(home, owned, userHome)).not.toContainEqual(
      expect.stringContaining("the service"),
    );
    await uninstall(home, owned, {}, userHome);
    expect(existsSync(home.root)).toBe(false);
  });

  it("installs and uninstalls a test host without touching the default host's label, file or folder", async () => {
    const userHome = scratch();
    const main = defaultHome(userHome);
    linkedFolder(main);
    const mainFile = join(
      userHome,
      "Library",
      "LaunchAgents",
      `${defaultLabel}.plist`,
    );
    mkdirSync(join(mainFile, ".."), { recursive: true });
    writeFileSync(mainFile, "the default host's service");

    const home = new Home(join(scratch(), "Test Host"));
    const run = launchd();
    const place = mac(userHome, run, home.root);
    const next = newService(home, place);
    if (next === undefined) throw new Error("no service");
    const io = printed();
    await install(
      home,
      "https://marfa.example.com/connect#code",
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
    expect(readFileSync(mainFile, "utf8")).toBe("the default host's service");
    expect(existsSync(main.hostKey)).toBe(true);
  });

  it("makes no service call for a host installed and uninstalled with --no-service", async () => {
    const userHome = scratch();
    const home = new Home(join(scratch(), "Test Host"));
    const run = launchd();
    const place = mac(userHome, run, home.root);
    await install(
      home,
      "https://marfa.example.com/connect#code",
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

  it("removes the recorded service when the host is installed again with --no-service", async () => {
    const userHome = scratch();
    const home = new Home(join(scratch(), "Test Host"));
    linkedFolder(home);
    const run = launchd();
    const place = mac(userHome, run, home.root);
    const record = serviceRecord(home.root, place);
    if (record === undefined) throw new Error("no record");
    writeServiceRecord(home, record);
    mkdirSync(join(record.file, ".."), { recursive: true });
    writeFileSync(record.file, "plist");
    const io = printed();
    await install(
      home,
      "https://marfa.example.com/connect#code",
      io,
      { owned: ownedService(home, place) },
      redeem,
    );
    expect(existsSync(record.file)).toBe(false);
    expect(io.lines).toContain(
      `Removed the service ${record.label}: ${record.file}`,
    );
    expect(ownedService(home, place)).toEqual({ kind: "none" });
  });
});

describe("the status of a host's service", () => {
  it("names the label, or why there is none", () => {
    const userHome = scratch();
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
    const lines = (owned: Parameters<typeof status>[2]) => {
      const io = printed();
      status(home, io, owned);
      return io.lines.filter((line) => line.startsWith("Service:"));
    };
    const owned = ownedService(home, mac(userHome, launchd()));
    expect(lines(owned)).toEqual([`Service: ${defaultLabel}, not installed`]);
    expect(lines({ kind: "none" })).toEqual([
      "Service: none, installed with --no-service",
    ]);
    expect(lines({ kind: "unrecorded" })).toEqual([
      "Service: none recorded in this folder",
    ]);
    expect(lines({ kind: "unsupported" })).toEqual([]);

    const io = printed();
    statusJson(home, io, { kind: "none" });
    expect(
      (JSON.parse(String(io.lines[0])) as { service: unknown }).service,
    ).toEqual({
      installed: false,
      file: null,
      label: null,
    });
  });
});
