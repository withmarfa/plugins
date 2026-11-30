/**
 * Proofs 1, 2, 4 and 5 of the fallback prelude, against this group's own
 * server. The connector is an old bundle: the kit does not raise
 * `host.sandbox`, and the prelude keeps the warning on the wire.
 */
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createClient, type MarfaClient } from "@withmarfa/client";
import {
  launchConnector,
  type Launched,
} from "@withmarfa/connector-host/launch";
import { permissionFlags } from "@withmarfa/connector-host/permission-flags";
import { publishProblems } from "@withmarfa/connector-host/prepare-state";
import {
  sandboxKey,
  sandboxWarning,
} from "@withmarfa/connector-host/sandbox-problems";
import { bundleProof } from "./bundle-proof.js";
import { check } from "./check.js";
import { registration } from "./connector.js";
import { freshConnectorKey } from "./host.js";
import { fixtureKey } from "./sandbox-connector.js";

const plugin = "proof-sandbox";
const type = "proof.sandbox.note";
const program = resolve(import.meta.dirname, "sandbox-connector-main.js");
const invalidAck = "invalid state acknowledgment; restart before writing again";
const statePath = /^\/connectors\/[^/]+\/state$/;
const journal = "retry-journal-full:";

type Echo = "sent" | "other" | "array" | "omitted";

class Running {
  private output = "";
  private ended = false;

  constructor(private readonly launched: Launched) {
    this.launched.stderr?.on("data", (chunk: Buffer) => {
      this.output += String(chunk);
    });
    void this.launched.exited.then(() => {
      this.ended = true;
    });
  }

  get log(): string {
    return this.output;
  }

  get launch(): string {
    return this.launched.launch;
  }

  finished(): boolean {
    return this.ended;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    this.launched.kill(signal);
  }

  done(): Promise<void> {
    return this.launched.exited.then(() => undefined);
  }
}

function nodeLaunch(launch: string): boolean {
  return realpathSync(launch) === realpathSync(process.execPath);
}

async function until(
  ready: () => Promise<boolean> | boolean,
  why: string | (() => string),
): Promise<void> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    if (await ready()) return;
    if (Date.now() >= deadline)
      throw new Error(typeof why === "string" ? why : why());
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function registered(own: MarfaClient): Promise<string> {
  const answer = await own.POST("/connectors", {
    body: { name: plugin, read_only_types: [type] },
  });
  if (answer.data === undefined) {
    throw new Error(
      `the registration was refused: ${JSON.stringify(answer.error)}`,
    );
  }
  return answer.data.id;
}

async function take(own: MarfaClient, id: string): Promise<string> {
  const process = randomUUID();
  const held = await own.POST("/connectors/{id}/hold", {
    params: { path: { id } },
    body: { process },
  });
  if (held.data === undefined) {
    throw new Error(`the hold was refused: ${JSON.stringify(held.error)}`);
  }
  return process;
}

async function release(
  own: MarfaClient,
  id: string,
  process: string,
): Promise<void> {
  const released = await own.DELETE("/connectors/{id}/hold", {
    params: { path: { id }, query: { process } },
  });
  if (released.data === undefined) {
    throw new Error(
      `the hold was not released: ${JSON.stringify(released.error)}`,
    );
  }
}

async function plant(
  own: MarfaClient,
  id: string,
  problems: Record<string, string>,
): Promise<void> {
  const process = await take(own, id);
  try {
    const saved = await own.PUT("/connectors/{id}/state", {
      params: { path: { id } },
      body: { process, state: {}, problems },
    });
    if (saved.data === undefined) {
      throw new Error(`the plant was refused: ${JSON.stringify(saved.error)}`);
    }
  } finally {
    await release(own, id, process);
  }
}

async function snapshot(
  own: MarfaClient,
  id: string,
): Promise<Record<string, string>> {
  const answer = await own.GET("/connectors/{id}/state", {
    params: { path: { id } },
  });
  if (answer.data === undefined) {
    throw new Error(`the state was refused: ${JSON.stringify(answer.error)}`);
  }
  const problems = answer.data.problems;
  const map: Record<string, string> = {};
  for (const [key, value] of Object.entries(problems)) {
    if (typeof value !== "string") {
      throw new Error(`problem ${key} is not a string`);
    }
    map[key] = value;
  }
  return map;
}

async function holdFree(manager: MarfaClient, keyId: string): Promise<void> {
  await until(async () => {
    const found = await registration(manager, keyId);
    const expires = found.hold_expires_at;
    return expires === null || Date.parse(expires) <= Date.now();
  }, "the connector's hold was not released");
}

