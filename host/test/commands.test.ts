import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AlreadyLinked,
  commandLink,
  install,
  logs,
  Refused,
  run,
  setUpdates,
  status,
  uninstall,
  uninstallPlan,
  type FolderWait,
  type InstallTarget,
  type Io,
} from "../src/commands.js";
import { writeSecret } from "../src/files.js";
import { sandboxWarning } from "../src/sandbox.js";
import { Home } from "../src/home.js";
import { LinkRefused } from "../src/link.js";
import { takeLock } from "../src/lock.js";
import { RedeemRefused } from "../src/marfa.js";
import { ServiceRefused, type Owned, type Service } from "../src/service.js";
import { updatesOff } from "../src/update.js";
import { assigned, marfaAnswer, scratch, until } from "./helpers.js";

function printed(): Io & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
  };
}

const redeemed = (key = "marfa_k1_host_secret") =>
  marfaAnswer(201, {
    host: { id: "host-1", name: "Studio Mac" },
    key,
    key_id: "key-1",
  });

function freshHome(): Home {
  return new Home(join(scratch(), "Connector Host"));
}

function recordingService(
  folder: string,
  pid?: number,
  stopped: () => void = () => undefined,
): Service & { calls: string[] } {
  const calls: string[] = [];
  const label = "so.marfa.connector-host";
  const file = join(folder, `${label}.plist`);
  return {
    calls,
    label,
    file,
    byHand: "",
    check: () => undefined,
    install(program) {
      calls.push(`install ${program.args.join(" ")}`);
      writeFileSync(file, "service");
      return [];
    },
    stop() {
      calls.push("stop");
      stopped();
    },
    start() {
      calls.push("start");
    },
    remove() {
      calls.push("remove");
      stopped();
      rmSync(file, { force: true });
    },
    pid() {
      return pid;
    },
    runs: () => undefined,
  };
}

const unsupported: Owned = { kind: "unsupported" };

const bare: InstallTarget = { owned: { kind: "unrecorded" } };

const replacing: InstallTarget = { ...bare, replace: true };

function owning(service: Service): Owned {
  return { kind: "service", service };
}

function serving(service: Service, args = ["/node"]): InstallTarget {
  return {
    owned: owning(service),
    service: { service, program: { args, home: "/host" } },
  };
}

// The test's own process stands in for the run that holds the lock, so it never exits: say it has.
const exited: FolderWait = { alive: () => false };

// A monotonic clock that moves ten seconds each time it is read, so a wait for the folder runs out after a few tries.
function leaping(): { monotonic: () => number } {
  let at = 0;
  return { monotonic: () => (at += 10_000) };
}

function contents(folder: string): [string, string | null][] {
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const path = join(folder, name);
      return [
        name,
        statSync(path).isFile() ? readFileSync(path, "utf8") : null,
      ];
    });
}

function holdLock(home: Home): () => void {
  mkdirSync(home.root, { recursive: true });
  const taken = takeLock(home.lock);
  if (!("lock" in taken)) throw new Error("the lock is held");
  return () => {
    taken.lock.release();
  };
}

