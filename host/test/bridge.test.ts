import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AppleBridge,
  appleBridge,
  bridgeArchiveName,
  bridgeExit,
  bridgeLines,
  installedLines,
} from "../src/bridge.js";
import { run } from "../src/commands.js";
import { writeSecret } from "../src/files.js";
import { Home } from "../src/home.js";
import {
  ProofRefused,
  proofName,
  shippedTrust,
  sigstoreProof,
  type ReleaseProof,
} from "../src/proof.js";
import type { Ran, Tool } from "../src/tool.js";
import { dayMs, UpdateRefused, UpdateWaits } from "../src/update.js";
import { marfaAnswer, scratch, sha256, until } from "./helpers.js";
import { fixture } from "./proof-fixtures.js";

interface Info {
  CFBundleShortVersionString: string;
  LSMinimumSystemVersion: string;
  team: string | null;
}

const info = (version: string, over: Partial<Info> = {}): Info => ({
  CFBundleShortVersionString: version,
  LSMinimumSystemVersion: "27.0",
  team: appleBridge.team,
  ...over,
});

const ran = (code: number | undefined, out = "", err = ""): Ran => ({
  code,
  out,
  err,
});

function writeApp(app: string, contents: Info): void {
  mkdirSync(join(app, "Contents"), { recursive: true });
  writeFileSync(join(app, "Contents", "Info.plist"), JSON.stringify(contents));
}

function infoOf(app: string): Info {
  return JSON.parse(
    readFileSync(join(app, "Contents", "Info.plist"), "utf8"),
  ) as Info;
}

const standIn: ReleaseProof = {
  vouch(bundle, expected) {
    const read = JSON.parse(bundle.toString()) as {
      repository: string;
      version: string;
      name: string;
      sha256: string;
    };
    if (read.repository !== expected.repository)
      throw new ProofRefused("its repository is not the release's");
    if (read.version !== expected.version)
      throw new ProofRefused("its tag is not the release's");
    return {
      names: (name, hash) => name === read.name && hash === read.sha256,
    };
  },
};

const downloads = (version: string, name: string): string =>
  `https://github.com/${appleBridge.repository}/releases/download/v${version}/${name}`;
const latest = `https://github.com/${appleBridge.repository}/releases/latest`;

