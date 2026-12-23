import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createClient, type paths } from "@withmarfa/client";

export type Minted =
  paths["/keys"]["post"]["responses"]["201"]["content"]["application/json"];
import { request } from "node:http";
import { type MadeHost, rememberManager } from "./host.js";
import { rememberInstaller } from "./install.js";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const run = promisify(execFile);

const root = resolve(import.meta.dirname, "../../..");

const release = join(root, "vendor/marfa-server");
const hooked = join(root, "vendor/marfa-server-hooks");

const owner = {
  username: "proof-owner",
  password: "throwaway-proof-owner-password",
};

export const enrichmentPollMs = 1000;

export interface Booted {
  url: string;
  key: string;
  managementKey: string;
  server: string;
}

// A name is the proof's to choose, never the shell's: the server warns of a `MARFA_` name it does not know, and an inherited telemetry setting would make a throwaway instance report.
function inherited(name: string): boolean {
  return (
    name.startsWith("MARFA_") ||
    name.startsWith("OTEL_") ||
    name === "API_KEY_SALT"
  );
}

async function descendants(pid: number): Promise<number[]> {
  let found: number[] = [];
  try {
    const { stdout } = await run("pgrep", ["-P", String(pid)]);
    for (const child of stdout.split("\n").filter((line) => line !== "")) {
      found = [...found, ...(await descendants(Number(child))), Number(child)];
    }
  } catch {
    // pgrep answers 1 when the process has no children.
  }
  return found;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class ProofServer {
  // The released server refuses to start with `connectorHoldMs`; `hooks` boots the server with test hooks and no tuning.
  constructor(
    private readonly connectorHoldMs?: number,
    private readonly hooks = connectorHoldMs !== undefined,
  ) {}
  private dir: string | undefined;
  private controlDir: string | undefined;
  private socketPath: string | undefined;
  private child: ChildProcess | undefined;
  private output = "";
  private stopped: Promise<void> | undefined;

  async boot(): Promise<Booted> {
    const program = await this.program();
    const version = (await run(program, ["--version"])).stdout.trim();
    this.dir = await mkdtemp(join(tmpdir(), "plugins-proof-"));
    // A socket path has a short limit, and a temporary folder here can pass it.
    this.controlDir = await mkdtemp(
      join(await realpath("/tmp"), "marfa-proof-control-"),
    );
    this.socketPath = join(this.controlDir, "marfa.sock");
    const url = await this.start(program);
    await this.claim();
    const key = await this.mintKey({
      label: "connector proof",
      source: "core-proof",
      permissions: [
        "keys.mint",
        "items.purge",
        "webhooks.manage",
        "grants.manage",
        "audit.read",
        "config.manage",
        "schema.write",
      ],
      type_permissions: { "*": "write" },
      extension_permissions: { "*": "write" },
      edge_permissions: { "*": "write" },
      metadata_permissions: { "*": "write" },
      profile_permissions: { "*": "read" },
    });
    // Installing a plugin with a connector takes connectors.manage, which
    // the working key does not hold, so the reach of its reads stays as it is.
    const installer = await this.mintKey({
      label: "connector proof installer",
      source: "proof-installer",
      permissions: ["schema.write", "connectors.manage"],
      type_permissions: { "*": "write" },
      extension_permissions: {},
      edge_permissions: { "*": "write" },
      metadata_permissions: {},
      profile_permissions: {},
    });
    rememberInstaller(url, installer.key);
    const management = await this.mintKey({
      label: "connector proof reports",
      source: "proof-reports",
      permissions: ["connectors.manage", "keys.manage"],
      type_permissions: {},
      extension_permissions: {},
      edge_permissions: {},
      metadata_permissions: {},
      profile_permissions: {},
    });
    rememberManager(url, management.key, (name) => this.makeHost(name));
    const client = createClient({ baseUrl: url, credential: key.key });
    const current = await client.GET("/keys/current");
    if (current.data === undefined)
      throw new Error("the working key was refused");
    return {
      url,
      key: key.key,
      managementKey: management.key,
      server: version,
    };
  }

  private async program(): Promise<string> {
    const hooks = this.hooks;
    const named =
      process.env[hooks ? "MARFA_HOOKS_SERVER_BIN" : "MARFA_SERVER_BIN"];
    const fetched = hooks ? hooked : release;
    if (named !== undefined && named !== "") return resolve(named);
    const pin = (
      await readFile(resolve(root, "scripts/monorepo.commit"), "utf8")
    ).trim();
    const held = await readFile(join(fetched, "commit"), "utf8").catch(
      () => undefined,
    );
    if (held?.trim() !== pin) {
      throw new Error(
        `${relative(root, fetched)} holds ${held?.trim() ?? "no server"}, the pin is ${pin}; run scripts/monorepo.sh${hooks ? " hooks" : ""}`,
      );
    }
    return join(fetched, "marfa-server");
  }

  private async start(program: string): Promise<string> {
    if (this.dir === undefined || this.socketPath === undefined)
      throw new Error("the server has no folder");
    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (!inherited(name)) env[name] = value;
    }
    env["OTEL_SDK_DISABLED"] = "true";
    env["MARFA_DATABASE_PATH"] = join(this.dir, "marfa.db");
    env["MARFA_BLOB_PATH"] = join(this.dir, "blobs");
    env["MARFA_PORT"] = "0";
    env["MARFA_LISTEN_HOST"] = "127.0.0.1";
    env["MARFA_CONTROL_SOCKET"] = this.socketPath;
    if (this.hooks) env["MARFA_TEST_HOOKS"] = "true";
    if (this.connectorHoldMs !== undefined) {
      env["MARFA_TEST_TUNING"] =
        `connector_hold_ms=${String(this.connectorHoldMs)}`;
    }
    const child = spawn(program, [], {
      cwd: this.dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    const exited = new Promise<never>((_, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        reject(
          new Error(
            `the server exited (${String(code ?? signal)}) before answering /health:\n${this.log()}`,
          ),
        );
      });
    });
    exited.catch(() => undefined);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        this.output += chunk;
      });
    }
    const listening = (async (): Promise<string> => {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && child.exitCode === null) {
        const port = /Marfa server listening on port (\d+)/.exec(
          this.output,
        )?.[1];
        if (port !== undefined) return `http://127.0.0.1:${port}`;
        await new Promise((done) => setTimeout(done, 100));
      }
      throw new Error(`the server never said it was listening:\n${this.log()}`);
    })();
    const url = await Promise.race([listening, exited]);
    const health = await fetch(`${url}/health`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!health.ok)
      throw new Error(`/health answered ${String(health.status)}`);
    return url;
  }

  private log(): string {
    return this.output.replace(
      /(setup|recovery) code: [A-Z2-7-]+/g,
      "$1 code: [redacted]",
    );
  }

  private async claim(): Promise<void> {
    const claimed = await this.overSocket(
      "POST",
      "/_control/setup/claim",
      owner,
    );
    if (typeof (claimed as { username?: unknown }).username !== "string")
      throw new Error("the owner claim returned no owner");
  }

  get socket(): string {
    if (this.socketPath === undefined)
      throw new Error("the server was never booted");
    return this.socketPath;
  }

  // Fixture provisioning uses the server's private control socket; connector and public proof requests use the published SDK.
  async mintKey(body: Record<string, unknown>): Promise<Minted> {
    const minted = (await this.overSocket("POST", "/keys", body)) as Minted;
    if (typeof minted.id !== "string" || typeof minted.key !== "string")
      throw new Error("local key provisioning returned no key");
    return minted;
  }

  async updateKey(id: string, body: Record<string, unknown>): Promise<void> {
    await this.overSocket("PATCH", `/keys/${encodeURIComponent(id)}`, body);
  }

  // Marfa makes a host for a recent sign-in or this socket, never for a key.
  private async makeHost(name: string): Promise<MadeHost> {
    const made = (await this.overSocket("POST", "/connector-hosts", {
      name,
    })) as { host?: { id?: unknown }; link?: unknown; code?: unknown };
    const id = made.host?.id;
    if (
      typeof id !== "string" ||
      typeof made.link !== "string" ||
      typeof made.code !== "string"
    )
      throw new Error("making a host returned no link");
    return { id, link: made.link, code: made.code };
  }

  async armFault(name: string, arg: string): Promise<void> {
    await this.overSocket("PUT", "/_control/test/faults", { name, arg });
  }

  // Runs the job that ends a type's feed window, over items first made `days`
  // older in the database: no request ages an item, and the released server's
  // clock can't be moved.
  async expire(ids: readonly string[], days: number): Promise<void> {
    if (this.dir === undefined) throw new Error("the server has no folder");
    const database = new DatabaseSync(join(this.dir, "marfa.db"));
    try {
      database.exec("PRAGMA busy_timeout = 10000");
      const made = new Date(Date.now() - days * 86_400_000).toISOString();
      const age = database.prepare(
        "UPDATE items SET created_at = ? WHERE id = ?",
      );
      for (const id of ids) age.run(made, id);
    } finally {
      database.close();
    }
    const run = (await this.overSocket(
      "POST",
      "/housekeeping/feed-expiry/run",
      {},
    )) as { outcome?: unknown };
    if (run.outcome !== "succeeded")
      throw new Error(`the feed expiry ended as ${JSON.stringify(run)}`);
  }

  private async overSocket(
    method: "POST" | "PATCH" | "PUT",
    path: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    const socketPath = this.socket;
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path,
          method,
          headers: { "content-type": "application/json" },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            text += chunk;
          });
          res.on("error", reject);
          res.on("end", () => {
            try {
              if (
                res.statusCode === undefined ||
                res.statusCode < 200 ||
                res.statusCode >= 300
              )
                throw new Error(
                  `${method} ${path} on the private socket returned ${String(res.statusCode)}`,
                );
              resolve(JSON.parse(text) as unknown);
            } catch (error) {
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          });
        },
      );
      req.on("error", reject);
      req.setTimeout(15_000, () =>
        req.destroy(new Error("the private socket timed out")),
      );
      req.end(JSON.stringify(body));
    });
  }

  stop(): Promise<void> {
    this.stopped ??= this.down();
    return this.stopped;
  }

  private async down(): Promise<void> {
    const pid = this.child?.pid;
    if (pid !== undefined && alive(pid)) {
      // The children are found first, since an orphan cannot be found afterwards.
      const family = [...(await descendants(pid)), pid];
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        for (const one of family) {
          try {
            process.kill(one, signal);
          } catch {
            // Already gone.
          }
        }
        const deadline = Date.now() + 10_000;
        while (alive(pid) && Date.now() < deadline)
          await new Promise((done) => setTimeout(done, 100));
        if (!alive(pid)) break;
      }
    }
    for (const dir of [this.dir, this.controlDir]) {
      if (dir !== undefined && existsSync(dir))
        await rm(dir, { recursive: true, force: true });
    }
  }
}