describe("installing the connector host", () => {
  it.each([
    ["not a link", LinkRefused],
    ["http://marfa.example.com/connect#code", LinkRefused],
  ])("writes nothing for %s", async (link, refusal) => {
    const home = freshHome();
    let asked = 0;
    const send: typeof fetch = () => {
      asked += 1;
      return Promise.resolve(redeemed());
    };
    await expect(install(home, link, printed(), bare, send)).rejects.toThrow(
      refusal,
    );
    expect(asked).toBe(0);
    expect(existsSync(home.root)).toBe(false);
  });

  it("writes nothing for a link Marfa refuses as used or expired", async () => {
    const home = freshHome();
    const send: typeof fetch = () =>
      Promise.resolve(
        marfaAnswer(404, { error: { code: "connector_link_not_found" } }),
      );
    await expect(
      install(
        home,
        "https://marfa.example.com/connect#old",
        printed(),
        bare,
        send,
      ),
    ).rejects.toThrow(RedeemRefused);
    expect(existsSync(home.root)).toBe(false);
  });

  it("leaves the link unused and the machine as it was when no service can be installed", async () => {
    const home = freshHome();
    const service = recordingService(scratch());
    service.check = () => {
      throw new ServiceRefused("no systemd here");
    };
    let asked = 0;
    await expect(
      install(
        home,
        "https://marfa.example.com/connect#code",
        printed(),
        serving(service),
        () => {
          asked += 1;
          return Promise.resolve(redeemed());
        },
      ),
    ).rejects.toThrow("no systemd here");
    expect(asked).toBe(0);
    expect(service.calls).toEqual([]);
    expect(existsSync(home.root)).toBe(false);
  });

  it("keeps the instance and identity, and the key as mode 600 in a file of its own", async () => {
    const home = freshHome();
    const io = printed();
    const service = recordingService(scratch());
    await install(
      home,
      "https://marfa.example.com/connect#code",
      io,
      serving(service, ["/node", "--disable-sigusr1", "/main.js"]),
      () => Promise.resolve(redeemed()),
    );
    expect(JSON.parse(readFileSync(home.hostJson, "utf8"))).toEqual({
      origin: "https://marfa.example.com",
      id: "host-1",
      name: "Studio Mac",
    });
    expect(readFileSync(home.hostKey, "utf8")).toBe("marfa_k1_host_secret");
    expect(statSync(home.hostKey).mode & 0o777).toBe(0o600);
    expect(readFileSync(home.hostJson, "utf8")).not.toContain(
      "marfa_k1_host_secret",
    );
    expect(io.lines.join("\n")).not.toContain("marfa_k1_host_secret");
    expect(service.calls).toEqual([
      "stop",
      "install /node --disable-sigusr1 /main.js",
    ]);
  });

  it("changes nothing over a linked host, says which, and redeems nothing", async () => {
    const home = await linked();
    writeSecret(home.key("rss"), "marfa_k1_rss");
    const before = contents(home.root);
    const service = recordingService(scratch());
    let asked = 0;
    const refused = install(
      home,
      "https://other.example.com/connect#two",
      printed(),
      serving(service),
      () => {
        asked += 1;
        return Promise.resolve(redeemed("marfa_k1_second"));
      },
    );
    await expect(refused).rejects.toBeInstanceOf(AlreadyLinked);
    await expect(refused).rejects.toThrow(
      [
        'This host is already linked: "Studio Mac" to https://marfa.example.com. Nothing was changed, and the new link was not used.',
        "To replace it, which deletes every connector's key and code on this machine, run the same install command with --replace.",
        "To keep it and only update the host, run: marfa-connector-host update",
      ].join("\n"),
    );
    expect(asked).toBe(0);
    expect(service.calls).toEqual([]);
    expect(contents(home.root)).toEqual(before);
  });

  it("refuses a host linked while it waited for the folder, and starts the service again", async () => {
    const home = freshHome();
    const service = recordingService(scratch(), undefined, () => {
      writeSecret(home.hostKey, "marfa_k1_first");
      writeFileSync(
        home.hostJson,
        JSON.stringify({ origin: "https://first.example", id: "a", name: "A" }),
      );
    });
    writeFileSync(service.file, "service");
    mkdirSync(home.root, { recursive: true });
    let asked = 0;
    await expect(
      install(
        home,
        "https://marfa.example.com/connect#two",
        printed(),
        serving(service),
        () => {
          asked += 1;
          return Promise.resolve(redeemed("marfa_k1_second"));
        },
      ),
    ).rejects.toBeInstanceOf(AlreadyLinked);
    expect(asked).toBe(0);
    expect(service.calls).toEqual(["stop", "start"]);
    expect(readFileSync(home.hostKey, "utf8")).toBe("marfa_k1_first");
    expect(existsSync(home.lock)).toBe(false);
  });

  const record = JSON.stringify({ origin: "https://old.example", id: "o" });
  const whole = JSON.stringify({
    origin: "https://old.example",
    id: "o",
    name: "Old",
  });

  it.each([
    ["no host.json", undefined, "old"],
    ["a host.json that is not JSON", "{", "old"],
    ["a host.json with a field missing", record, "old"],
    ["no key", whole, undefined],
    ["an empty key", whole, "\n"],
  ])("installs over a folder with %s", async (_, hostJson, key) => {
    const home = freshHome();
    mkdirSync(home.root, { recursive: true });
    if (hostJson !== undefined) writeFileSync(home.hostJson, hostJson);
    if (key !== undefined) writeSecret(home.hostKey, key);
    await install(
      home,
      "https://marfa.example.com/connect#code",
      printed(),
      bare,
      () => Promise.resolve(redeemed()),
    );
    expect(readFileSync(home.hostKey, "utf8")).toBe("marfa_k1_host_secret");
  });

  it("replaces the identity on a new link and deletes every connector's key and code", async () => {
    const home = freshHome();
    await install(
      home,
      "https://marfa.example.com/connect#one",
      printed(),
      bare,
      () => Promise.resolve(redeemed("marfa_k1_first")),
    );
    writeSecret(home.key("rss"), "marfa_k1_rss");
    mkdirSync(home.code("rss"), { recursive: true });
    writeFileSync(home.codeFile("rss", "a".repeat(64)), "code");
    await install(
      home,
      "https://marfa.example.com/connect#two",
      printed(),
      replacing,
      () => Promise.resolve(redeemed("marfa_k1_second")),
    );
    expect(readFileSync(home.hostKey, "utf8")).toBe("marfa_k1_second");
    expect(existsSync(home.connectors)).toBe(false);
  });

  it("refuses while a run it would not stop uses the folder, and redeems nothing", async () => {
    const home = await linked();
    writeSecret(home.key("rss"), "marfa_k1_rss");
    const release = holdLock(home);
    let asked = 0;
    const send: typeof fetch = () => {
      asked += 1;
      return Promise.resolve(redeemed("marfa_k1_second"));
    };
    const elsewhere = recordingService(scratch(), process.pid + 1);
    for (const service of [bare, serving(elsewhere)])
      await expect(
        install(
          home,
          "https://marfa.example.com/connect#two",
          printed(),
          { ...service, replace: true },
          send,
        ),
      ).rejects.toThrow("Stop the running host first");
    expect(asked).toBe(0);
    expect(elsewhere.calls).toEqual([]);
    expect(readFileSync(home.hostKey, "utf8")).toBe("marfa_k1_host_secret");
    expect(readFileSync(home.key("rss"), "utf8")).toBe("marfa_k1_rss");
    release();
  });

  it("stops the service's own run before it writes the new identity", async () => {
    const home = await linked();
    writeSecret(home.key("rss"), "marfa_k1_rss");
    const release = holdLock(home);
    let keyWhenStopped: string | undefined;
    const service = recordingService(scratch(), process.pid, () => {
      keyWhenStopped = readFileSync(home.hostKey, "utf8");
      release();
    });
    await install(
      home,
      "https://marfa.example.com/connect#two",
      printed(),
      { ...serving(service), replace: true },
      () => {
        service.calls.push("redeem");
        return Promise.resolve(redeemed("marfa_k1_second"));
      },
      exited,
    );
    expect(service.calls).toEqual(["stop", "redeem", "install /node"]);
    expect(keyWhenStopped).toBe("marfa_k1_host_secret");
    expect(readFileSync(home.hostKey, "utf8")).toBe("marfa_k1_second");
    expect(existsSync(home.connectors)).toBe(false);
  });

  it("redeems nothing and starts the service again when its run does not stop, or the link is refused", async () => {
    const home = await linked();
    writeSecret(home.key("rss"), "marfa_k1_rss");
    const release = holdLock(home);
    const service = recordingService(scratch(), process.pid);
    writeFileSync(service.file, "service");
    let asked = 0;
    const send: typeof fetch = () => {
      asked += 1;
      return Promise.resolve(redeemed("marfa_k1_second"));
    };
    const target = { ...serving(service), replace: true };
    await expect(
      install(
        home,
        "https://marfa.example.com/connect#two",
        printed(),
        target,
        send,
        leaping(),
      ),
    ).rejects.toThrow(
      `Stop the running host first: marfa-connector-host run, process ${String(process.pid)}, still uses ${home.root}. Once it has stopped, run marfa-connector-host install --replace again with the same link, which was not used.`,
    );
    expect(asked).toBe(0);
    expect(service.calls).toEqual(["stop", "start"]);
    expect(readFileSync(home.hostKey, "utf8")).toBe("marfa_k1_host_secret");
    expect(readFileSync(home.key("rss"), "utf8")).toBe("marfa_k1_rss");
    expect(takeLock(home.lock)).toEqual({ holder: process.pid });
    release();
    // Refused by Marfa once the lock is free: the service starts again too.
    await expect(
      install(
        home,
        "https://marfa.example.com/connect#two",
        printed(),
        target,
        () =>
          Promise.resolve(
            marfaAnswer(404, { error: { code: "connector_link_not_found" } }),
          ),
      ),
    ).rejects.toThrow(RedeemRefused);
    expect(service.calls).toEqual(["stop", "start", "stop", "start"]);
    expect(readFileSync(home.hostKey, "utf8")).toBe("marfa_k1_host_secret");
    expect(existsSync(home.lock)).toBe(false);
    // The witness: with the lock free, the link is redeemed.
    await install(
      home,
      "https://marfa.example.com/connect#two",
      printed(),
      target,
      send,
    );
    expect(asked).toBe(1);
    expect(readFileSync(home.hostKey, "utf8")).toBe("marfa_k1_second");
  });

  it("keeps the old identity and connectors when a new link is refused", async () => {
    const home = freshHome();
    await install(
      home,
      "https://marfa.example.com/connect#one",
      printed(),
      bare,
      () => Promise.resolve(redeemed("marfa_k1_first")),
    );
    writeSecret(home.key("rss"), "marfa_k1_rss");
    await expect(
      install(
        home,
        "https://marfa.example.com/connect#two",
        printed(),
        replacing,
        () =>
          Promise.resolve(
            marfaAnswer(404, { error: { code: "connector_link_not_found" } }),
          ),
      ),
    ).rejects.toThrow(RedeemRefused);
    expect(readFileSync(home.hostKey, "utf8")).toBe("marfa_k1_first");
    expect(readFileSync(home.key("rss"), "utf8")).toBe("marfa_k1_rss");
  });

  it("keeps updates turned off when it links again", async () => {
    const home = freshHome();
    mkdirSync(home.root, { recursive: true });
    writeFileSync(
      home.hostJson,
      `${JSON.stringify({ origin: "https://old.example", id: "old", name: "Old", updates: false }, null, 2)}\n`,
    );
    await install(
      home,
      "https://marfa.example.com/connect#code",
      printed(),
      bare,
      () => Promise.resolve(redeemed()),
    );
    expect(JSON.parse(readFileSync(home.hostJson, "utf8"))).toEqual({
      origin: "https://marfa.example.com",
      id: "host-1",
      name: "Studio Mac",
      updates: false,
    });
  });

  it("links again when host.json is not JSON, and leaves updates on", async () => {
    const home = freshHome();
    mkdirSync(home.root, { recursive: true });
    writeFileSync(home.hostJson, "{");
    await install(
      home,
      "https://marfa.example.com/connect#code",
      printed(),
      bare,
      () => Promise.resolve(redeemed()),
    );
    expect(JSON.parse(readFileSync(home.hostJson, "utf8"))).toEqual({
      origin: "https://marfa.example.com",
      id: "host-1",
      name: "Studio Mac",
    });
  });
});

