import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";

type ProofServerModule = typeof import("../../../scripts/proof/server.ts");
type ProofHostModule = typeof import("../../../scripts/proof/host.ts");
type ProofConnectorModule =
  typeof import("../../../scripts/proof/connector.ts");
type StubModule = typeof import("../../../scripts/proof/apple-bridge-stub.ts");
type BridgeModule = typeof import("../../../shared/apple-bridge/src/index.ts");
type MarfaClient = Parameters<ProofConnectorModule["rowsOf"]>[0];
type Item = Awaited<ReturnType<ProofConnectorModule["item"]>>;
type Bridge = ReturnType<BridgeModule["connectBridge"]>;
type Json = Record<string, unknown>;

const root = resolve(import.meta.dirname, "../../..");
const plugin = "apple-reminders";
const reminderType = "apple.reminders.reminder";
const listType = "apple.reminders.list";
const args = new Set(process.argv.slice(2));
const selfTest = args.has("--self-test");
const cleanOnly = args.has("--clean");
// Outside the temporary folder, which a supervisor such as heavy-run may delete when the run ends, taking the list clean-up needs.
const madeFile = join(
  homedir(),
  ".cache",
  "marfa-apple-reminders-live",
  selfTest ? "made-self-test.json" : "made.json",
);

const usage = `Usage: node --experimental-strip-types connectors/apple-reminders/live/check.ts [--self-test | --clean]

  (no option)   Run the check against the Apple bridge on this Mac, with the
                apple-reminders key in APPLE_BRIDGE_KEY (and the port in
                APPLE_BRIDGE_PORT where it isn't 47219).
  --self-test   Run the check against the stub bridge, with no key.
  --clean       Delete the list an earlier run made and could not delete, as
                listed in ${madeFile}.`;

if (args.has("--help") || (selfTest && cleanOnly)) {
  console.log(usage);
  process.exit(selfTest && cleanOnly ? 2 : 0);
}
for (const arg of args) {
  if (!["--self-test", "--clean"].includes(arg)) {
    console.error(`Unknown option ${arg}.\n\n${usage}`);
    process.exit(2);
  }
}

const secrets: string[] = [];
function say(text: string): void {
  let out = text;
  for (const secret of secrets)
    if (secret !== "") out = out.split(secret).join("[redacted]");
  console.log(out);
}