// A Mac, GitHub and a bridge that stand in for the real ones. An app is a folder whose `Info.plist` is JSON.
function mac(over: { platform?: NodeJS.Platform; macOS?: string } = {}) {
  const home = new Home(join(scratch(), "Connector Host"));
  const answers = new Map<string, () => Response | Promise<Response>>();
  const asked: string[] = [];
  const programs: string[] = [];
  const world = {
    home,
    answers,
    asked,
    programs,
    proof: standIn,
    macOS: over.macOS ?? "27.3.1",
    ditto: undefined as Ran | undefined,
    // What the bridge's `install` does, given the app it runs from.
    install: (app: string): Ran | Promise<Ran> => {
      writeApp(bridge.app, infoOf(app));
      return ran(0, "", "Installed.");
    },
    status: ran(2),
    launchd: ran(113),
    release(version: string, app = info(version), proof: object = {}) {
      const name = bridgeArchiveName(version);
      const bytes = JSON.stringify(app);
      answers.set(latest, () => {
        const response = new Response("release");
        Object.defineProperty(response, "url", {
          value: latest.replace("latest", `tag/v${version}`),
        });
        return response;
      });
      answers.set(downloads(version, name), () => new Response(bytes));
      answers.set(
        downloads(version, proofName),
        () =>
          new Response(
            JSON.stringify({
              repository: appleBridge.repository,
              version,
              name,
              sha256: sha256(bytes),
              ...proof,
            }),
          ),
      );
    },
    version: () =>
      existsSync(bridge.app)
        ? infoOf(bridge.app).CFBundleShortVersionString
        : undefined,
  };
  const tool: Tool = async (file, args) => {
    const last = args.at(-1) ?? "";
    switch (file) {
      case "/usr/bin/sw_vers":
        return ran(0, `${world.macOS}\n`);
      case "/usr/bin/plutil": {
        const value = (
          JSON.parse(readFileSync(last, "utf8")) as Record<string, string>
        )[args[1] ?? ""];
        return value === undefined ? ran(1) : ran(0, `${value}\n`);
      }
      case "/usr/bin/codesign": {
        const { team } = infoOf(last);
        if (team === null)
          return ran(1, "", "code object is not signed at all");
        return args.some((arg) => arg.includes(`"${team}"`))
          ? ran(0)
          : ran(3, "", "code failed to satisfy specified code requirement(s)");
      }
      case "/usr/bin/ditto": {
        if (world.ditto !== undefined) return world.ditto;
        writeApp(
          join(last, "Marfa Apple Bridge.app"),
          JSON.parse(readFileSync(args[2] ?? "", "utf8")) as Info,
        );
        return ran(0);
      }
      case "/bin/launchctl":
        return world.launchd;
    }
    const app = file.slice(0, file.indexOf("/Contents/"));
    if (args[0] === "status") return world.status;
    programs.push(args.join(" "));
    if (args[0] === "install") return await world.install(app);
    rmSync(app, { recursive: true });
    return ran(0, "", "Your approvals stay.");
  };
  const bridge = new AppleBridge({
    home,
    platform: over.platform ?? "darwin",
    accountHome: scratch(),
    uid: 501,
    tool,
    source: {
      get proof() {
        return world.proof;
      },
      deadlines: { firstByteMs: 50, totalMs: 200, archiveTotalMs: 200 },
      fetch: (input, init) => {
        const url = input as string;
        asked.push(url);
        const answer = answers.get(url);
        if (answer === undefined)
          return Promise.resolve(new Response(null, { status: 404 }));
        return Promise.race([
          Promise.resolve(answer()),
          new Promise<Response>((_, fail) => {
            init?.signal?.addEventListener("abort", () => {
              fail(new Error("aborted"));
            });
          }),
        ]);
      },
    },
  });
  return Object.assign(world, { bridge });
}

const never = new AbortController().signal;

async function refusal(work: Promise<unknown>): Promise<UpdateRefused> {
  const error: unknown = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof UpdateRefused)) throw new Error("it was not refused");
  return error;
}