async function stop(
  running: Running,
  manager: MarfaClient,
  keyId: string,
): Promise<void> {
  running.kill();
  const timer = setTimeout(() => {
    running.kill("SIGKILL");
  }, 20_000);
  try {
    await running.done();
  } finally {
    clearTimeout(timer);
  }
  await holdFree(manager, keyId);
}

async function launchOld(
  mode: "idle" | "journal" | "fixture",
  api: string,
  bundle: string,
  key: string,
): Promise<Running> {
  const major = Number(process.versions.node.split(".")[0] ?? "0");
  const flags = major >= 25 ? permissionFlags(bundle) : [];
  const env: Record<string, string> = {
    MARFA_API_URL: api,
    MARFA_API_KEY: key,
    PROOF_SANDBOX: mode,
  };
  const path = process.env["PATH"];
  if (path !== undefined) env["PATH"] = path;
  const launched = await launchConnector({
    node: process.execPath,
    file: bundle,
    args: [...flags, bundle, "--every", "1h"],
    env,
    mode: "off",
    stdio: ["ignore", "ignore", "pipe"],
  });
  return new Running(launched);
}

async function succeeded(
  manager: MarfaClient,
  keyId: string,
  running: Running,
  previousRunId: string | undefined,
): Promise<void> {
  await until(
    async () => {
      if (running.finished()) {
        throw new Error(`the connector exited:\n${running.log}`);
      }
      const found = await registration(manager, keyId);
      if (found.last_run?.id === previousRunId) return false;
      if (found.last_run?.outcome === "failed") {
        throw new Error(
          `the run failed: ${found.last_run.error ?? ""}\n${running.log}`,
        );
      }
      return found.last_run?.outcome === "succeeded";
    },
    () => `the run did not succeed:\n${running.log}`,
  );
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

/** Forwards to the harness and rewrites only a 200 state PUT's answer. */
async function startProxy(
  target: string,
  echo: Echo,
): Promise<{ origin: string; puts: () => number; close: () => Promise<void> }> {
  let puts = 0;
  const server = createServer((req, res) => {
    void forwarded(req, res).catch((error: unknown) => {
      if (res.destroyed || res.headersSent) return;
      res.writeHead(502);
      res.end(error instanceof Error ? error.message : String(error));
    });
  });

  async function forwarded(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const path = req.url ?? "/";
    const statePut = req.method === "PUT" && statePath.test(path);
    if (statePut) puts += 1;
    const upstream = httpRequest(target, {
      method: req.method,
      path,
      headers: {
        ...req.headers,
        host: new URL(target).host,
        "accept-encoding": "identity",
      },
    });
    res.once("close", () => upstream.destroy());
    const answered = once(upstream, "response") as Promise<[IncomingMessage]>;
    req.pipe(upstream);
    const [response] = await answered;
    const status = response.statusCode ?? 502;
    if (!statePut || status !== 200) {
      res.writeHead(status, response.headers);
      response.pipe(res);
      return;
    }
    const body = rewrite(await readBody(response), echo);
    const headers = {
      ...response.headers,
      "content-length": String(body.length),
    };
    delete headers["transfer-encoding"];
    res.writeHead(status, headers);
    res.end(body);
  }

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the proxy did not bind");
  }
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    puts: () => puts,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

function rewrite(answered: Uint8Array, echo: Echo): Uint8Array {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(answered).toString("utf8")) as unknown;
  } catch {
    return answered;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return answered;
  }
  const record = parsed as Record<string, unknown>;
  if (echo === "omitted") delete record["problems"];
  else if (echo === "array") record["problems"] = [];
  else if (echo === "other") record["problems"] = { other: "different" };
  else record["problems"] = { [fixtureKey()]: "" };
  return Buffer.from(JSON.stringify(record));
}

const echoes: readonly { echo: Echo; sentence: string }[] = [
  {
    echo: "sent",
    sentence:
      "sandbox: an acknowledgement equal to the problems the bundle sent fails the checkpoint after one put",
  },
  {
    echo: "other",
    sentence:
      "sandbox: an acknowledgement of a different problem fails the checkpoint after one put",
  },
  {
    echo: "array",
    sentence:
      "sandbox: an acknowledgement whose problems are an array fails the checkpoint after one put",
  },
  {
    echo: "omitted",
    sentence:
      "sandbox: an acknowledgement that omits problems fails the checkpoint after one put",
  },
];

