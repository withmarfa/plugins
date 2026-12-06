import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { marfaProgram } from "../release/plugins.ts";
import { managerKeyAt, setSettings } from "./host.js";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import { deliverySettled, restorationSettled } from "./inbound-wait.js";
import {
  ConnectorUnderProof,
  edit,
  lastRun,
  hostMintedKey,
  launchProof,
  registration,
  rowsOf,
} from "./connector.js";

const entry = resolve(import.meta.dirname, "inbound-connector.js");
const secret = "proof-webhook-secret-value";

export async function serveThings(): Promise<{
  url: string;
  things: Map<string, string>;
  asked: string[];
  /** Moves the revision `/revision` answers, as a change to the things does. */
  touch: () => void;
  close: () => Promise<void>;
}> {
  const things = new Map([
    ["t1", "First"],
    ["t2", "Second"],
  ]);
  const asked: string[] = [];
  let revision = 1;
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    asked.push(path);
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (path === "/revision") {
      json(200, { revision });
      return;
    }
    if (path === "/things") {
      json(
        200,
        [...things].map(([id, title]) => ({ id, title })),
      );
      return;
    }
    const id = decodeURIComponent(path.replace(/^\/things\//, ""));
    const title = things.get(id);
    if (title === undefined) json(404, {});
    else json(200, { id, title });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`,
    things,
    asked,
    touch: () => {
      revision += 1;
    },
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => {
          done();
        });
      }),
  };
}

function signed(
  said: Record<string, unknown>,
  delivery: string,
  key = secret,
): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify(said);
  return {
    body,
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "issues",
      "X-GitHub-Delivery": delivery,
      "X-Hub-Signature-256": `sha256=${createHmac("sha256", key).update(body).digest("hex")}`,
    },
  };
}

async function post(
  url: string,
  path: string,
  delivery: { body: string; headers: Record<string, string> },
): Promise<Response> {
  return fetch(`${url}${path}`, {
    method: "POST",
    headers: delivery.headers,
    body: delivery.body,
  });
}

async function until(
  holds: () => Promise<boolean>,
  what: string,
): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await holds())) {
    if (Date.now() > deadline) throw new Error(`${what} never happened`);
    await new Promise((done) => setTimeout(done, 200));
  }
}

async function deliveries(
  own: MarfaClient,
  connectorId: string,
  state: "pending" | "handled" | "any",
) {
  const { data, error } = await own.GET("/connectors/{id}/deliveries", {
    params: { path: { id: connectorId }, query: { state, limit: 200 } },
  });
  if (data === undefined)
    throw new Error(`the deliveries were refused: ${JSON.stringify(error)}`);
  return data.data;
}

export async function proveInbound(
  marfa: MarfaClient,
  url: string,
  manager: MarfaClient,
): Promise<void> {
  const vendor = await serveThings();
  try {
    const key = await hostMintedKey(url, "proof-inbound", {
      entry,
      types: ["proof.thing"],
    });
    const env = {
      proof_vendor_url: vendor.url,
      proof_webhook_secret: secret,
    };
    const runner = new ConnectorUnderProof(
      "proof-inbound",
      url,
      key.key,
      env,
      entry,
    );
    const runOnce = async (): Promise<void> => {
      const { code, output } = await runner.once();
      if (code !== 0)
        throw new Error(`the run exited ${String(code)}: ${output}`);
    };
    const own = createClient({ baseUrl: url, credential: key.key });
    let connectorId = "";
    let path = "";
    let endpointId = "";
    const first = signed({ id: "t2" }, "11111111-1111-1111-1111-111111111111");

    await check(
      "inbound: the connector's first run registers it, and an endpoint made for it answers its address in full once",
      async () => {
        await runOnce();
        connectorId = (await registration(manager, key.id)).id;
        const unmade = (await lastRun(manager, key.id)).summary ?? "";
        if (!unmade.includes("no inbound endpoint is live")) {
          throw new Error(`the first run's report said: ${unmade}`);
        }
        const { data, error } = await own.POST("/connectors/{id}/endpoints", {
          params: { path: { id: connectorId } },
          body: { label: "stub vendor", duplicate_header: "X-GitHub-Delivery" },
        });
        if (data === undefined)
          throw new Error(`the endpoint was refused: ${JSON.stringify(error)}`);
        path = data.path;
        endpointId = data.id;
        const listed = await own.GET("/connectors/{id}/endpoints", {
          params: { path: { id: connectorId } },
        });
        const shown = listed.data?.data.find((row) => row.id === endpointId);
        if (
          !/^\/inbound\/[A-Za-z0-9_-]{43}$/.test(path) ||
          shown?.path !== `/inbound/****${path.slice(-4)}`
        ) {
          throw new Error(`made ${path}, listed ${String(shown?.path)}`);
        }
        return `the run said no endpoint was live; the endpoint answered /inbound/ and 43 characters, and is listed as ${shown.path}`;
      },
    );

    await check(
      "inbound: own and manager keys read reports, while an unrelated working key cannot list or read them",
      async () => {
        for (const reader of [own, manager]) {
          const listed = await registration(reader, key.id);
          const detail = await reader.GET("/connectors/{id}", {
            params: { path: { id: connectorId } },
          });
          const runs = await reader.GET("/connectors/{id}/runs", {
            params: { path: { id: connectorId } },
          });
          if (
            listed.id !== connectorId ||
            detail.data?.id !== connectorId ||
            (runs.data?.data.length ?? 0) === 0
          ) {
            throw new Error(
              "an authorized reader could not read the registration and its runs",
            );
          }
        }
        const deliveryAccess = await manager.GET(
          "/connectors/{id}/deliveries",
          {
            params: { path: { id: connectorId } },
          },
        );
        if (
          deliveryAccess.response.status !== 403 ||
          deliveryAccess.error?.error.code !== "forbidden"
        ) {
          throw new Error(
            "connector management allowed reading another connector's deliveries",
          );
        }
        const listed = await marfa.GET("/connectors");
        const detail = await marfa.GET("/connectors/{id}", {
          params: { path: { id: connectorId } },
        });
        const runs = await marfa.GET("/connectors/{id}/runs", {
          params: { path: { id: connectorId } },
        });
        if (
          listed.data?.data.length !== 0 ||
          detail.response.status !== 404 ||
          detail.error?.error.code !== "connector_not_found" ||
          runs.response.status !== 404 ||
          runs.error?.error.code !== "connector_not_found"
        ) {
          throw new Error(
            `unrelated key: list ${String(listed.response.status)}, detail ${String(detail.response.status)}, runs ${String(runs.response.status)}`,
          );
        }
        return "own and manager list, detail and runs succeed; management cannot read deliveries; unrelated list is empty, detail and runs answer 404 connector_not_found";
      },
    );

    await check(
      "inbound: a delivery sent while the connector is stopped is stored byte for byte, and its signature verifies over what the server holds",
      async () => {
        const answer = await post(url, path, first);
        if (answer.status !== 202)
          throw new Error(`the door answered ${String(answer.status)}`);
        const [stored] = await deliveries(own, connectorId, "pending");
        if (stored === undefined) throw new Error("nothing is waiting");
        const body = await own.GET(
          "/connectors/{id}/deliveries/{delivery_id}/body",
          {
            params: { path: { id: connectorId, delivery_id: stored.id } },
            parseAs: "arrayBuffer",
          },
        );
        if (body.data === undefined) throw new Error("the body was refused");
        const bytes = Buffer.from(body.data);
        const header = stored.headers.find(
          ([name]) => name?.toLowerCase() === "x-hub-signature-256",
        )?.[1];
        const recomputed = `sha256=${createHmac("sha256", secret).update(bytes).digest("hex")}`;
        if (!bytes.equals(Buffer.from(first.body)) || header !== recomputed) {
          throw new Error(
            `stored ${String(bytes.length)} bytes, signature ${String(header)}`,
          );
        }
        return `202, ${String(bytes.length)} bytes stored as sent, and the stored signature recomputes over them`;
      },
    );

    await check(
      "inbound: the next run collects the delivery, writes what the vendor has, marks it processed and counts it in its report",
      async () => {
        await runOnce();
        const handled = await deliveries(own, connectorId, "handled");
        const rows = await rowsOf(marfa, "proof.thing", "proof-inbound");
        const summary = (await lastRun(manager, key.id)).summary ?? "";
        if (
          handled.map((delivery) => delivery.outcome).join() !== "processed" ||
          rows.get("t2")?.properties["title"] !== "Second" ||
          !summary.includes("deliveries processed 1, rejected 0, duplicate 0")
        ) {
          throw new Error(
            `handled ${handled.map((delivery) => delivery.outcome).join()}, rows ${[...rows.keys()].join()}, report ${summary}`,
          );
        }
        return `the delivery is processed, t2 is written, and the report says ${summary.slice(summary.indexOf("deliveries"))}`;
      },
    );

    await check(
      "inbound: a redelivery repeating its delivery header is marked a duplicate and a forged delivery rejected, each counted",
      async () => {
        await post(url, path, first);
        await post(
          url,
          path,
          signed(
            { id: "t1" },
            "22222222-2222-2222-2222-222222222222",
            "a guess",
          ),
        );
        const waiting = await deliveries(own, connectorId, "pending");
        const repeat = waiting.find(
          (delivery) => delivery.duplicate_of !== null,
        );
        await runOnce();
        const every = await deliveries(own, connectorId, "any");
        const outcomes = every.map((delivery) => delivery.outcome).join();
        const summary = (await lastRun(manager, key.id)).summary ?? "";
        if (
          repeat?.duplicate_of?.outcome !== "processed" ||
          outcomes !== "processed,duplicate,rejected" ||
          !summary.includes("deliveries processed 0, rejected 1, duplicate 1")
        ) {
          throw new Error(
            `duplicate_of ${JSON.stringify(repeat?.duplicate_of)}, outcomes ${outcomes}, report ${summary}`,
          );
        }
        return `the repeat named the processed delivery; outcomes ${outcomes}; the report says ${summary.slice(summary.indexOf("deliveries"))}`;
      },
    );

    await check(
      "inbound: running on a schedule, the connector takes a delivery within seconds and fetches only the thing it named, and puts back a thing edited in Marfa within a look, asking the vendor nothing",
      async () => {
        const launched = await launchProof({
          entry,
          args: ["--every", "1h", "--look-every", "1s"],
          env: {
            PATH: process.env["PATH"],
            MARFA_API_URL: url,
            MARFA_API_KEY: key.key,
            ...env,
          },
          stdio: "ignore",
        });
        const exited = launched.exited.then((exit) => exit.code);
        try {
          const runsBefore = (await lastRun(manager, key.id)).reported_at;
          await until(
            async () =>
              (await lastRun(manager, key.id)).reported_at !== runsBefore,
            "the scheduled run",
          );
          vendor.things.set("t3", "Third");
          vendor.asked.length = 0;
          const deliveryReportBefore = (await lastRun(manager, key.id))
            .reported_at;
          const sentAt = Date.now();
          await post(
            url,
            path,
            signed({ id: "t3" }, "33333333-3333-3333-3333-333333333333"),
          );
          await until(async () => {
            const rows = await rowsOf(marfa, "proof.thing", "proof-inbound");
            const report = await lastRun(manager, key.id);
            const handled = await deliveries(own, connectorId, "handled");
            return deliverySettled(
              {
                rowReady: rows.has("t3"),
                vendorRequests: vendor.asked,
                deliveryProcessed: handled.some(
                  (delivery) =>
                    delivery.headers.some(
                      ([name, value]) =>
                        name?.toLowerCase() === "x-github-delivery" &&
                        value === "33333333-3333-3333-3333-333333333333",
                    ) && delivery.outcome === "processed",
                ),
                reportedAt: report.reported_at,
                summary: report.summary ?? "",
              },
              deliveryReportBefore,
              "/things/t3",
            );
          }, "t3 being written");
          const took = Date.now() - sentAt;
          if (vendor.asked.join() !== "/things/t3") {
            throw new Error(`the vendor was asked for ${vendor.asked.join()}`);
          }
          const fetched = vendor.asked.join();
          vendor.asked.length = 0;
          const second = (
            await rowsOf(marfa, "proof.thing", "proof-inbound")
          ).get("t2");
          if (second === undefined) throw new Error("t2 is not held");
          const restorationReportBefore = (await lastRun(manager, key.id))
            .reported_at;
          await edit(marfa, second, { title: "Edited in Marfa" });
          const editedAt = Date.now();
          await until(async () => {
            const rows = await rowsOf(marfa, "proof.thing", "proof-inbound");
            const report = await lastRun(manager, key.id);
            return restorationSettled(
              {
                rowReady: rows.get("t2")?.properties["title"] === "Second",
                vendorRequests: vendor.asked,
                deliveryProcessed: true,
                reportedAt: report.reported_at,
                summary: report.summary ?? "",
              },
              restorationReportBefore,
              second.id,
            );
          }, "t2 being put back");
          const putBack = Date.now() - editedAt;
          const summary = (await lastRun(manager, key.id)).summary ?? "";
          if (
            !summary.includes(
              `title on ${second.id} was changed in Marfa and put back`,
            ) ||
            vendor.asked.length > 0
          ) {
            throw new Error(
              `the vendor was asked for ${vendor.asked.join()}; the run said ${summary}`,
            );
          }
          return `t3 was written ${String(took)} ms after its delivery, and the vendor was asked for ${fetched} alone; t2 was put back ${String(putBack)} ms after its edit, and the run named it`;
        } finally {
          launched.kill("SIGTERM");
          await exited;
        }
      },
    );

    await check(
      "inbound: a connector that can ask its vendor's revision reads a change no delivery named within a look, by a scheduled run, and starts no run while the revision stands",
      async () => {
        await setSettings(url, "proof-inbound", {
          ...env,
          proof_revision: true,
        });
        const launched = await launchProof({
          entry,
          args: ["--every", "1h", "--look-every", "1s"],
          env: {
            PATH: process.env["PATH"],
            MARFA_API_URL: url,
            MARFA_API_KEY: key.key,
          },
          stdio: "ignore",
        });
        const exited = launched.exited.then((exit) => exit.code);
        const reportedAt = async (): Promise<string | undefined> =>
          (await lastRun(manager, key.id)).reported_at;
        // Counted in looks, each of which asks the revision once.
        const looks = async (count: number, what: string): Promise<void> => {
          vendor.asked.length = 0;
          await until(
            () =>
              Promise.resolve(
                vendor.asked.filter((path) => path === "/revision").length >=
                  count,
              ),
            what,
          );
        };
        try {
          const before = await reportedAt();
          await until(
            async () => (await reportedAt()) !== before,
            "the scheduled run",
          );
          const scheduled = await reportedAt();
          await looks(3, "the looks before the vendor changed");
          if ((await reportedAt()) !== scheduled) {
            throw new Error("a run started while the revision stood");
          }
          vendor.things.set("t4", "Fourth");
          vendor.touch();
          vendor.asked.length = 0;
          const changedAt = Date.now();
          await until(
            async () =>
              (await rowsOf(marfa, "proof.thing", "proof-inbound")).has("t4") &&
              (await reportedAt()) !== scheduled,
            "t4 being written",
          );
          const took = Date.now() - changedAt;
          if (!vendor.asked.includes("/things")) {
            throw new Error(`the run asked for ${vendor.asked.join()}`);
          }
          const early = await reportedAt();
          await looks(3, "the looks after the early run");
          if (
            (await reportedAt()) !== early ||
            vendor.asked.includes("/things")
          ) {
            throw new Error(
              `a run followed the early one; the vendor was asked for ${vendor.asked.join()}`,
            );
          }
          return `t4 was written ${String(took)} ms after the vendor changed, by a run that read /things whole; three looks before it and three after asked the revision and started no run`;
        } finally {
          launched.kill("SIGTERM");
          await exited;
          await setSettings(url, "proof-inbound", env);
        }
      },
    );

    await check(
      "inbound: a delivery with an empty body answers 202, is read as zero bytes, and the next run marks it processed with no body left unfetched",
      async () => {
        const empty = {
          body: "",
          headers: {
            "X-GitHub-Delivery": "77777777-7777-7777-7777-777777777777",
            "X-Hub-Signature-256": `sha256=${createHmac("sha256", secret).update("").digest("hex")}`,
          },
        };
        const answer = await post(url, path, empty);
        if (answer.status !== 202)
          throw new Error(`the door answered ${String(answer.status)}`);
        const [stored] = await deliveries(own, connectorId, "pending");
        if (stored === undefined) throw new Error("nothing is waiting");
        const body = await own.GET(
          "/connectors/{id}/deliveries/{delivery_id}/body",
          {
            params: { path: { id: connectorId, delivery_id: stored.id } },
            parseAs: "arrayBuffer",
          },
        );
        if (!body.response.ok || (body.data?.byteLength ?? 0) !== 0)
          throw new Error(
            `the body answered ${String(body.response.status)} with ${String(body.data?.byteLength)} bytes`,
          );
        await runOnce();
        const after = (await deliveries(own, connectorId, "any")).find(
          (delivery) => delivery.id === stored.id,
        );
        const summary = (await lastRun(manager, key.id)).summary ?? "";
        if (
          after?.outcome !== "processed" ||
          summary.includes("could not be fetched")
        ) {
          throw new Error(
            `outcome ${String(after?.outcome)}, report ${summary}`,
          );
        }
        return "202, a zero-byte body answered 200, and the run marked the delivery processed";
      },
    );

    await check(
      "inbound: a retired endpoint's address answers 404 and stores nothing",
      async () => {
        const before = (await deliveries(own, connectorId, "any")).length;
        const retired = await own.DELETE(
          "/connectors/{id}/endpoints/{endpoint_id}",
          { params: { path: { id: connectorId, endpoint_id: endpointId } } },
        );
        if (retired.data?.retired_at == null)
          throw new Error("the retirement was refused");
        const answer = await post(
          url,
          path,
          signed({ id: "t1" }, "44444444-4444-4444-4444-444444444444"),
        );
        const after = (await deliveries(own, connectorId, "any")).length;
        if (answer.status !== 404 || after !== before) {
          throw new Error(
            `the door answered ${String(answer.status)}; deliveries ${String(before)} then ${String(after)}`,
          );
        }
        return `404, and the connector still holds ${String(after)} deliveries`;
      },
    );

    await proveSetup(url, own, manager, runner, connectorId);

    // The server lets one key hold a source, and the keys group mints a key
    // of this one for itself, so this group's key goes with the group.
    const released = await manager.DELETE("/keys/{id}", {
      params: { path: { id: key.id } },
    });
    if (!released.response.ok) throw new Error("the key was not revoked");
  } finally {
    await vendor.close();
  }
}