describe("installing the Apple bridge", () => {
  it("installs the newest release where there is none, then finds it newest, and clears its staging", async () => {
    const world = mac();
    world.release("0.0.8");
    expect(await world.bridge.install()).toEqual({
      release: "0.0.8",
      newest: "0.0.8",
      updated: true,
    });
    expect(await world.bridge.install()).toEqual({
      release: "0.0.8",
      newest: "0.0.8",
      updated: false,
    });
    expect(world.programs).toEqual(["install"]);
    expect(existsSync(world.home.bridgeStage)).toBe(false);
    expect(
      installedLines(
        { release: "0.0.8", newest: "0.0.8", updated: true },
        await world.bridge.report(),
        world.bridge.program,
      ),
    ).toEqual([
      "The Apple bridge 0.0.8 is installed.",
      "It is off. To turn it on, run:",
      `  '${world.bridge.program}' service on`,
    ]);
  });

  it.each<[string, Partial<Info>, object, string, number]>([
    [
      "another repository's proof",
      {},
      { repository: "someone/else" },
      "its repository",
      77,
    ],
    ["another tag's proof", {}, { version: "0.0.7" }, "its tag", 77],
    ["another file's proof", {}, { name: "other.zip" }, "does not name", 77],
    [
      "an app another team signed",
      { team: "OTHER" },
      {},
      "WithMarfa's team",
      77,
    ],
    ["an app no one signed", { team: null }, {}, "not signed at all", 77],
    [
      "an app of another version",
      { CFBundleShortVersionString: "0.0.6" },
      {},
      "version 0.0.6",
      77,
    ],
    [
      "an app for a newer macOS",
      { LSMinimumSystemVersion: "28.0" },
      {},
      "needs macOS 28.0",
      69,
    ],
  ])(
    "runs nothing of %s, and keeps the copy",
    async (_what, app, proof, why, exit) => {
      const world = mac();
      writeApp(world.bridge.app, info("0.0.7"));
      world.release("0.0.8", info("0.0.8", app), proof);
      const error = await refusal(world.bridge.install());
      expect(error.message).toContain(why);
      expect(bridgeExit(error)).toBe(exit);
      expect(world.programs).toEqual([]);
      expect(world.version()).toBe("0.0.7");
      expect(existsSync(world.home.bridgeStage)).toBe(false);
      expect((await world.bridge.report())?.update_error).toBe(error.message);
    },
  );

  it("refuses GitHub's genuine proof of another repository's release", async () => {
    const world = mac();
    world.release("0.0.41");
    world.answers.set(
      downloads("0.0.41", proofName),
      () => new Response(new Uint8Array(fixture("v0.0.41.sigstore.json"))),
    );
    world.proof = sigstoreProof(shippedTrust());
    const error = await refusal(world.bridge.install());
    expect(error.message).toContain("does not hold");
    expect(world.programs).toEqual([]);
  });

  it("says that there is no release to install yet when the newest holds no files", async () => {
    const world = mac();
    world.release("0.0.7");
    world.answers.delete(downloads("0.0.7", proofName));
    const error = await refusal(world.bridge.install());
    expect(error.message).toContain(
      "no release of the Apple bridge to install",
    );
    expect(bridgeExit(error)).toBe(1);
  });

  it.each<[string, (world: ReturnType<typeof mac>) => void, string]>([
    [
      "GitHub limits its requests",
      (world) =>
        world.answers.set(latest, () => new Response(null, { status: 429 })),
      "429",
    ],
    [
      "the download is cut",
      (world) =>
        world.answers.set(
          downloads("0.0.8", bridgeArchiveName("0.0.8")),
          () =>
            new Response(
              new ReadableStream({
                start(body) {
                  body.enqueue(new Uint8Array([1]));
                  body.error(new Error("terminated"));
                },
              }),
            ),
        ),
      "terminated",
    ],
    [
      "the download never starts",
      (world) =>
        world.answers.set(
          downloads("0.0.8", bridgeArchiveName("0.0.8")),
          () => new Promise(() => undefined),
        ),
      "did not answer",
    ],
    [
      "the disk fills while it unpacks",
      (world) => {
        world.ditto = ran(1, "", "No space left on device");
      },
      "No space left",
    ],
  ])("changes nothing and tries again when %s", async (_what, go, why) => {
    const world = mac();
    writeApp(world.bridge.app, info("0.0.7"));
    world.release("0.0.8");
    go(world);
    const error = await refusal(world.bridge.daily({}, never));
    expect(error).toBeInstanceOf(UpdateWaits);
    expect(error.message).toContain(why);
    expect(world.programs).toEqual([]);
    expect(existsSync(world.home.bridgeStage)).toBe(false);
    world.ditto = undefined;
    world.release("0.0.8");
    await world.bridge.daily({}, never);
    expect(world.version()).toBe("0.0.8");
    expect((await world.bridge.report())?.update_error).toBeNull();
  });

  it("lets one install run at a time", async () => {
    const world = mac();
    world.release("0.0.8");
    let finish: (ran: Ran) => void = () => undefined;
    world.install = () =>
      new Promise((done) => {
        finish = done;
      });
    const first = refusal(world.bridge.install());
    await until(() => world.programs.length === 1);
    writeApp(world.bridge.app, info("0.0.7"));
    for (const second of [
      world.bridge.install(),
      world.bridge.daily({}, never),
      world.bridge.remove(),
    ])
      expect((await refusal(second)).message).toContain("Another command");
    expect(world.programs).toEqual(["install"]);
    finish(ran(1));
    await first;
  });

  it.each<[string, Ran, number, boolean]>([
    ["fails", ran(1, "", "The disk is full."), 1, true],
    ["refuses", ran(3, "", "Another app's bridge runs."), 77, false],
    ["puts the previous copy back", ran(4, "", "It runs again."), 76, false],
    [
      "runs past its time",
      ran(undefined, "", "It did not finish within 240 seconds."),
      1,
      true,
    ],
  ])(
    "passes on what the bridge says when its install %s",
    async (_what, answer, exit, soon) => {
      const world = mac();
      writeApp(world.bridge.app, info("0.0.7"));
      world.release("0.0.8");
      world.install = () => answer;
      const now = Date.now();
      const error = await refusal(world.bridge.daily({}, never, now));
      expect(error.message).toContain(answer.err);
      expect(bridgeExit(error)).toBe(exit);
      const tried = world.programs.length;
      await world.bridge
        .daily({}, never, now + dayMs / 2)
        .catch(() => undefined);
      expect(world.programs.length - tried).toBe(soon ? 1 : 0);
      const report = await world.bridge.report();
      expect(report?.update_error).toContain(answer.err);
      await world.bridge.daily({}, never, now + dayMs).catch(() => undefined);
      expect(world.programs.length).toBeGreaterThan(tried);
    },
  );

  it("finishes an install that stopped once its copy was in place", async () => {
    const world = mac();
    world.release("0.0.8");
    const whole = world.install;
    world.install = (app) => {
      writeApp(world.bridge.app, infoOf(app));
      return ran(undefined, "", "It did not finish.");
    };
    await refusal(world.bridge.install());
    expect(world.version()).toBe("0.0.8");
    world.install = whole;
    await world.bridge.daily({}, never);
    expect(world.programs).toEqual(["install", "install"]);
    await world.bridge.install();
    expect(world.programs).toHaveLength(2);
  });
});