export async function proveSandbox(
  url: string,
  manager: MarfaClient,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "proof-sandbox-"));
  try {
    const bundle = join(directory, "sandbox.connector.mjs");
    await bundleProof(program, bundle);
    const key = await freshConnectorKey(
      url,
      plugin,
      resolve(import.meta.dirname, "sandbox-connector.js"),
    );
    const own = createClient({ baseUrl: url, credential: key.key });
    const id = await registered(own);

    await check(
      "sandbox: a held connector refuses the host's write, then one scheduled run stores the warning and keeps running",
      async () => {
        const process = await take(own, id);
        let held = true;
        let running: Running | undefined;
        try {
          const published = await publishProblems({
            origin: url,
            key: key.key,
            plugin,
            readOnlyTypes: [type],
            registrationId: id,
            warning: sandboxWarning,
          });
          if (
            published.wrote ||
            !published.reason?.includes("connector_held")
          ) {
            throw new Error(
              `the write was ${published.wrote ? "accepted" : "refused"}: ${published.reason ?? ""}`,
            );
          }
          running = await launchOld("idle", url, bundle, key.key);
          // The release is the next await: the host's refused write must not
          // have dropped this hold, and the connector has not been awaited.
          const launchedAsNode = nodeLaunch(running.launch);
          await release(own, id, process);
          held = false;
          if (!launchedAsNode) {
            throw new Error(`launch was ${running.launch}`);
          }
          await succeeded(manager, key.id, running, undefined);
          const problems = await snapshot(own, id);
          if (
            problems[sandboxKey] !== sandboxWarning ||
            running.finished() ||
            running.log.includes(invalidAck)
          ) {
            throw new Error(
              `${String(Object.keys(problems).length)} problems, exited ${String(running.finished())}\n${running.log}`,
            );
          }
          return "the hold refused the write, then the running connector stored the warning";
        } finally {
          if (held) await release(own, id, process);
          if (running !== undefined) await stop(running, manager, key.id);
        }
      },
    );

    await check(
      "sandbox: two hundred retry-journal problems keep the warning, stay at two hundred, and the run succeeds",
      async () => {
        const planted = Array.from(
          { length: 200 },
          (_, index) => `${journal}${String(index)}`,
        );
        await plant(
          own,
          id,
          Object.fromEntries(planted.map((name) => [name, "full"])),
        );
        const previous = (await registration(manager, key.id)).last_run?.id;
        const running = await launchOld("journal", url, bundle, key.key);
        try {
          if (!nodeLaunch(running.launch)) {
            throw new Error(`launch was ${running.launch}`);
          }
          await succeeded(manager, key.id, running, previous);
          const problems = await snapshot(own, id);
          const names = Object.keys(problems);
          const kept = names.filter((name) => name.startsWith(journal));
          const dropped = planted.filter(
            (name) => problems[name] === undefined,
          );
          if (
            names.length !== 200 ||
            problems[sandboxKey] !== sandboxWarning ||
            kept.length !== 199 ||
            dropped.length !== 1 ||
            running.finished() ||
            running.log.includes(invalidAck)
          ) {
            throw new Error(
              `${String(names.length)} problems, ${String(kept.length)} journal, ${String(dropped.length)} dropped\n${running.log}`,
            );
          }
          return "199 journal keys and the warning, the run still going";
        } finally {
          await stop(running, manager, key.id);
        }
      },
    );

    await check(
      "sandbox: the one-key fixture is stored as the warning alone and the checkpoint passes",
      async () => {
        const fixture = fixtureKey();
        await plant(own, id, { [fixture]: "" });
        const published = await publishProblems({
          origin: url,
          key: key.key,
          plugin,
          readOnlyTypes: [type],
          registrationId: id,
          warning: sandboxWarning,
        });
        if (!published.wrote) {
          throw new Error(
            `the host did not store the warning: ${published.reason ?? ""}`,
          );
        }
        const before = await snapshot(own, id);
        if (
          Object.keys(before).join() !== sandboxKey ||
          before[sandboxKey] !== sandboxWarning
        ) {
          throw new Error(
            `before the run: ${String(Object.keys(before).length)} problems`,
          );
        }
        const previous = (await registration(manager, key.id)).last_run?.id;
        const running = await launchOld("fixture", url, bundle, key.key);
        try {
          await succeeded(manager, key.id, running, previous);
          const problems = await snapshot(own, id);
          if (
            Object.keys(problems).join() !== sandboxKey ||
            problems[sandboxKey] !== sandboxWarning ||
            Object.hasOwn(problems, fixture) ||
            running.finished() ||
            running.log.includes(invalidAck)
          ) {
            throw new Error(
              `after the run: ${Object.keys(problems).join(", ")}\n${running.log}`,
            );
          }
          return "the stored map is the warning alone, and the checkpoint passed";
        } finally {
          await stop(running, manager, key.id);
        }
      },
    );

    for (const { echo, sentence } of echoes) {
      await check(sentence, async () => {
        const proxy = await startProxy(url, echo);
        const running = await launchOld(
          "fixture",
          proxy.origin,
          bundle,
          key.key,
        );
        try {
          await until(
            () => {
              if (running.finished())
                throw new Error(
                  `connector exited: ${running.log.slice(-2000)}`,
                );
              return running.log.includes(
                `${invalidAck}; next checkpoint fenced`,
              );
            },
            () =>
              `the checkpoint did not fail (${String(proxy.puts())} puts):\n${running.log.slice(-2000)}`,
          );
          if (running.finished() || proxy.puts() !== 1) {
            throw new Error(
              `${String(proxy.puts())} puts, exited ${String(running.finished())}\n${running.log}`,
            );
          }
          return "one put, the checkpoint fenced, the process still running";
        } finally {
          await stop(running, manager, key.id);
          await proxy.close();
        }
      });
    }

    await check(
      "sandbox: a state put to another origin is forwarded with its body unread",
      async () => {
        const payload = JSON.stringify({
          process: "proof",
          state: {},
          problems: { vendor: "kept" },
        });
        const answer = JSON.stringify({
          kept: true,
          problems: { vendor: "kept" },
        });
        let received = "";
        const server = createServer((req, res) => {
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            received = Buffer.concat(chunks).toString("utf8");
            res.writeHead(200, { "content-type": "application/json" });
            res.end(answer);
          });
        });
        await new Promise<void>((resolve) => {
          server.listen(0, "127.0.0.1", () => {
            resolve();
          });
        });
        const bound = server.address() as AddressInfo;
        const folder = await mkdtemp(join(tmpdir(), "proof-sandbox-unread-"));
        const script = join(folder, "unread.mjs");
        await writeFile(
          script,
          [
            "const payload = process.env.PAYLOAD;",
            "let pulls = 0;",
            "const stream = new ReadableStream({",
            "  pull(controller) {",
            "    pulls += 1;",
            "    if (pulls > 1) {",
            "      controller.error(new Error('second pull'));",
            "      return;",
            "    }",
            "    controller.enqueue(new TextEncoder().encode(payload));",
            "    controller.close();",
            "  },",
            "});",
            "const response = await fetch(",
            "  `${process.env.OTHER}/connectors/proof/state`,",
            "  {",
            "    method: 'PUT',",
            "    headers: { 'content-type': 'application/json' },",
            "    body: stream,",
            "    duplex: 'half',",
            "  },",
            ");",
            "const answered = await response.text();",
            "console.log(JSON.stringify({",
            "  pulls,",
            "  status: response.status,",
            "  answered,",
            "  sandbox: process.env.MARFA_SANDBOX ?? '',",
            "}));",
            "",
          ].join("\n"),
        );
        try {
          const env: Record<string, string> = {
            MARFA_API_URL: url,
            OTHER: `http://127.0.0.1:${String(bound.port)}`,
            PAYLOAD: payload,
          };
          const path = process.env["PATH"];
          if (path !== undefined) env["PATH"] = path;
          const launched = await launchConnector({
            node: process.execPath,
            file: script,
            args: [script],
            env,
            mode: "off",
          });
          let printed = "";
          launched.stdout?.on("data", (chunk: Buffer) => {
            printed += String(chunk);
          });
          let logged = "";
          launched.stderr?.on("data", (chunk: Buffer) => {
            logged += String(chunk);
          });
          const exit = await launched.exited;
          if (exit.code !== 0) {
            throw new Error(
              `the script exited ${String(exit.code)}: ${logged}`,
            );
          }
          const reported = JSON.parse(printed) as {
            pulls: number;
            status: number;
            answered: string;
            sandbox: string;
          };
          if (
            reported.pulls !== 1 ||
            reported.status !== 200 ||
            reported.answered !== answer ||
            reported.sandbox !== "off" ||
            received !== payload
          ) {
            throw new Error(
              `pulls ${String(reported.pulls)}, status ${String(reported.status)}, sandbox ${reported.sandbox}, received ${received}, answered ${reported.answered}`,
            );
          }
          return "the other origin got the bytes once, and its answer was unchanged";
        } finally {
          server.closeAllConnections();
          server.close();
          await rm(folder, { recursive: true, force: true });
        }
      },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