describe("turning the daily update check off and on", () => {
  it("writes the choice into host.json, which the service reads at each check, keeping the rest", async () => {
    const home = await linked();
    const before = JSON.parse(readFileSync(home.hostJson, "utf8")) as object;
    const io = printed();
    setUpdates(home, false, io);
    expect(JSON.parse(readFileSync(home.hostJson, "utf8"))).toEqual({
      ...before,
      updates: false,
    });
    expect(updatesOff(home.root)).toBe(true);
    expect(io.lines.join("\n")).toContain("off");
    setUpdates(home, true, io);
    expect(JSON.parse(readFileSync(home.hostJson, "utf8"))).toEqual({
      ...before,
      updates: true,
    });
    expect(updatesOff(home.root)).toBe(false);
  });

  it("refuses on a host that is not linked", () => {
    const home = freshHome();
    expect(() => {
      setUpdates(home, false, printed());
    }).toThrow("not linked yet");
    expect(existsSync(home.hostJson)).toBe(false);
  });
});

async function linked(): Promise<Home> {
  const home = freshHome();
  await install(
    home,
    "https://marfa.example.com/connect#code",
    printed(),
    bare,
    () => Promise.resolve(redeemed()),
  );
  return home;
}

const ours = "019f0000-0000-7000-8000-000000000001";
const another = "019f0000-0000-7000-8000-000000000002";