describe("the daily check of the Apple bridge", () => {
  it("updates a copy once a day, and not while updates are off, when install still does", async () => {
    const world = mac();
    writeApp(world.bridge.app, info("0.0.7"));
    world.release("0.0.8");
    mkdirSync(world.home.root, { recursive: true });
    writeFileSync(world.home.hostJson, JSON.stringify({ updates: false }));
    await world.bridge.daily({}, never);
    expect(world.asked).toEqual([]);
    expect((await world.bridge.install()).updated).toBe(true);
    writeFileSync(world.home.hostJson, "{}");
    world.release("0.0.9");
    const now = Date.now();
    await world.bridge.daily({}, never, now);
    expect(world.version()).toBe("0.0.9");
    const requests = world.asked.length;
    await world.bridge.daily({}, never, now + dayMs / 2);
    expect(world.asked).toHaveLength(requests);
    // The next round starts a day later, and can reach the bridge sooner than this one did.
    await world.bridge.daily({}, never, now + dayMs - 1500);
    expect(world.asked).toHaveLength(requests + 1);
  });

  it("asks GitHub nothing where there is no copy, or one that another team signed", async () => {
    const world = mac();
    world.release("0.0.8");
    await world.bridge.daily({}, never);
    writeApp(world.bridge.app, info("0.0.7", { team: "OTHER" }));
    await world.bridge.daily({}, never);
    expect(world.asked).toEqual([]);
    expect(bridgeExit(await refusal(world.bridge.install()))).toBe(77);
    expect(bridgeExit(await refusal(world.bridge.remove()))).toBe(77);
    const report = await world.bridge.report();
    expect(report === null ? [] : bridgeLines(report)).toContain(
      "  WithMarfa's team did not sign it, so this host leaves it alone.",
    );
  });

  it("leaves a newer copy, and says so", async () => {
    const world = mac();
    writeApp(world.bridge.app, info("0.0.10"));
    world.release("0.0.9");
    await world.bridge.daily({}, never);
    expect(world.programs).toEqual([]);
    const report = await world.bridge.report();
    expect(report === null ? [] : bridgeLines(report)).toContain(
      "  It is newer than the newest release, 0.0.9, so it stays.",
    );
  });

  it("never installs again a copy removed while its update was downloading", async () => {
    const world = mac();
    writeApp(world.bridge.app, info("0.0.7"));
    world.release("0.0.8");
    const archive = downloads("0.0.8", bridgeArchiveName("0.0.8"));
    const answer = world.answers.get(archive);
    world.answers.set(archive, () => {
      rmSync(world.bridge.app, { recursive: true });
      return answer?.() ?? new Response();
    });
    await refusal(world.bridge.daily({}, never));
    expect(world.programs).toEqual([]);
  });
});