let statements = 0;
let failures = 0;
async function statement(
  text: string,
  work: () => Promise<string>,
): Promise<void> {
  statements += 1;
  try {
    say(`${String(statements)}. ok   ${text}: ${await work()}`);
  } catch (error) {
    failures += 1;
    say(
      `${String(statements)}. FAIL ${text}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function must<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`no ${what}`);
  return value;
}

async function load<T>(path: string): Promise<T> {
  const file = join(root, path);
  if (!existsSync(file))
    throw new Error(`${path} is missing; run pnpm build first`);
  return (await import(pathToFileURL(file).href)) as T;
}

/** The ES module build of `@withmarfa/client`, as the scripts package resolves it. */
async function marfaClient(): Promise<{
  createClient: (options: {
    baseUrl: string;
    credential: string;
  }) => MarfaClient;
}> {
  const required = createRequire(join(root, "scripts/package.json")).resolve(
    "@withmarfa/client",
  );
  let folder = dirname(required);
  while (!existsSync(join(folder, "package.json"))) folder = dirname(folder);
  const manifest = JSON.parse(
    readFileSync(join(folder, "package.json"), "utf8"),
  ) as {
    exports: Record<string, { import: { default: string } }>;
  };
  const entry = must(manifest.exports["."], "client entry").import.default;
  return (await import(pathToFileURL(join(folder, entry)).href)) as Awaited<
    ReturnType<typeof marfaClient>
  >;
}

function madeList(): string | undefined {
  if (!existsSync(madeFile)) return undefined;
  const held = JSON.parse(readFileSync(madeFile, "utf8")) as { list?: string };
  return held.list;
}

function recordList(id: string | undefined): void {
  if (id === undefined) {
    rmSync(madeFile, { force: true });
    return;
  }
  mkdirSync(dirname(madeFile), { recursive: true });
  writeFileSync(madeFile, JSON.stringify({ list: id }), { mode: 0o600 });
}

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null
    ? (value as Json)[key]
    : undefined;

async function library(
  bridge: Bridge,
): Promise<{ lists: Json[]; reminders: Json[] }> {
  const lists: Json[] = [];
  const reminders: Json[] = [];
  let page = (await bridge.get("/v1/reminders/library")) as Json;
  lists.push(...(page["lists"] as Json[]));
  for (;;) {
    reminders.push(...(page["reminders"] as Json[]));
    const next = page["next"];
    if (typeof next !== "string") break;
    page = (await bridge.get(`/v1/reminders/library?page=${next}`)) as Json;
  }
  return { lists, reminders };
}

// Deletes every reminder the check's list holds, subtasks with their parent, then the list.
async function cleanUp(bridge: Bridge, list: string): Promise<string> {
  const held = await library(bridge);
  const inList = held.reminders.filter((one) => one["list"] === list);
  for (const one of inList.filter((reminder) => reminder["parent"] === null)) {
    const subtasks = inList
      .filter((reminder) => reminder["parent"] === one["id"])
      .map((reminder) => reminder["id"]);
    await bridge.send(`/v1/reminders/reminders/${String(one["id"])}/delete`, {
      request: randomUUID(),
      etag: one["etag"],
      subtasks,
    });
  }
  const after = await library(bridge);
  const found = after.lists.find((one) => one["id"] === list);
  if (found !== undefined)
    await bridge.send(`/v1/reminders/lists/${list}/delete`, {
      request: randomUUID(),
      etag: found["etag"],
    });
  recordList(undefined);
  return `deleted the list and its ${String(inList.length)} reminders; Reminders keeps them in Recently Deleted for about 30 days`;
}

async function main(): Promise<number> {
  const { connectBridge } = await load<BridgeModule>(
    "shared/apple-bridge/dist/index.js",
  );
  let key = process.env["APPLE_BRIDGE_KEY"] ?? "";
  // Read once and removed, so no process the check starts inherits it.
  Reflect.deleteProperty(process.env, "APPLE_BRIDGE_KEY");
  let port = Number(process.env["APPLE_BRIDGE_PORT"] ?? "47219");
  let stub: InstanceType<StubModule["AppleBridgeStub"]> | undefined;
  if (selfTest) {
    rmSync(madeFile, { force: true });
    const { AppleBridgeStub, stubKey } = await load<StubModule>(
      "scripts/dist/proof/apple-bridge-stub.js",
    );
    stub = await new AppleBridgeStub().start();
    stub.account("iCloud");
    const mine = stub.list("Reminders");
    stub.reminder("Already here", mine);
    stub.writeLimit = [];
    key = stubKey;
    port = stub.port;
  } else if (key === "") {
    say(
      "Set APPLE_BRIDGE_KEY to the key from apple-bridge approve apple-reminders, or run with --self-test.",
    );
    return 2;
  }
  secrets.push(key);
  const controller = new AbortController();
  process.on("SIGINT", () => {
    controller.abort();
  });
  const bridge = connectBridge({
    plugin,
    key,
    port,
    signal: controller.signal,
  });
  try {
    if (cleanOnly) {
      const list = madeList();
      if (list === undefined) {
        say(`Nothing to clean: ${madeFile} lists nothing.`);
        return 0;
      }
      say(await cleanUp(bridge, list));
      return 0;
    }
    return await check(bridge, key, port);
  } finally {
    await stub?.close();
  }
}

async function check(
  bridge: Bridge,
  key: string,
  port: number,
): Promise<number> {
  if (madeList() !== undefined) {
    say(
      `The check did not start: ${madeFile} lists a list an earlier run made; run the check with --clean first.`,
    );
    return 2;
  }
  const status = (await bridge.get("/v1/status")) as Json;
  const limit = field(status, "writeLimit");
  if (
    status["available"] !== true ||
    field(field(status, "permissions"), "reminders") !== "fullAccess" ||
    field(limit, "lists") === null ||
    field(limit, "lists") === undefined
  ) {
    say(
      "The check did not start: the bridge must read Reminders, hold full access to Reminders, and have a write limit set for apple-reminders, so the check writes only the list it makes. Set one with `apple-bridge limit apple-reminders --lists <id of any list you keep for tests>`, then run the check again.",
    );
    return 2;
  }
  const refusedBefore = Number(field(limit, "refused") ?? 0);
  const runId = randomBytes(3).toString("hex");
  const made = (await bridge.send("/v1/reminders/lists", {
    request: randomUUID(),
    name: `Marfa live check ${runId}`,
  })) as Json;
  const list = String(made["id"]);
  recordList(list);
  say(
    `Made the list "Marfa live check ${runId}" (${list}), which joins the write limit.`,
  );

  const { ProofServer } = await load<ProofServerModule>(
    "scripts/dist/proof/server.js",
  );
  const { freshConnectorKey, setSettings } = await load<ProofHostModule>(
    "scripts/dist/proof/host.js",
  );
  const proof = await load<ProofConnectorModule>(
    "scripts/dist/proof/connector.js",
  );
  const entry = join(root, "connectors/apple-reminders/dist/main.js");
  if (!existsSync(entry))
    throw new Error(
      "connectors/apple-reminders/dist is missing; run pnpm build first",
    );
  const client = await marfaClient();
  const server = new ProofServer();
  try {
    const booted = await server.boot();
    secrets.push(booted.key, booted.managementKey);
    const marfa = client.createClient({
      baseUrl: booted.url,
      credential: booted.key,
    });
    const minted = await freshConnectorKey(booted.url, plugin);
    secrets.push(minted.key);
    const run = async (more: Json = {}): Promise<string> => {
      await setSettings(booted.url, plugin, {
        apple_bridge_key: key,
        apple_bridge_port: port,
        apple_reminders_new_list: list,
        ...more,
      });
      const launched = await proof.launchProof({
        entry,
        args: ["--once"],
        env: {
          PATH: process.env["PATH"],
          MARFA_API_URL: booted.url,
          MARFA_API_KEY: minted.key,
        },
      });
      let output = "";
      launched.stderr?.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      const exit = await launched.exited;
      if (exit.code !== 0)
        throw new Error(
          `the run exited ${String(exit.code)}: ${output.trim().split("\n").slice(-4).join(" | ")}`,
        );
      return /run succeeded: ([^\n]*)/.exec(output)?.[1] ?? "succeeded";
    };
    const rows = (type: string): Promise<Map<string, Item>> =>
      proof.rowsOf(marfa, type, minted.source);
    const reminderIn = async (title: string): Promise<Json | undefined> =>
      (await library(bridge)).reminders.find(
        (one) => one["list"] === list && one["title"] === title,
      );
    const refusedSince = async (): Promise<number> =>
      Number(
        field(field(await bridge.get("/v1/status"), "writeLimit"), "refused") ??
          0,
      ) - refusedBefore;

    await statement(
      "the whole library is read in with writes off",
      async () => {
        const report = await run({ apple_reminders_read_only: true });
        const held = await library(bridge);
        const reminders = await rows(reminderType);
        const lists = await rows(listType);
        const shared = held.lists
          .filter((one) => one["shared"] === true)
          .map((one) => one["id"]);
        const notEditable = [...reminders.values()].filter(
          (one) => one.properties["editable"] === false,
        ).length;
        const sharedReminders = held.reminders.filter((one) =>
          shared.includes(one["list"]),
        ).length;
        if (notEditable < sharedReminders)
          throw new Error(
            `${String(sharedReminders)} reminders are in shared lists and ${String(notEditable)} rows are marked not editable`,
          );
        return `${String(reminders.size)} reminders and ${String(lists.size)} lists, ${String(notEditable)} not editable (${report})`;
      },
    );

    await statement(
      "two runs with writes on send nothing, and the bridge refuses nothing outside the limit",
      async () => {
        const first = await run();
        const second = await run();
        const refused = await refusedSince();
        if (
          !first.includes("pushed 0") ||
          !second.includes("pushed 0") ||
          refused !== 0
        )
          throw new Error(
            `the runs reported "${first}" and "${second}", and the bridge refused ${String(refused)} writes outside the limit`,
          );
        return `${first}; ${second}`;
      },
    );

    const listRow = must(
      (await rows(listType)).get(`list:${list}`),
      "the check's list row",
    );
    // The rows the check makes are the owner's, under the owner's source.
    let made: Item | undefined;
    await statement(
      "a reminder made in Marfa reaches the check's list with its tag, flag, due time, URL and subtask",
      async () => {
        const parent = (made = await proof.create(marfa, reminderType, {
          title: `Live ${runId}`,
          status: "not_started",
          due_at: "2031-03-14T09:30:00.000Z",
          precision: "time",
          due_timezone: "Europe/London",
          url: "https://example.com/marfa-live",
        }));
        await proof.setTags(marfa, parent.id, ["marfalive", "favorite"]);
        const child = await proof.create(marfa, reminderType, {
          title: `Step ${runId}`,
          status: "not_started",
        });
        for (const [from, to, type] of [
          [parent, listRow, "in-collection"],
          [parent, child, "parent-of"],
        ] as const) {
          const { response, error } = await marfa.POST("/edges", {
            body: { from_id: from.id, to_id: to.id, edge_type: type },
          });
          if (!response.ok)
            throw new Error(`the edge was refused: ${JSON.stringify(error)}`);
        }
        await run();
        await run();
        const there = must(
          await reminderIn(`Live ${runId}`),
          "the reminder in Reminders",
        );
        const step = must(
          await reminderIn(`Step ${runId}`),
          "the subtask in Reminders",
        );
        const problems: string[] = [];
        if (JSON.stringify(there["tags"]) !== JSON.stringify(["marfalive"]))
          problems.push(`tags ${JSON.stringify(there["tags"])}`);
        if (there["flagged"] !== true) problems.push("not flagged");
        if (
          JSON.stringify(there["due"]) !==
          JSON.stringify({
            date: "2031-03-14",
            time: "09:30",
            timeZone: "Europe/London",
          })
        )
          problems.push(`due ${JSON.stringify(there["due"])}`);
        if (there["url"] !== "https://example.com/marfa-live")
          problems.push(`url ${String(there["url"])}`);
        if (step["parent"] !== there["id"])
          problems.push("the subtask is not under it");
        if (problems.length > 0) throw new Error(problems.join(", "));
        return `made as ${String(there["id"])}, alarms ${JSON.stringify(there["alarms"])}`;
      },
    );

    await statement(
      "an edit in Marfa reaches Reminders, and a change in Reminders reaches Marfa",
      async () => {
        const row = await proof.item(
          marfa,
          must(made, "the reminder made in Marfa").id,
        );
        await proof.edit(marfa, row, {
          title: `Live ${runId} edited`,
          priority: "medium",
        });
        await run();
        const edited = must(
          await reminderIn(`Live ${runId} edited`),
          "the edited reminder",
        );
        await bridge.send(
          `/v1/reminders/reminders/${String(edited["id"])}/change`,
          {
            request: randomUUID(),
            etag: edited["etag"],
            set: { notes: "From Reminders" },
          },
        );
        await run();
        const after = await proof.item(marfa, row.id);
        if (
          edited["priority"] !== 5 ||
          after.properties["description"] !== "From Reminders"
        )
          throw new Error(
            `Reminders holds priority ${String(edited["priority"])}, and the row's description is ${String(after.properties["description"])}`,
          );
        return "priority 5 in Reminders, the notes in Marfa";
      },
    );

    await statement(
      "a trash deletes the reminder, and a restore brings the same one back",
      async () => {
        const there = must(
          await reminderIn(`Live ${runId} edited`),
          "the reminder",
        );
        const row = must(made, "the reminder made in Marfa");
        await proof.trash(marfa, row.id);
        await run();
        if ((await reminderIn(`Live ${runId} edited`)) !== undefined)
          throw new Error("the reminder is still in Reminders");
        await proof.restore(marfa, row.id);
        await run();
        const back = must(
          await reminderIn(`Live ${runId} edited`),
          "the restored reminder",
        );
        if (back["id"] !== there["id"])
          throw new Error(
            `it came back as ${String(back["id"])}, not ${String(there["id"])}`,
          );
        return `the same reminder ${String(back["id"])} is back`;
      },
    );

    await statement(
      "the runs after send nothing, and nothing was refused outside the limit",
      async () => {
        const report = await run();
        const refused = await refusedSince();
        if (!report.includes("pushed 0") || refused !== 0)
          throw new Error(
            `the run reported "${report}", and the bridge refused ${String(refused)} writes outside the limit`,
          );
        return report;
      },
    );
  } finally {
    await server.stop();
    await statement("the check's list is deleted", () => cleanUp(bridge, list));
  }
  say(
    failures === 0
      ? `All ${String(statements)} statements held.`
      : `${String(failures)} of ${String(statements)} statements failed.`,
  );
  return failures === 0 ? 0 : 1;
}

try {
  process.exitCode = await main();
} catch (error) {
  say(
    `The check stopped: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