function answering(now: { instance: string; accepts: boolean }): typeof fetch {
  return (input) => {
    const { pathname } = new URL((input as Request).url);
    if (pathname === "/connector-hosts/redeem")
      return Promise.resolve(redeemed());
    if (pathname === "/")
      return Promise.resolve(
        marfaAnswer(200, { name: "Marfa", instance_id: now.instance }),
      );
    return Promise.resolve(
      now.accepts
        ? marfaAnswer(200, {
            id: "host-1",
            name: "Studio Mac",
            connectors: [assigned("rss", "0.0.1", undefined)],
          })
        : marfaAnswer(401, { error: { code: "unauthorized" } }),
    );
  };
}

describe("running the connector host", () => {
  it("refuses to run before it is linked", async () => {
    await expect(
      run({
        home: freshHome(),
        env: {},
        execPath: process.execPath,
        stopped: new Promise(() => undefined),
      }),
    ).rejects.toThrow("not linked yet");
  });

  it("refuses a second run on one folder", async () => {
    const home = await linked();
    let stop = (): void => undefined;
    const first = run({
      home,
      env: {},
      execPath: process.execPath,
      stopped: new Promise((done) => {
        stop = done;
      }),
      send: () =>
        Promise.resolve(
          marfaAnswer(200, {
            id: "host-1",
            name: "Studio Mac",
            connectors: [],
          }),
        ),
      tickMs: 10,
    });
    await until(() => existsSync(home.status));
    const second = run({
      home,
      env: {},
      execPath: process.execPath,
      stopped: new Promise(() => undefined),
    });
    await expect(second).rejects.toThrow(Refused);
    await expect(second).rejects.toThrow(
      `Another marfa-connector-host run, process ${String(process.pid)}, already uses`,
    );
    stop();
    await expect(first).resolves.toBe(0);
    expect(existsSync(home.lock)).toBe(false);
  });

  it("ends its process promptly when stopped while a connector's code is being fetched", async () => {
    const home = freshHome();
    const tls = scratch();
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        join(tls, "key.pem"),
        "-out",
        join(tls, "cert.pem"),
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    // Code that starts to arrive and then never ends.
    let reached = false;
    const silent = createHttpsServer(
      {
        key: readFileSync(join(tls, "key.pem")),
        cert: readFileSync(join(tls, "cert.pem")),
      },
      (_request, response) => {
        reached = true;
        response.writeHead(200, { "Content-Type": "text/javascript" });
        response.write("// the first bytes\n");
      },
    );
    await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
    const codePort = (silent.address() as AddressInfo).port;
    const marfa = createHttpServer((request, response) => {
      const answer = marfaAnswer(200, {
        id: "host-1",
        name: "Studio Mac",
        connectors: [
          assigned("rss", "0.0.1", {
            url: `https://127.0.0.1:${String(codePort)}/rss.mjs`,
            sha256: "a".repeat(64),
            size: 100,
          }),
        ],
      });
      response.writeHead(
        request.url === "/connector-hosts/self" ? 200 : 404,
        Object.fromEntries(answer.headers),
      );
      void answer.text().then((text) => response.end(text));
    });
    await new Promise<void>((done) => marfa.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${String((marfa.address() as AddressInfo).port)}`;
    try {
      mkdirSync(home.root, { recursive: true });
      writeFileSync(
        home.hostJson,
        JSON.stringify({ origin, id: "host-1", name: "Studio Mac" }),
      );
      writeSecret(home.hostKey, "marfa_k1_host_secret");
      const child = spawn(
        process.execPath,
        [resolve(import.meta.dirname, "../dist/main.js"), "run"],
        {
          env: {
            PATH: process.env["PATH"],
            MARFA_CONNECTOR_HOST_HOME: home.root,
            NODE_EXTRA_CA_CERTS: join(tls, "cert.pem"),
          },
          stdio: "ignore",
        },
      );
      const exited = new Promise<number | null>((done) =>
        child.once("exit", (code) => {
          done(code);
        }),
      );
      await until(() => reached, "the host never asked for the code");
      child.kill("SIGTERM");
      const ended = await Promise.race([
        exited,
        new Promise<"still running">((done) =>
          setTimeout(() => {
            done("still running");
          }, 15_000),
        ),
      ]);
      if (ended === "still running") child.kill("SIGKILL");
      expect(ended).toBe(0);
    } finally {
      silent.close();
      silent.closeAllConnections();
      marfa.close();
      marfa.closeAllConnections();
    }
  });

  it("exits 0 and deletes every connector's key once Marfa refuses the host's key", async () => {
    const home = await linked();
    writeSecret(home.key("rss"), "marfa_k1_rss");
    writeFileSync(home.instanceId, `${ours}\n`);
    const exit = await run({
      home,
      env: {},
      execPath: process.execPath,
      stopped: new Promise(() => undefined),
      send: answering({ instance: ours, accepts: false }),
      tickMs: 10,
    });
    expect(exit).toBe(0);
    expect(existsSync(home.connectors)).toBe(false);
    expect(readFileSync(home.hostLog, "utf8")).toContain(
      "install with a new link: marfa-connector-host install '<link>' --replace",
    );
  });

  it("goes on with its own key when it is started again once a Marfa that refused it by mistake accepts it", async () => {
    const home = await linked();
    writeFileSync(home.instanceId, `${ours}\n`);
    const now = { instance: ours, accepts: false };
    const start = (stopped: Promise<void>) =>
      run({
        home,
        env: {},
        execPath: process.execPath,
        stopped,
        send: answering(now),
        tickMs: 10,
      });
    expect(await start(new Promise(() => undefined))).toBe(0);
    expect(readFileSync(home.hostLog, "utf8")).toContain(
      "put that right and start this host again instead: it kept its own key",
    );

    now.accepts = true;
    let stop = (): void => undefined;
    const again = start(
      new Promise((done) => {
        stop = done;
      }),
    );
    await until(() => {
      const io = printed();
      status(home, io, { kind: "unrecorded" });
      return io.lines.join("\n").includes("rss 0.0.1");
    });
    stop();
    expect(await again).toBe(0);
  });
});

describe("a host whose folder another run takes over", () => {
  it("stops, exits 0 so that no service starts it again, and leaves the other's files", async () => {
    const home = await linked();
    const running = run({
      home,
      env: {},
      execPath: process.execPath,
      stopped: new Promise(() => undefined),
      send: () => Promise.reject(new Error("offline")),
      tickMs: 10,
    });
    await until(() => existsSync(home.status));
    writeFileSync(home.lock, "another run's");
    expect(await running).toBe(0);
    expect(readFileSync(home.lock, "utf8")).toBe("another run's");
    expect(existsSync(home.status)).toBe(true);
  });
});

describe("a host whose Marfa another server answers for", () => {
  it("keeps running and keeps every key, and says what answered in status", async () => {
    const home = await linked();
    writeSecret(home.key("rss"), "marfa_k1_rss");
    let stop = (): void => undefined;
    const running = run({
      home,
      env: {},
      execPath: process.execPath,
      stopped: new Promise((done) => {
        stop = done;
      }),
      send: () =>
        Promise.resolve(new Response("<h1>Sign in</h1>", { status: 401 })),
      tickMs: 10,
    });
    await until(() => existsSync(home.status));
    const io = printed();
    status(home, io, { kind: "unrecorded" });
    stop();
    expect(await running).toBe(0);
    expect(io.lines.join("\n")).toContain(
      "Could not reach Marfa: https://marfa.example.com answered 401, but not as Marfa",
    );
    expect(readFileSync(home.key("rss"), "utf8")).toBe("marfa_k1_rss");
  });
});

describe("a host whose address another Marfa answers at", () => {
  function running(home: Home, now: Parameters<typeof answering>[0]) {
    let stop = (): void => undefined;
    const exit = run({
      home,
      env: {},
      execPath: process.execPath,
      stopped: new Promise((done) => {
        stop = done;
      }),
      send: answering(now),
      tickMs: 10,
    });
    const says = async (words: string): Promise<string> => {
      let said = "";
      await until(() => {
        const io = printed();
        status(home, io, { kind: "unrecorded" });
        said = io.lines.join("\n");
        return said.includes(words);
      }, `status never said ${words}`);
      return said;
    };
    return {
      says,
      stop: () => {
        stop();
        return exit;
      },
    };
  }

  it("stays, keeps every key and says so, and goes on once its own Marfa answers", async () => {
    const home = await linked();
    const own = running(home, { instance: ours, accepts: true });
    await own.says("rss 0.0.1");
    await own.stop();
    expect(readFileSync(home.instanceId, "utf8")).toBe(`${ours}\n`);
    writeSecret(home.key("rss"), "marfa_k1_rss");

    const wrong = running(home, { instance: another, accepts: false });
    const said = await wrong.says(
      "Could not reach Marfa: another Marfa answers at https://marfa.example.com",
    );
    expect(said).toContain(
      "Start the one it is linked to on its own data again",
    );
    expect(said).not.toContain("No connector is assigned");
    expect(await wrong.stop()).toBe(0);
    expect(readFileSync(home.hostKey, "utf8")).toBe("marfa_k1_host_secret");
    expect(readFileSync(home.key("rss"), "utf8")).toBe("marfa_k1_rss");

    const back = running(home, { instance: ours, accepts: true });
    await back.says("rss 0.0.1");
    await back.stop();
    expect(readFileSync(home.key("rss"), "utf8")).toBe("marfa_k1_rss");
  });

  it("stays when it is refused before it has learned which Marfa it is linked to", async () => {
    const home = await linked();
    writeSecret(home.key("rss"), "marfa_k1_rss");
    const host = running(home, { instance: ours, accepts: false });
    await host.says("does not know which Marfa it is linked to");
    expect(await host.stop()).toBe(0);
    expect(existsSync(home.instanceId)).toBe(false);
    expect(readFileSync(home.key("rss"), "utf8")).toBe("marfa_k1_rss");
  });

  it("belongs to the new Marfa once it is installed with a link of that one's", async () => {
    const home = await linked();
    writeFileSync(home.instanceId, `${ours}\n`);
    const now = { instance: another, accepts: true };
    await install(
      home,
      "https://marfa.example.com/connect#new",
      printed(),
      replacing,
      answering(now),
    );
    expect(existsSync(home.instanceId)).toBe(false);
    const host = running(home, now);
    await host.says("rss 0.0.1");
    await host.stop();
    expect(readFileSync(home.instanceId, "utf8")).toBe(`${another}\n`);
  });
});

describe("the connector host's status, logs and uninstall", () => {
  it("says the host is not running, and prints no key", async () => {
    const home = await linked();
    const io = printed();
    status(home, io, unsupported);
    expect(io.lines).toEqual([
      'Host "Studio Mac" (host-1) for https://marfa.example.com',
      `Files: ${home.root}`,
      "Daily update check: on",
      "Not running.",
    ]);
  });

  it("prints what a running host wrote of each connector, and no key", async () => {
    const home = await linked();
    writeFileSync(
      home.status,
      JSON.stringify({
        pid: process.pid,
        polledAt: "2026-11-23T09:00:00.000Z",
        connectors: [
          {
            plugin: "rss",
            version: "0.0.1",
            state: "running",
            detail: "running",
            everyMinutes: 15,
            pid: 4242,
            since: "2026-11-23T08:59:00.000Z",
          },
          {
            plugin: "github",
            version: "0.0.3",
            state: "stopped",
            detail: "waiting to start again",
            everyMinutes: 90,
            lastExit: "exited 1 (it failed) at 2026-11-23T08:59:30.000Z",
            nextStart: "2026-11-23T09:00:10.000Z",
          },
        ],
      }),
    );
    const taken = takeLock(home.lock);
    const io = printed();
    status(home, io, unsupported);
    if ("lock" in taken) taken.lock.release();
    expect(io.lines[2]).toBe("Daily update check: on");
    expect(io.lines.slice(3)).toEqual([
      `Running as process ${String(process.pid)}.`,
      "Last asked Marfa at 2026-11-23T09:00:00.000Z.",
      "rss 0.0.1: running as process 4242 since 2026-11-23T08:59:00.000Z",
      "  runs every 15 minutes",
      "github 0.0.3: waiting to start again",
      "  runs every 90 minutes",
      "  last exit: exited 1 (it failed) at 2026-11-23T08:59:30.000Z",
      "  next start: 2026-11-23T09:00:10.000Z",
    ]);
    expect(io.lines.join("\n")).not.toContain("marfa_k1");
  });

  it("prints no interval line for a status file written by an older host", async () => {
    const home = await linked();
    writeFileSync(
      home.status,
      JSON.stringify({
        pid: process.pid,
        polledAt: "2026-11-23T09:00:00.000Z",
        connectors: [
          {
            plugin: "rss",
            version: "0.0.1",
            state: "running",
            detail: "running",
            pid: 4242,
            since: "2026-11-23T08:59:00.000Z",
          },
        ],
      }),
    );
    const taken = takeLock(home.lock);
    const io = printed();
    status(home, io, unsupported);
    if ("lock" in taken) taken.lock.release();
    expect(io.lines.join("\n")).not.toContain("runs every");
    expect(io.lines.join("\n")).not.toContain("undefined");
  });

  it("shows the running host's fallback warning after the status command updates", async () => {
    const home = await linked();
    writeFileSync(
      home.status,
      JSON.stringify({
        pid: process.pid,
        polledAt: "2026-11-23T09:00:00.000Z",
        connectors: [
          {
            plugin: "rss",
            version: "0.0.1",
            state: "running",
            detail: "running",
            everyMinutes: 15,
            pid: 4242,
            since: "2026-11-23T08:59:00.000Z",
            launch: "/previous-release/lib/node",
            sandboxed: false,
            sandboxReason:
              "sandbox-exec: sandbox_apply: Operation not permitted",
          },
          {
            plugin: "github",
            version: "0.0.3",
            state: "running",
            detail: "running",
            everyMinutes: 5,
            pid: 4243,
            since: "2026-11-23T08:59:00.000Z",
            launch: "/usr/bin/sandbox-exec",
            sandboxed: true,
          },
        ],
      }),
    );
    const taken = takeLock(home.lock);
    const io = printed();
    status(home, io, unsupported);
    if ("lock" in taken) taken.lock.release();
    expect(io.lines.slice(3)).toEqual([
      `Running as process ${String(process.pid)}.`,
      "Last asked Marfa at 2026-11-23T09:00:00.000Z.",
      "Degraded: rss runs without the operating-system sandbox (sandbox-exec: sandbox_apply: Operation not permitted).",
      "rss 0.0.1: running as process 4242 since 2026-11-23T08:59:00.000Z",
      "  runs every 15 minutes",
      sandboxWarning,
      "github 0.0.3: running as process 4243 since 2026-11-23T08:59:00.000Z",
      "  runs every 5 minutes",
    ]);
  });

  it("reads as degraded while connectors run in a sandbox that falls short, and says how", async () => {
    const home = await linked();
    const running = (plugin: string, pid: number) => ({
      plugin,
      version: "0.0.1",
      state: "running",
      detail: "running",
      pid,
      since: "2026-11-23T08:59:00.000Z",
      launch: "/usr/bin/sandbox-exec",
      sandboxed: true,
      sandboxReason:
        "the sandbox did not refuse a port of this machine it does not allow",
    });
    writeFileSync(
      home.status,
      JSON.stringify({
        pid: process.pid,
        polledAt: "2026-11-23T09:00:00.000Z",
        connectors: [running("rss", 4242), running("podcasts", 4243)],
      }),
    );
    const taken = takeLock(home.lock);
    const io = printed();
    status(home, io, unsupported);
    if ("lock" in taken) taken.lock.release();
    expect(io.lines[5]).toBe(
      "Degraded: rss, podcasts run in the operating-system sandbox, but the sandbox did not refuse a port of this machine it does not allow.",
    );
    expect(io.lines.join("\n")).not.toContain(sandboxWarning);
  });

  it("prints the host's log or one connector's", async () => {
    const home = await linked();
    const io = printed();
    logs(home, "rss", io);
    expect(io.lines).toEqual(["rss has written no log yet."]);
    mkdirSync(home.logs, { recursive: true });
    writeFileSync(home.pluginLog("rss"), "one\ntwo\n");
    logs(home, "rss", io);
    expect(io.lines.at(-1)).toBe("one\ntwo");
  });

  it("refuses to uninstall while a run the service does not own uses the folder", async () => {
    const home = await linked();
    const release = holdLock(home);
    const service = recordingService(scratch(), process.pid + 1);
    for (const one of [bare.owned, owning(service)])
      await expect(uninstall(home, one)).rejects.toThrow(
        "Stop the running host first",
      );
    expect(service.calls).toEqual([]);
    expect(existsSync(home.hostKey)).toBe(true);
    release();
    // The witness: once it has stopped, the folder goes.
    await uninstall(home, owning(service));
    expect(existsSync(home.root)).toBe(false);
  });

  it("removes nothing when the service's own run does not stop, and says what to run", async () => {
    const home = await linked();
    const release = holdLock(home);
    const service = recordingService(scratch(), process.pid);
    writeFileSync(service.file, "service");
    await expect(uninstall(home, owning(service), leaping())).rejects.toThrow(
      `Stop the running host first: marfa-connector-host run, process ${String(process.pid)}, still uses ${home.root}. Once it has stopped, run marfa-connector-host uninstall again.`,
    );
    expect(service.calls).toEqual(["stop"]);
    expect(existsSync(service.file)).toBe(true);
    expect(existsSync(home.hostKey)).toBe(true);
    release();
  });

  it("stops the service's own run and removes the folder only once its process has exited", async () => {
    const home = await linked();
    const release = holdLock(home);
    const service = recordingService(scratch(), process.pid, release);
    const asked: boolean[] = [];
    // The run frees its lock at once but its process exits a few looks later.
    let looks = 3;
    await uninstall(home, owning(service), {
      alive: (pid) => {
        expect(pid).toBe(process.pid);
        asked.push(existsSync(home.hostKey));
        return --looks > 0;
      },
    });
    expect(asked).toEqual([true, true, true]);
    expect(service.calls).toEqual(["stop", "remove"]);
    expect(existsSync(home.root)).toBe(false);
  });

  it("removes nothing when the service's own run frees the folder but its process does not exit", async () => {
    const home = await linked();
    const release = holdLock(home);
    const service = recordingService(scratch(), process.pid, release);
    writeFileSync(service.file, "service");
    await expect(
      uninstall(home, owning(service), { ...leaping(), alive: () => true }),
    ).rejects.toThrow(
      `Stop the running host first: marfa-connector-host run, process ${String(process.pid)}, still uses ${home.root}. Once it has stopped, run marfa-connector-host uninstall again.`,
    );
    expect(service.calls).toEqual(["stop"]);
    expect(existsSync(service.file)).toBe(true);
    expect(existsSync(home.hostKey)).toBe(true);
    expect(existsSync(home.lock)).toBe(false);
  });

  it("says what it removes, then removes the service and the whole folder", async () => {
    const home = await linked();
    writeSecret(home.key("rss"), "marfa_k1_rss");
    const service = recordingService(scratch());
    writeFileSync(service.file, "service");
    expect(uninstallPlan(home, owning(service))).toEqual([
      `the service so.marfa.connector-host, ${service.file}`,
      `the host's folder, with its key, its connectors' keys, their code and the logs: ${realpathSync(home.root)}`,
    ]);
    await uninstall(home, owning(service));
    expect(service.calls).toEqual(["stop", "remove"]);
    expect(existsSync(home.root)).toBe(false);
    expect(uninstallPlan(home, bare.owned)).toEqual([]);
    expect(readdirSync(join(home.root, ".."))).toEqual([]);
  });

  it("removes the command only when it points inside this install", async () => {
    const home = await linked();
    const userHome = scratch();
    mkdirSync(join(userHome, ".local", "bin"), { recursive: true });
    const link = commandLink(userHome);
    symlinkSync(join(home.root, "bin", "marfa-connector-host"), link);
    expect(uninstallPlan(home, bare.owned, userHome)).toEqual([
      `the command, ${link}`,
      `the host's folder, with its key, its connectors' keys, their code and the logs: ${realpathSync(home.root)}`,
    ]);
    await uninstall(home, bare.owned, {}, userHome);
    expect(() => readlinkSync(link)).toThrow();

    const other = await linked();
    const outside = join(scratch(), "marfa-connector-host");
    symlinkSync(outside, link);
    expect(uninstallPlan(other, bare.owned, userHome)).toEqual([
      `the host's folder, with its key, its connectors' keys, their code and the logs: ${realpathSync(other.root)}`,
    ]);
    await uninstall(other, bare.owned, {}, userHome);
    expect(readlinkSync(link)).toBe(outside);
    expect(existsSync(other.root)).toBe(false);
  });
});