describe("the Apple bridge's status and removal", () => {
  it("reads the bridge's own status, and launchd's for a copy that has none", async () => {
    const world = mac();
    expect(await world.bridge.report()).toBeNull();
    writeApp(world.bridge.app, info("0.0.8"));
    world.status = ran(0, JSON.stringify({ service: "off", running: false }));
    expect(await world.bridge.report()).toEqual({
      version: "0.0.8",
      path: world.bridge.app,
      signed_by_withmarfa: true,
      service: "off",
      running: false,
      newest: null,
      update_error: null,
    });
    world.status = ran(2, "", "usage");
    world.launchd = ran(0, `program = ${world.bridge.program}\n\tpid = 412\n`);
    expect(await world.bridge.report()).toMatchObject({
      service: null,
      running: true,
    });
  });

  it("removes the copy with the bridge's own uninstall, with no host linked", async () => {
    const world = mac();
    expect(await world.bridge.remove()).toBeUndefined();
    writeApp(world.bridge.app, info("0.0.7"));
    expect(await world.bridge.remove()).toBe("Your approvals stay.");
    expect(world.programs).toEqual(["uninstall"]);
    expect(world.bridge.present).toBe(false);
  });

  it.each([
    [{ platform: "linux" as const }, "this system is linux"],
    [{ macOS: "26.4" }, "this Mac runs 26.4"],
  ])("says that it needs a Mac with macOS 27, given %o", async (over, why) => {
    const world = mac(over);
    for (const work of [world.bridge.install(), world.bridge.remove()]) {
      const error = await refusal(work);
      expect(error.message).toContain(why);
      expect(bridgeExit(error)).toBe(69);
    }
    expect(world.asked).toEqual([]);
    expect(existsSync(world.home.root)).toBe(false);
  });
});

describe("the bridge's check in run", () => {
  const linked = (): Home => {
    const home = new Home(join(scratch(), "Connector Host"));
    writeSecret(home.hostKey, "marfa_k1_host_secret");
    writeFileSync(
      home.hostJson,
      JSON.stringify({
        origin: "https://marfa.example.com",
        id: "host-1",
        name: "Studio Mac",
      }),
    );
    return home;
  };

  const running = async (
    maintain: () => Promise<
      { kind: "stay" } | { kind: "updated"; version: string }
    >,
    maintainBridge: () => Promise<void>,
  ): Promise<{ log: string; exit: number }> => {
    const home = linked();
    let stop = (): void => undefined;
    const stopped = new Promise<void>((done) => {
      stop = done;
    });
    const exit = run({
      home,
      env: {},
      execPath: process.execPath,
      stopped,
      version: "0.0.1",
      tickMs: 10,
      maintain,
      maintainBridge,
      send: () =>
        Promise.resolve(
          marfaAnswer(200, {
            id: "host-1",
            name: "Studio Mac",
            connectors: [],
          }),
        ),
    });
    await Promise.race([
      exit,
      until(() =>
        readFileSync(home.hostLog, "utf8").includes("update the Apple bridge"),
      ),
    ]);
    stop();
    return { exit: await exit, log: readFileSync(home.hostLog, "utf8") };
  };

  it("follows the host's own, whether that went through or not, and its failure stops nothing", async () => {
    for (const maintain of [
      () => Promise.resolve({ kind: "stay" as const }),
      () => Promise.reject(new Error("offline")),
    ]) {
      const { exit, log } = await running(maintain, () =>
        Promise.reject(new Error("the bridge failed")),
      );
      expect(exit).toBe(0);
      expect(log).toContain(
        "could not update the Apple bridge: the bridge failed",
      );
    }
  });

  it("is left to the new release when the host updated itself", async () => {
    let checks = 0;
    const { exit } = await running(
      () => Promise.resolve({ kind: "updated", version: "0.0.2" }),
      () => {
        checks += 1;
        return Promise.resolve();
      },
    );
    expect(exit).toBe(75);
    expect(checks).toBe(0);
  });
});