async function endpointsOf(own: MarfaClient, connectorId: string) {
  const { data, error } = await own.GET("/connectors/{id}/endpoints", {
    params: { path: { id: connectorId } },
  });
  if (data === undefined)
    throw new Error(`the endpoints were refused: ${JSON.stringify(error)}`);
  return data.data;
}

async function runPrinted(url: string, printed: string): Promise<string> {
  const program = marfaProgram();
  return new Promise((done, fail) => {
    const shell = spawn("sh", ["-s"], {
      env: {
        PATH: `${dirname(program)}:${process.env["PATH"] ?? ""}`,
        MARFA_API_URL: url,
        MARFA_API_KEY: managerKeyAt(url),
        MARFA_NO_KEYCHAIN: "1",
        OTEL_SDK_DISABLED: "true",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    shell.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    shell.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    shell.once("error", fail);
    shell.once("close", (code) => {
      if (code === 0) done(output);
      else fail(new Error(`sh exited ${String(code)}: ${output}`));
    });
    shell.stdin.end(printed);
  });
}

async function proveSetup(
  url: string,
  own: MarfaClient,
  manager: MarfaClient,
  runner: ConnectorUnderProof,
  connectorId: string,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "plugins-setup-"));
  try {
    await check(
      "setup: takes no argument after --setup, exits 2 and makes nothing",
      async () => {
        const before = (await endpointsOf(own, connectorId)).length;
        const { code, output } = await runner.run([
          "--setup",
          join(dir, "secrets.json"),
        ]);
        const after = (await endpointsOf(own, connectorId)).length;
        if (
          code !== 2 ||
          after !== before ||
          existsSync(join(dir, "secrets.json"))
        ) {
          throw new Error(
            `exited ${String(code)}, endpoints ${String(before)} then ${String(after)}: ${output}`,
          );
        }
        return "exited 2, made no endpoint and wrote no file";
      },
    );

    await check(
      "setup: prints on standard output the marfa plugins secret line for the secret it made, which sets it in Marfa when run, keeps the secret out of its log, and leaves the endpoint it made live and labeled with when it was set up",
      async () => {
        const pathFile = join(dir, "made.path");
        const { code, output, printed } = await runner.run(["--setup"], {
          proof_setup_path_file: pathFile,
        });
        if (code !== 0) throw new Error(`exited ${String(code)}: ${output}`);
        const path = await readFile(pathFile, "utf8");
        const [newest] = await endpointsOf(own, connectorId);
        const answer = await post(
          url,
          path,
          signed({ id: "t1" }, "55555555-5555-5555-5555-555555555555"),
        );
        const line =
          "printf '%s' proof-setup-webhook-secret | marfa plugins secret proof-inbound proof_webhook_secret";
        if (
          printed.trim() !== line ||
          output.includes("proof-setup-webhook-secret") ||
          newest?.retired_at !== null ||
          !/^stub vendor, set up \d{4}-/.test(newest.label ?? "") ||
          !output.includes(`setup made the inbound endpoint ${newest.id}`) ||
          answer.status !== 202
        ) {
          throw new Error(
            `printed ${printed}, newest ${JSON.stringify(newest)}, delivery ${String(answer.status)}: ${output}`,
          );
        }
        await manager.PATCH("/plugins/{name}/connector/settings", {
          params: { path: { name: "proof-inbound" } },
          body: { proof_webhook_secret: null },
        });
        await runPrinted(url, printed);
        const held = await manager.GET("/plugins/{name}/connector/settings", {
          params: { path: { name: "proof-inbound" } },
        });
        const set = held.data?.settings.find(
          (setting) => setting.name === "proof_webhook_secret",
        );
        if (set?.set !== true)
          throw new Error(
            `the printed line left the secret ${JSON.stringify(set)}`,
          );
        return `printed "${line}", which set the secret when run; ${newest.id} is live as "${String(newest.label)}" and took a delivery, 202`;
      },
    );

    await check(
      "setup: a setup that fails prints nothing and retires the endpoint it made, whose address then answers 404 and stores nothing",
      async () => {
        const pathFile = join(dir, "failed.path");
        const { code, output, printed } = await runner.run(["--setup"], {
          proof_setup_path_file: pathFile,
          proof_setup_fails: "true",
        });
        const path = await readFile(pathFile, "utf8");
        const [newest] = await endpointsOf(own, connectorId);
        const before = (await deliveries(own, connectorId, "any")).length;
        const answer = await post(
          url,
          path,
          signed({ id: "t1" }, "66666666-6666-6666-6666-666666666666"),
        );
        const after = (await deliveries(own, connectorId, "any")).length;
        if (
          code !== 1 ||
          printed !== "" ||
          newest?.retired_at == null ||
          !output.includes(
            `the inbound endpoint ${newest.id} it made was retired`,
          ) ||
          answer.status !== 404 ||
          after !== before
        ) {
          throw new Error(
            `exited ${String(code)}, printed ${printed}, newest ${JSON.stringify(newest)}, delivery ${String(answer.status)}, deliveries ${String(before)} then ${String(after)}: ${output}`,
          );
        }
        return `exited 1, printing nothing; ${newest.id} was retired at ${newest.retired_at}, and its address answered 404 and stored nothing`;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
