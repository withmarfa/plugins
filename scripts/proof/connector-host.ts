import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { MarfaClient } from "@withmarfa/client";
import { sandboxWarning } from "@withmarfa/connector-host/sandbox";
import { permissionFlags } from "@withmarfa/connector-host/permission-flags";
import { bundleConnector } from "../bundle-connectors.ts";
import { platformOf, readPin } from "../node-pin.ts";
import {
  archiveDirectory,
  hostArchiveName,
  writeHostRelease,
} from "../release/host-archive.ts";
import { runMarfa } from "../release/plugins.ts";
import { check } from "./check.js";
import { rowsOf } from "./connector.js";
import { makeHostAt, reportedSandboxWarning, setSettings } from "./host.js";
import { installerKeyAt, installPlugin } from "./install.js";
import { serveFeeds } from "./rss.js";

const run = promisify(execFile);
// Compiled into scripts/dist/proof/, three folders below the repository.
const root = resolve(import.meta.dirname, "../../..");
const pinFile = join(root, "host", "node.json");

// The host asks Marfa every minute, so a change reaches it within about that.
async function until(
  done: () => boolean | Promise<boolean>,
  said: () => string,
  seconds = 150,
): Promise<void> {
  for (let tries = 0; tries < seconds; tries += 1) {
    if (await done()) return;
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 1000));
  }
  throw new Error(said());
}

async function archiveHost(work: string, home: string): Promise<string> {
  const version = "0.0.1";
  const platform = platformOf(`${process.platform}-${process.arch}`);
  const launcher = process.env["MARFA_SANDBOX_BIN"];
  const parts =
    platform.startsWith("linux") && launcher
      ? { launcher: await readFile(launcher) }
      : {};
  await writeHostRelease(
    version,
    work,
    { repository: "withmarfa/plugins" },
    parts,
    [platform],
  );
  const stage = join(home, "versions", `.stage-${String(process.pid)}-proof`);
  await mkdir(stage, { recursive: true });
  await run("tar", [
    "-xzf",
    join(work, hostArchiveName(version, platform)),
    "--strip-components=1",
    "-C",
    stage,
  ]);
  await run(join(stage, "bin", archiveDirectory), ["activate", version], {
    env: {
      PATH: process.env["PATH"],
      HOME: work,
      MARFA_CONNECTOR_HOST_HOME: home,
    },
  });
  return join(home, "current", "bin", archiveDirectory);
}

// The host trusts this certificate through `NODE_EXTRA_CA_CERTS`, so the code is fetched over https as a release's would be.
async function certificate(
  work: string,
): Promise<{ key: string; cert: string }> {
  const key = join(work, "code-key.pem");
  const cert = join(work, "code-cert.pem");
  await run("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-keyout",
    key,
    "-out",
    cert,
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
  ]);
  return { key, cert };
}

async function serveCode(
  tls: { key: string; cert: string },
  code: Buffer,
): Promise<{ url: string; asked: () => number; close: () => Promise<void> }> {
  let asked = 0;
  const server = createServer(
    { key: readFileSync(tls.key), cert: readFileSync(tls.cert) },
    (req, res) => {
      if (req.url !== "/rss.mjs") {
        res.writeHead(404).end();
        return;
      }
      asked += 1;
      res.writeHead(200, { "Content-Type": "text/javascript" }).end(code);
    },
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `https://127.0.0.1:${String((server.address() as AddressInfo).port)}/rss.mjs`,
    asked: () => asked,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => {
          done();
        });
      }),
  };
}

class Host {
  private output = "";
  private child: ChildProcess | undefined;
  private exited: Promise<number | null> | undefined;

  constructor(
    private readonly program: string,
    private readonly env: Record<string, string>,
  ) {}

  command(
    args: string[],
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return run(this.program, args, { env: this.env }).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      (error: unknown) => {
        const failed = error as {
          code?: unknown;
          stdout?: string;
          stderr?: string;
        };
        return {
          code: typeof failed.code === "number" ? failed.code : 1,
          stdout: failed.stdout ?? "",
          stderr: failed.stderr ?? "",
        };
      },
    );
  }

  start(extra: Record<string, string> = {}, under: string[] = []): void {
    const [executable, ...args] = [...under, this.program, "run"];
    const child = spawn(executable, args, {
      env: { ...this.env, ...extra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const keep = (chunk: Buffer): void => {
      this.output += chunk.toString();
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    this.exited = new Promise((done) => {
      child.once("close", (code) => {
        done(code);
      });
    });
    this.child = child;
  }

  get log(): string {
    return this.output;
  }

  async connectorPid(plugin: string): Promise<number | undefined> {
    const { stdout } = await this.command(["status"]);
    const found = new RegExp(
      `^${plugin} \\S+: running as process (\\d+)`,
      "m",
    ).exec(stdout);
    return found?.[1] === undefined ? undefined : Number(found[1]);
  }

  async stop(): Promise<number | null> {
    if (this.child === undefined || this.exited === undefined) return null;
    if (this.child.exitCode === null && this.child.signalCode === null)
      this.child.kill("SIGTERM");
    return this.exited;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function proveConnectorHost(
  url: string,
  marfa: MarfaClient,
  manager: MarfaClient,
  socket: string,
): Promise<void> {
  const work = await mkdtemp(join(tmpdir(), "proof-connector-host-"));
  const owner = { MARFA_API_URL: url, MARFA_API_KEY: installerKeyAt(url) };
  const feeds = await serveFeeds();
  let code: Awaited<ReturnType<typeof serveCode>> | undefined;
  let host: Host | undefined;
  try {
    const bundled = await bundleConnector(
      "rss",
      "0.0.1",
      join(work, "bundle"),
      await readPin(pinFile),
      root,
    );
    const bytes = await readFile(bundled.file);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const tls = await certificate(work);
    code = await serveCode(tls, bytes);
    const codeUrl = code.url;
    const installRss = (version: string): Promise<void> =>
      installPlugin(url, "rss", undefined, {
        version,
        edit: async (folder) => {
          const file = join(folder, "plugin.json");
          const plugin = JSON.parse(await readFile(file, "utf8")) as {
            connector: Record<string, unknown>;
          };
          plugin.connector["code"] = {
            url: codeUrl,
            sha256,
            size: bytes.length,
          };
          await writeFile(file, JSON.stringify(plugin, null, 2));
        },
      });
    await installRss("0.0.1");
    await setSettings(url, "rss", {
      rss_feeds: `${feeds.url}/atom.xml`,
      rss_private_hosts: "127.0.0.1",
    });
    const { link, id: hostId } = await makeHostAt(url, "proof machine");
    const home = join(work, "home");
    host = new Host(await archiveHost(work, home), {
      PATH: process.env["PATH"] ?? "",
      HOME: work,
      MARFA_CONNECTOR_HOST_HOME: home,
      NODE_EXTRA_CA_CERTS: tls.cert,
    });
    const running = host;

    await check(
      "connector-host: install redeems the one-time link with no service, keeps the host's key as mode 600 and prints it nowhere; a second install exits 73, and with --replace Marfa refuses the used link; neither changes anything",
      async () => {
        const first = await running.command(["install", link, "--no-service"]);
        const keyFile = join(home, "host.key");
        if (first.code !== 0 || !existsSync(keyFile))
          throw new Error(
            `install exited ${String(first.code)}: ${first.stderr}`,
          );
        const key = readFileSync(keyFile, "utf8");
        const mode = statSync(keyFile).mode & 0o777;
        const again = await running.command(["install", link, "--no-service"]);
        const used = await running.command([
          "install",
          link,
          "--no-service",
          "--replace",
        ]);
        const printed = [first, again, used]
          .map((done) => done.stdout + done.stderr)
          .join("");
        if (
          mode !== 0o600 ||
          printed.includes(key) ||
          again.code !== 73 ||
          used.code !== 1 ||
          readFileSync(keyFile, "utf8") !== key
        )
          throw new Error(
            `mode ${mode.toString(8)}, second install exited ${String(again.code)}: ${again.stderr}, with --replace ${String(used.code)}: ${used.stderr}`,
          );
        return `host.key mode ${mode.toString(8)}; the same link again exited ${String(again.code)}, and with --replace ${String(used.code)}: ${used.stderr.trim()}`;
      },
    );

    const assigned = await manager.PUT("/plugins/{name}/connector", {
      params: { path: { name: "rss" } },
      body: { host: hostId },
    });
    if (assigned.data === undefined)
      throw new Error(
        `assigning rss was refused: ${JSON.stringify(assigned.error)}`,
      );
    const control = async () => {
      const { data, error } = await manager.GET("/plugins/{name}/connector", {
        params: { path: { name: "rss" } },
      });
      if (data === undefined)
        throw new Error(`the control door refused: ${JSON.stringify(error)}`);
      return data;
    };
    const lastRun = async () => {
      const id = (await control()).registration;
      if (id === null) return undefined;
      const { data } = await manager.GET("/connectors");
      return data?.data.find((one) => one.id === id)?.last_run ?? undefined;
    };
    const attention = async (): Promise<string> => {
      const listed = await runMarfa(["--socket", socket, "attention"]);
      if (listed.code !== 0) throw new Error(listed.stderr);
      return listed.stdout;
    };
    const updates = await running.command(["updates", "off"]);
    if (updates.code !== 0) throw new Error(updates.stderr);
    await check(
      "connector-host: while the host cannot check the sandbox, it starts no connector, local status says so, and Marfa shows one failed run with the reason and no path",
      async () => {
        running.start({ TMPDIR: join(work, "absent") });
        try {
          await until(
            async () =>
              running.log.includes("trying again in 10 s") &&
              (await running.command(["status"])).stdout.includes(
                "the host could not check the operating-system sandbox",
              ),
            () => running.log,
          );
          if ((await control()).registration !== null)
            throw new Error(`reported at its first tries:\n${running.log}`);
          await until(
            async () => (await lastRun()) !== undefined,
            () => running.log,
          );
          const told = await lastRun();
          if (
            running.log.includes("started version") ||
            (await control()).host_sandbox !== null
          )
            throw new Error(`a connector started:\n${running.log}`);
          if (
            told?.outcome !== "failed" ||
            told.error?.startsWith(
              "Version 0.0.1 was not started: its host could not check the operating-system sandbox: ",
            ) !== true ||
            told.error.includes(work) ||
            !(await attention()).includes(told.error)
          )
            throw new Error(`Marfa was told ${JSON.stringify(told)}`);
          return `the host tried again with longer waits, RSS never started or had a mode reported, and Marfa shows a failed run: ${told.error}`;
        } finally {
          await running.stop();
        }
      },
    );
    await installRss("0.0.2");
    await check(
      "connector-host: when this machine cannot run the sandbox, the archived host runs RSS and local status shows fallback and the registration describes the reported start",
      async () => {
        // macOS starts no sandbox inside another, even one that allows all.
        const launcher = join(home, "current/lib/sandbox");
        if (process.platform === "darwin")
          running.start({}, [
            "/usr/bin/sandbox-exec",
            "-p",
            "(version 1)(allow default)",
          ]);
        else {
          await rename(launcher, `${launcher}.aside`);
          running.start();
        }
        try {
          await until(
            async () => (await lastRun())?.outcome === "succeeded",
            () => running.log,
          );
          await until(
            async () => {
              const status = await running.command(["status"]);
              return (
                status.stdout.includes("rss 0.0.2: running as process ") &&
                status.stdout.includes(sandboxWarning)
              );
            },
            () => running.log,
          );
          const { degraded } = JSON.parse(
            (await running.command(["status", "--json"])).stdout,
          ) as {
            degraded: {
              reason: string | null;
              connectors: string[];
              sandboxed: boolean;
            } | null;
          };
          if (
            degraded?.connectors.join() !== "rss" ||
            degraded.sandboxed ||
            degraded.reason === null
          )
            throw new Error(
              `status --json did not read as degraded: ${JSON.stringify(degraded)}`,
            );
          const id = (await control()).registration;
          if (!id) throw new Error("RSS has no registration");
          const result = await runMarfa(["connectors", "get", id], {
            env: owner,
          });
          if (
            result.code !== 0 ||
            !result.stdout.includes(reportedSandboxWarning)
          ) {
            throw new Error(
              `registration did not show the warning: ${result.stderr || result.stdout}`,
            );
          }
          return `RSS reported a successful run; host status describes the running process and reads as degraded (${degraded.reason}), and marfa connectors get describes its last reported start`;
        } finally {
          await running.stop();
          if (process.platform !== "darwin")
            await rename(`${launcher}.aside`, launcher);
        }
      },
    );
    await check(
      "connector-host: once the next version runs on a key of its own, Marfa still holds the failed run the host reported on the key before",
      async () => {
        const { data } = await manager.GET("/connectors");
        const runs = await Promise.all(
          (data?.data ?? []).map(({ id }) =>
            manager.GET("/connectors/{id}/runs", { params: { path: { id } } }),
          ),
        );
        const kept = runs
          .flatMap((listed) => listed.data?.data ?? [])
          .filter((one) =>
            one.error?.startsWith("Version 0.0.1 was not started: "),
          );
        if (kept.length !== 1)
          throw new Error(`${JSON.stringify(runs)}\n${running.log}`);
        return `one failed run is kept: ${String(kept[0]?.error)}`;
      },
    );
    const fallbackRun = (await lastRun())?.id;
    await setSettings(url, "rss", { rss_feeds: `${feeds.url}/atom.xml` });
    await check(
      "connector-host: in the sandbox RSS reaches Marfa's port and reports its run, and the host reads as not degraded (its probe found this machine's other ports refused); until the owner sets rss_private_hosts, its feed on this machine is refused",
      async () => {
        running.start();
        try {
          await until(
            async () => {
              const latest = await lastRun();
              return (
                latest !== undefined &&
                latest.id !== fallbackRun &&
                (await control()).host_sandbox?.mode === "on"
              );
            },
            () => running.log,
          );
          const { degraded } = JSON.parse(
            (await running.command(["status", "--json"])).stdout,
          ) as { degraded: unknown };
          if (degraded !== null)
            throw new Error(
              `status --json read as degraded in the sandbox: ${JSON.stringify(degraded)}`,
            );
          const latest = await lastRun();
          const said = await readFile(join(home, "logs", "rss.log"), "utf8");
          const refused = said
            .split("\n")
            .find((line) => line.includes("rss_private_hosts"));
          if (latest?.outcome !== "failed" || refused === undefined)
            throw new Error(
              `the run was ${String(latest?.outcome)}, and its feed on this machine was not refused:\n${said}`,
            );
          return `the sandboxed run reached Marfa and reported ${latest.outcome}: ${String(latest.error)}; its log: ${refused.trim()}`;
        } finally {
          await running.stop();
        }
      },
    );
    const deniedRun = (await lastRun())?.id;
    await setSettings(url, "rss", {
      rss_feeds: `${feeds.url}/atom.xml`,
      rss_private_hosts: "127.0.0.1",
    });
    running.start();
    let pid: number | undefined;

    await check(
      "connector-host: run fetches the plugin's code over https, keeps it only once its SHA-256 matches, mints the connector's key and starts it under the permission model with the key in its environment only, and the connector's run is reported",
      async () => {
        await until(
          async () => {
            const latest = await lastRun();
            if (latest?.outcome !== "succeeded" || latest.id === deniedRun)
              return false;
            const reported = (await control()).host_sandbox;
            return reported?.mode === "on" && reported.warning === null;
          },
          () => `no run was reported:\n${running.log}`,
        );
        // The host writes its status once a second, so it can trail the run.
        await until(
          async () => (pid = await running.connectorPid("rss")) !== undefined,
          () => `status names no process:\n${running.log}`,
          10,
        );
        if (pid === undefined) throw new Error("status names no process");
        const { stdout: args } = await run("ps", [
          "-o",
          "command=",
          "-p",
          String(pid),
        ]);
        const cached = join(home, "connectors", "rss", "code", `${sha256}.mjs`);
        const key = join(home, "connectors", "rss", "key");
        const rows = await rowsOf(marfa, "rss.entry", "rss");
        const status = JSON.parse(
          await readFile(join(home, "status.json"), "utf8"),
        ) as {
          connectors: { plugin: string; launch?: string }[];
        };
        const launch = status.connectors.find(
          (one) => one.plugin === "rss",
        )?.launch;
        const expected =
          process.platform === "darwin"
            ? "/usr/bin/sandbox-exec"
            : realpathSync(join(home, "current/lib/sandbox"));
        if (launch !== expected)
          throw new Error(
            `the installed host used ${String(launch)}, expected ${expected}\n${running.log}`,
          );
        const flags = permissionFlags(realpathSync(cached));
        const missing = flags.filter((flag) => !args.includes(flag));
        if (
          missing.length > 0 ||
          args.includes("--allow-worker") ||
          args.includes("marfa_") ||
          !existsSync(cached) ||
          (statSync(key).mode & 0o777) !== 0o600 ||
          code?.asked() !== 1 ||
          rows.size === 0
        )
          throw new Error(
            `missing ${missing.join(", ")}; fetched ${String(code?.asked())} times; ${String(rows.size)} rows; ${args}`,
          );
        return `launched with ${launch}; fetched once and kept as ${sha256.slice(0, 12)}….mjs; process ${String(pid)} started with ${flags.join(" ").replace(cached, "<code>")}; ${String(rows.size)} rows written`;
      },
    );

    await check(
      "connector-host: the owner's run now reaches the host at its next poll, which wakes the running connector with SIGUSR2, and the run clears the request",
      async () => {
        const before = await lastRun();
        const asked = await runMarfa(["plugins", "run", "rss"], {
          env: owner,
        });
        if (asked.code !== 0)
          throw new Error(`marfa plugins run exited ${String(asked.code)}`);
        await until(
          async () =>
            (await control()).run_requested_at === null &&
            (await lastRun())?.finished_at !== before?.finished_at,
          () => `the request was never cleared:\n${running.log}`,
        );
        const now = await running.connectorPid("rss");
        if (now !== pid || !running.log.includes("so it was woken"))
          throw new Error(
            `process ${String(now)} after ${String(pid)}:\n${running.log}`,
          );
        return `process ${String(pid)} was woken and ran; the request was cleared by its report`;
      },
    );

    await check(
      "connector-host: the interval the owner sets reaches the host at its next poll, which restarts the connector at it once, and clearing it returns the plugin's interval",
      async () => {
        const every = async (): Promise<string> => {
          const now = await running.connectorPid("rss");
          if (now === undefined) return "";
          return (await run("ps", ["-o", "command=", "-p", String(now)]))
            .stdout;
        };
        const restartedAt = async (minutes: number): Promise<void> => {
          await until(
            async () => {
              const now = await running.connectorPid("rss");
              return (
                now !== undefined &&
                now !== pid &&
                (await every()).includes(` --every ${String(minutes)}m`)
              );
            },
            () =>
              `the connector never ran every ${String(minutes)}m:\n${running.log}`,
          );
          pid = await running.connectorPid("rss");
        };
        if (!(await every()).includes(" --every 15m"))
          throw new Error(
            `it did not start at the plugin's 15m:\n${await every()}`,
          );
        const set = await runMarfa(["plugins", "interval", "rss", "30"], {
          env: owner,
        });
        if (set.code !== 0)
          throw new Error(`marfa plugins interval exited ${String(set.code)}`);
        await restartedAt(30);
        const cleared = await runMarfa(
          ["plugins", "interval", "rss", "--default"],
          { env: owner },
        );
        if (cleared.code !== 0)
          throw new Error(
            `marfa plugins interval --default exited ${String(cleared.code)}`,
          );
        await restartedAt(15);
        const restarts =
          running.log.split("its run interval changed").length - 1;
        if (restarts !== 2 || running.log.includes("starts again in"))
          throw new Error(
            `${String(restarts)} interval restarts, or a back-off:\n${running.log}`,
          );
        return "the connector ran every 15m, then every 30m after the owner's setting and every 15m after it was cleared, each time through one stop and start with no back-off";
      },
    );

    await check(
      "connector-host: pausing a connector with a run under way wakes it once and never stops it, the run finishes and reports, and the process then exits 0 on its own, which status shows as paused by the owner",
      async () => {
        // The run reads two feeds one after the other and holds on the second
        // until the host has woken it for the pause, which the host does at
        // its next poll: the first answers late enough that the run is still
        // under way then, inside the connector's own minute for one feed.
        const first = feeds.feeds["/atom.xml"];
        const second = feeds.feeds["/rss.xml"];
        if (first === undefined || second === undefined)
          throw new Error("the proof's feeds are gone");
        const held = (): {
          entered: number;
          open: Promise<void>;
          release: () => void;
        } => {
          let release = (): void => undefined;
          const open = new Promise<void>((done) => {
            release = done;
          });
          return { entered: 0, open, release };
        };
        const early = held();
        const late = held();
        first.gate = early;
        second.gate = late;
        let slow: NodeJS.Timeout | undefined;
        try {
          await setSettings(url, "rss", {
            rss_private_hosts: "127.0.0.1",
            rss_feeds: `${feeds.url}/atom.xml\n${feeds.url}/rss.xml`,
          });
          const before = await lastRun();
          const asked = await runMarfa(["plugins", "run", "rss"], {
            env: owner,
          });
          if (asked.code !== 0)
            throw new Error(`marfa plugins run exited ${String(asked.code)}`);
          await until(
            () => early.entered > 0,
            () => `no run reached the first feed:\n${running.log}`,
          );
          slow = setTimeout(early.release, 20_000);
          await until(
            () => late.entered > 0,
            () => `the run never reached the second feed:\n${running.log}`,
          );
          const paused = await runMarfa(["plugins", "pause", "rss"], {
            env: owner,
          });
          if (paused.code !== 0)
            throw new Error(
              `marfa plugins pause exited ${String(paused.code)}`,
            );
          await until(
            () => running.log.includes("so it was woken to finish the run"),
            () => `the host never woke the connector:\n${running.log}`,
          );
          if (pid === undefined || !alive(pid))
            throw new Error(
              `the connector did not outlive the pause:\n${running.log}`,
            );
          late.release();
          await until(
            async () => {
              const last = await lastRun();
              return (
                last?.finished_at !== before?.finished_at &&
                last?.outcome === "succeeded"
              );
            },
            () => `the run under way did not report:\n${running.log}`,
          );
          await until(
            async () =>
              pid !== undefined &&
              !alive(pid) &&
              (await running.command(["status"])).stdout.includes(
                ": paused by the owner",
              ),
            () => `the connector did not stop itself:\n${running.log}`,
          );
          if (
            running.log.includes("stopping, since the owner paused") ||
            !running.log.includes("while paused, as it stops itself")
          )
            throw new Error(
              `the host stopped it, or did not see it stop itself:\n${running.log}`,
            );
          return `process ${String(pid)} was woken, finished the run under way and reported it, then exited 0 by itself; status says paused by the owner`;
        } finally {
          clearTimeout(slow);
          early.release();
          late.release();
          delete first.gate;
          delete second.gate;
        }
      },
    );

    await check(
      "connector-host: taking the connector off the host deletes its key and code there",
      async () => {
        const off = await manager.PUT("/plugins/{name}/connector", {
          params: { path: { name: "rss" } },
          body: { host: null },
        });
        if (off.data === undefined)
          throw new Error(
            `unassigning was refused: ${JSON.stringify(off.error)}`,
          );
        const folder = join(home, "connectors", "rss");
        await until(
          () => !existsSync(folder),
          () => `the connector's folder is still there:\n${running.log}`,
        );
        const exit = await running.stop();
        if (exit !== 0)
          throw new Error(`the host exited ${String(exit)} on SIGTERM`);
        return `connectors/rss deleted; the host exited ${String(exit)} on SIGTERM`;
      },
    );
  } finally {
    await host?.stop();
    await code?.close();
    await feeds.close();
    await rm(work, { recursive: true, force: true });
  }
}
