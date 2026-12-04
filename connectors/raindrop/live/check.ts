import { existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { createServer, request as rawRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Fence, Made, trash, unsorted, type Entry } from "./fence.ts";

type ProofServerModule = typeof import("../../../scripts/proof/server.ts");
type ProofHostModule = typeof import("../../../scripts/proof/host.ts");
type ProofInstallModule = typeof import("../../../scripts/proof/install.ts");
type ProofConnectorModule =
  typeof import("../../../scripts/proof/connector.ts");
type StubModule = typeof import("../../../scripts/proof/raindrop-stub.ts");
type MarfaClient = Parameters<ProofConnectorModule["rowsOf"]>[0];
type Item = Awaited<ReturnType<ProofConnectorModule["item"]>>;
type Launched = Awaited<ReturnType<ProofConnectorModule["launchProof"]>>;
type Stub = InstanceType<StubModule["RaindropStub"]>;

const root = resolve(import.meta.dirname, "../../..");
const plugin = "raindrop";
const tag = "marfa-validation";
const realApi = "https://api.raindrop.io/rest/v1/";
const args = new Set(process.argv.slice(2));
const selfTest = args.has("--self-test");
const cleanOnly = args.has("--clean");
// Outside the temporary folder, which a supervisor such as heavy-run may
// delete when the run ends, taking the list clean-up needs.
const madeFile = join(
  homedir(),
  ".cache",
  "marfa-raindrop-live",
  selfTest ? "made-self-test.json" : "made.json",
);

const usage = `Usage: node --experimental-strip-types connectors/raindrop/live/check.ts [--self-test | --clean]

  (no option)   Run the check against the Raindrop account whose test token
                is in RAINDROP_TEST_TOKEN.
  --self-test   Run the check against the stand-in for Raindrop's API, with
                writes to objects the check did not make, to show the fence
                refuses them.
  --clean       Delete what an earlier run made and could not clean up, as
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

/** Every value printed passes through here, so the token never shows. */
const secrets: string[] = [];
function redact(text: string): string {
  let out = text;
  for (const secret of secrets) {
    if (secret !== "") out = out.split(secret).join("[redacted]");
  }
  return out;
}
function say(text: string): void {
  console.log(redact(text));
}

let stopping = false;
let current: Launched | undefined;
process.on("SIGINT", () => {
  if (stopping) {
    say(
      `Stopped again before clean-up finished. Run the check with --clean to delete what is listed in ${madeFile}.`,
    );
    process.exit(130);
  }
  stopping = true;
  say("Stopping: the connector is stopped and clean-up runs now.");
  current?.kill("SIGKILL");
});

let failures = 0;
let numbered = 0;

/** One numbered statement: `ok` with its evidence, or `FAIL` with why. It
 *  never throws, so a failure leaves the rest of the check to run. */
async function statement(
  text: string,
  observe: () => Promise<string>,
  always = false,
): Promise<boolean> {
  numbered += 1;
  const n = String(numbered).padStart(2, " ");
  if (stopping && !always) {
    failures += 1;
    say(`${n}. FAIL ${text}: not checked, the check was stopped`);
    return false;
  }
  try {
    const evidence = await observe();
    say(`${n}. ok   ${text}: ${evidence}`);
    return true;
  } catch (error) {
    failures += 1;
    say(
      `${n}. FAIL ${text}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

function must<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`no ${what}`);
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Bookmark {
  _id: number;
  link: string;
  title: string;
  note?: string;
  excerpt?: string;
  tags: string[];
  important?: boolean;
  collection: { $id: number };
  highlights?: { _id: string; text: string; note?: string }[];
}

interface Collection {
  _id: number;
  title: string;
  parent?: { $id: number } | null;
}

interface Answer {
  status: number;
  body: unknown;
}

/** The check's own requests to Raindrop, which go through the fence like the
 *  connector's and are marked as the check's. */
class Raindrop {
  private readonly fence: Fence;
  private readonly placeholder: string;

  constructor(fence: Fence, placeholder: string) {
    this.fence = fence;
    this.placeholder = placeholder;
  }

  async send(method: string, path: string, body?: unknown): Promise<Answer> {
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(new URL(path, this.fence.url), {
        method,
        headers: {
          Authorization: `Bearer ${this.placeholder}`,
          Accept: "application/json",
          "x-live-check": "1",
          ...(body !== undefined && { "Content-Type": "application/json" }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(120_000),
      });
      const text = await response.text();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        // Kept as text.
      }
      if (response.status === 429 && attempt < 5) {
        const wait = Number(response.headers.get("retry-after") ?? "5");
        await sleep(Math.min(Number.isFinite(wait) ? wait : 5, 60) * 1000);
        continue;
      }
      return { status: response.status, body: parsed };
    }
  }

  async read(path: string): Promise<Record<string, unknown>> {
    const answer = await this.send("GET", path);
    if (answer.status !== 200 || !isObject(answer.body))
      throw new Error(
        `GET ${path} answered ${String(answer.status)} ${JSON.stringify(answer.body)}`,
      );
    return answer.body;
  }

  async write(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    const answer = await this.send(method, path, body);
    if (
      answer.status !== 200 ||
      !isObject(answer.body) ||
      answer.body["result"] === false
    )
      throw new Error(
        `${method} ${path} answered ${String(answer.status)} ${JSON.stringify(answer.body)}`,
      );
    return answer.body;
  }

  /** Every bookmark in a collection, page by page, or, with `pages`, the
   *  first pages of them. */
  async all(
    space: number,
    options: { search?: string; sort?: string; pages?: number } = {},
  ): Promise<Bookmark[]> {
    const { search, sort, pages = Infinity } = options;
    const found: Bookmark[] = [];
    for (let page = 0; page < pages; page += 1) {
      const query = new URLSearchParams({
        perpage: "50",
        page: String(page),
        ...(search !== undefined && { search }),
        ...(sort !== undefined && { sort }),
      });
      const body = await this.read(
        `raindrops/${String(space)}?${query.toString()}`,
      );
      const items = Array.isArray(body["items"])
        ? (body["items"] as Bookmark[])
        : [];
      found.push(...items);
      if (items.length < 50) return found;
    }
    return found;
  }

  /** The bookmarks changed last in a collection, newest first: Raindrop's
   *  search lags new bookmarks by minutes, a listing does not. */
  recent(space: number, pages: number): Promise<Bookmark[]> {
    return this.all(space, { sort: "-lastUpdate", pages });
  }

  async bookmark(id: number): Promise<Bookmark> {
    const body = await this.read(`raindrop/${String(id)}`);
    return must(body["item"] as Bookmark | undefined, `bookmark ${String(id)}`);
  }

  async collections(): Promise<Collection[]> {
    const [top, nested] = await Promise.all([
      this.read("collections"),
      this.read("collections/childrens"),
    ]);
    const byId = new Map<number, Collection>();
    for (const body of [top, nested]) {
      for (const one of Array.isArray(body["items"])
        ? (body["items"] as Collection[])
        : [])
        byId.set(one._id, one);
    }
    return [...byId.values()];
  }

  /** Tag names, or `undefined` where the API has no tag listing. */
  async tags(): Promise<string[] | undefined> {
    const answer = await this.send("GET", "tags");
    if (answer.status === 404) return undefined;
    if (answer.status !== 200 || !isObject(answer.body))
      throw new Error(`GET tags answered ${String(answer.status)}`);
    const items = Array.isArray(answer.body["items"])
      ? answer.body["items"]
      : [];
    return items
      .map((one) => (isObject(one) ? one["_id"] : undefined))
      .filter((one): one is string => typeof one === "string");
  }

  async make(
    title: string,
    link: string,
    collection: number,
  ): Promise<Bookmark> {
    const body = await this.write("POST", "raindrop", {
      link,
      title,
      tags: [tag],
      collection: { $id: collection },
    });
    return must(body["item"] as Bookmark | undefined, `bookmark ${title}`);
  }

  async makeCollection(title: string, parent?: number): Promise<Collection> {
    const body = await this.write("POST", "collection", {
      title,
      ...(parent !== undefined && { parent: { $id: parent } }),
    });
    return must(body["item"] as Collection | undefined, `collection ${title}`);
  }
}

/** Sends a request with its path exactly as written, which `fetch` would
 *  resolve first, and answers its status. */
function sendAsWritten(
  base: string,
  method: string,
  path: string,
  placeholder: string,
  body?: string,
): Promise<number> {
  const { hostname, port } = new URL(base);
  return new Promise((done, fail) => {
    const req = rawRequest(
      {
        host: hostname,
        port,
        method,
        path,
        headers: {
          Authorization: `Bearer ${placeholder}`,
          "x-live-check": "1",
          ...(body !== undefined && {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(body)),
          }),
        },
      },
      (res) => {
        res.resume();
        done(res.statusCode ?? 0);
      },
    );
    req.on("error", fail);
    req.end(body);
  });
}

const ours = (one: Bookmark): boolean =>
  one.tags.some((name) => name.toLowerCase().startsWith(tag));

/** How many pages, newest first, are listed where the check looks for what
 *  it made: its own collections, Unsorted and Trash, where the fence lets it
 *  put bookmarks. */
const recentPages = 10;

/**
 * The bookmarks carrying the check's tag, and the collections named for it,
 * found by listing, not by search: Raindrop's search can miss a bookmark made
 * minutes before. Search adds what it finds.
 */
async function findOurs(
  raindrop: Raindrop,
  known: readonly number[],
): Promise<{ bookmarks: Bookmark[]; collections: Collection[] }> {
  const collections = (await raindrop.collections()).filter((one) =>
    one.title.startsWith(`${tag} `),
  );
  const spaces = new Set([
    ...known,
    ...collections.map((one) => one._id),
    unsorted,
    trash,
  ]);
  const byId = new Map<number, Bookmark>();
  for (const space of spaces) {
    for (const one of await raindrop.recent(space, recentPages))
      byId.set(one._id, one);
  }
  for (const one of await raindrop.all(0, {
    search: `#${tag}`,
    pages: recentPages,
  }))
    byId.set(one._id, one);
  return {
    bookmarks: [...byId.values()].filter(ours),
    collections,
  };
}

/**
 * Deletes everything the check made, whatever happened before: each bookmark
 * moved to Trash and deleted again until Raindrop answers 404, each
 * collection deleted, Trash listed for anything left, and the tags read.
 * The made-ids file is cleared only once all of it is proved gone.
 */
async function cleanUp(
  raindrop: Raindrop,
  fence: Fence,
  made: Made,
  prefix: string,
): Promise<void> {
  // The check refuses to start while anything carries its tag, so a bookmark
  // that does, under its own address, can only be one it made and lost the id
  // of; a collection named as it names its own likewise.
  // The fence's first read of the account, when it took one, rules out
  // anything that was there before.
  const adopt = async (): Promise<number> => {
    let adopted = 0;
    const found = await findOurs(raindrop, [...made.collections]);
    for (const one of found.collections) {
      if (
        !made.collections.has(one._id) &&
        !fence.existedBefore("collection", one._id)
      ) {
        made.collection(one._id);
        adopted += 1;
      }
    }
    for (const one of found.bookmarks) {
      if (
        one.link.startsWith(prefix) &&
        !made.raindrops.has(one._id) &&
        !fence.existedBefore("raindrop", one._id)
      ) {
        made.raindrop(one._id);
        adopted += 1;
      }
    }
    return adopted;
  };
  let adopted = 0;
  try {
    adopted = await adopt();
  } catch (error) {
    say(
      `   Could not search for what the check made: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let goneRaindrop: string | undefined;
  let goneCollection: string | undefined;

  await statement(
    "every bookmark the check made is deleted for good: moved to Trash, deleted again, and answered 404",
    async () => {
      const kept: string[] = [];
      const ids = [...made.raindrops];
      for (const id of ids) {
        let answer = await raindrop.send("GET", `raindrop/${String(id)}`);
        for (let tries = 0; answer.status !== 404 && tries < 3; tries += 1) {
          await raindrop.send("DELETE", `raindrop/${String(id)}`);
          answer = await raindrop.send("GET", `raindrop/${String(id)}`);
        }
        if (answer.status === 404) {
          goneRaindrop ??= `GET raindrop/${String(id)} answered ${String(answer.status)} ${JSON.stringify(answer.body)}`;
          made.raindrops.delete(id);
          made.save();
        } else
          kept.push(
            `${String(id)} answered ${String(answer.status)} ${JSON.stringify(answer.body)}`,
          );
      }
      if (kept.length > 0) throw new Error(`still there: ${kept.join("; ")}`);
      return `${String(ids.length)} bookmarks answer 404${adopted > 0 ? `, ${String(adopted)} of them found by tag and address` : ""}`;
    },
    true,
  );

  await statement(
    "every collection the check made is deleted",
    async () => {
      const kept: string[] = [];
      const ids = [...made.collections].reverse();
      for (const id of ids) {
        let answer = await raindrop.send("GET", `collection/${String(id)}`);
        for (let tries = 0; answer.status !== 404 && tries < 2; tries += 1) {
          const deleted = await raindrop.send(
            "DELETE",
            `collection/${String(id)}`,
          );
          if (deleted.status === 403)
            kept.push(`${String(id)}: ${JSON.stringify(deleted.body)}`);
          answer = await raindrop.send("GET", `collection/${String(id)}`);
        }
        if (answer.status === 404) {
          goneCollection ??= `GET collection/${String(id)} answered ${String(answer.status)} ${JSON.stringify(answer.body)}`;
          made.collections.delete(id);
          made.save();
        } else
          kept.push(
            `${String(id)} answered ${String(answer.status)} ${JSON.stringify(answer.body)}`,
          );
      }
      if (kept.length > 0) throw new Error(`still there: ${kept.join("; ")}`);
      return `${String(ids.length)} collections answer 404`;
    },
    true,
  );

  await statement(
    "Raindrop answers 404 for a bookmark deleted for good and for a deleted collection",
    () => {
      const answers = [goneRaindrop, goneCollection].filter(
        (one): one is string => one !== undefined,
      );
      if (answers.length === 0)
        return Promise.reject(new Error("nothing was deleted to ask about"));
      return Promise.resolve(answers.join("; "));
    },
    true,
  );

  await statement(
    "Trash holds nothing the check made, and nothing carries its tag",
    async () => {
      const left = (await raindrop.all(trash)).filter(
        (one) =>
          made.raindrops.has(one._id) ||
          (ours(one) && one.link.startsWith(prefix)),
      );
      for (const one of left) {
        await raindrop.send("DELETE", `raindrop/${String(one._id)}`);
      }
      const tagged = [
        ...(await raindrop.all(0)),
        ...(await raindrop.all(trash)),
      ].filter(ours);
      if (left.length > 0 || tagged.length > 0)
        throw new Error(
          `Trash held ${String(left.length)} of the check's bookmarks (deleted now); ${String(tagged.length)} bookmarks carry ${tag}`,
        );
      return "none in Trash, none tagged";
    },
    true,
  );

  await statement(
    `no ${tag} tag is left in Raindrop's tag list`,
    async () => {
      let left: string[] = [];
      let listed = true;
      for (let tries = 0; tries < 4; tries += 1) {
        const names = await raindrop.tags();
        if (names === undefined) {
          listed = false;
          const all = [
            ...(await raindrop.all(0)),
            ...(await raindrop.all(trash)),
          ];
          left = [
            ...new Set(
              all.flatMap((one) =>
                one.tags.filter((name) => name.toLowerCase().startsWith(tag)),
              ),
            ),
          ];
        } else
          left = names.filter((name) => name.toLowerCase().startsWith(tag));
        if (left.length === 0) break;
        await sleep(selfTest ? 200 : 5000);
      }
      if (left.length > 0) throw new Error(`left: ${left.join(", ")}`);
      return listed
        ? "GET /tags names none"
        : "no tag listing here, and no bookmark carries one";
    },
    true,
  );

  if (made.raindrops.size === 0 && made.collections.size === 0) {
    made.unrecorded.length = 0;
    made.save();
  }
  if (!made.empty())
    say(
      `   Not everything was cleaned up. What is left is listed in ${made.file}; run the check with --clean to try again.`,
    );
}

/** The library the self-test starts the stand-in with: what the check must
 *  never change. */
function seed(stub: Stub): {
  reading: number;
  seeded: number;
  library: () => string;
} {
  const reading = stub.collection("Reading");
  const papers = stub.collection("Papers", { parent: { $id: reading._id } });
  const article = stub.bookmark("An article", {
    collection: { $id: reading._id },
    tags: ["reading"],
    important: true,
  });
  stub.bookmark("A paper", { collection: { $id: papers._id } });
  stub.bookmark("Loose", {});
  stub.bookmark("Binned", { collection: { $id: trash } });
  stub.highlight(article._id, "A passage", "teal");
  const ids = new Set([...stub.bookmarks.keys(), ...stub.collections.keys()]);
  const library = (): string =>
    JSON.stringify([
      ...[...stub.bookmarks.values()].filter((one) => ids.has(one._id)),
      ...[...stub.collections.values()].filter((one) => ids.has(one._id)),
    ]);
  return { reading: reading._id, seeded: article._id, library };
}

async function load<T>(path: string): Promise<T> {
  const file = join(root, path);
  if (!existsSync(file))
    throw new Error(`${path} is missing; run pnpm build first`);
  return (await import(pathToFileURL(file).href)) as T;
}

/** The ES module build of `@withmarfa/client`, as the scripts package
 *  resolves it: this folder has no dependency of its own on it. */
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
  ) as { exports: Record<string, { import: { default: string } }> };
  const entry = must(manifest.exports["."], "client entry").import.default;
  return (await import(pathToFileURL(join(folder, entry)).href)) as Awaited<
    ReturnType<typeof marfaClient>
  >;
}

async function main(): Promise<number> {
  // What a stopped self-test made went with its stand-in.
  if (selfTest) rmSync(madeFile, { force: true });
  const made = new Made(madeFile);
  let stub: Stub | undefined;
  let upstream = realApi;
  let token = process.env["RAINDROP_TEST_TOKEN"] ?? "";
  // Read once and removed, so no process the check starts, the Marfa server
  // included, inherits it.
  Reflect.deleteProperty(process.env, "RAINDROP_TEST_TOKEN");
  if (selfTest) {
    const { RaindropStub } = await load<StubModule>(
      "scripts/dist/proof/raindrop-stub.js",
    );
    stub = await new RaindropStub(`stub-${randomUUID()}`).start();
    upstream = stub.url;
    token = stub.token;
  } else if (token === "") {
    say(
      "Set RAINDROP_TEST_TOKEN to a Raindrop test token, or run with --self-test.",
    );
    return 2;
  }
  secrets.push(token);
  const placeholder = `live-check-${randomUUID()}`;
  const fence = await new Fence({ upstream, token, placeholder, made }).start();
  const raindrop = new Raindrop(fence, placeholder);
  const prefix = "https://example.com/marfa-validation/";
  try {
    if (cleanOnly) {
      if (made.empty()) say(`Nothing to clean: ${madeFile} lists nothing.`);
      else say(`Cleaning up what ${madeFile} lists.`);
      await cleanUp(raindrop, fence, made, prefix);
      return failures > 0 || fence.violations.length > 0 ? 1 : 0;
    }
    return await check(raindrop, fence, made, stub, placeholder, prefix);
  } finally {
    current?.kill("SIGKILL");
    await fence.close();
    await stub?.close();
  }
}

/** What already carries the check's tag or is named for it. Search finds a
 *  bookmark tagged long ago; the ones changed last, listed, find one tagged
 *  in the last minutes, which search can miss. */
async function alreadyTagged(
  raindrop: Raindrop,
): Promise<{ tagged: Set<number>; named: Collection[] }> {
  const found = await findOurs(raindrop, []);
  const tagged = new Set(found.bookmarks.map((one) => one._id));
  for (const one of [
    ...(await raindrop.recent(0, recentPages)),
    ...(await raindrop.all(trash)),
  ]) {
    if (ours(one)) tagged.add(one._id);
  }
  return { tagged, named: found.collections };
}

async function preflight(
  raindrop: Raindrop,
  made: Made,
): Promise<string | undefined> {
  if (!made.empty())
    return `${made.file} lists what an earlier run made; run the check with --clean first`;
  const user = await raindrop.send("GET", "user");
  if (user.status !== 200)
    return `Raindrop refused the token: GET user answered ${String(user.status)}`;
  const { tagged, named } = await alreadyTagged(raindrop);
  const names = (await raindrop.tags())?.filter((name) =>
    name.toLowerCase().startsWith(tag),
  );
  if (tagged.size > 0 || (names?.length ?? 0) > 0 || named.length > 0)
    return `Raindrop already holds ${String(tagged.size)} bookmarks tagged ${tag}, ${String(names?.length ?? 0)} such tags and ${String(named.length)} collections named for it; remove them (or run --clean) first`;
  return undefined;
}

async function check(
  raindrop: Raindrop,
  fence: Fence,
  made: Made,
  stub: Stub | undefined,
  placeholder: string,
  prefix: string,
): Promise<number> {
  const refused = await preflight(raindrop, made);
  if (refused !== undefined) {
    say(`The check did not start: ${refused}.`);
    return 2;
  }
  const seeded = stub === undefined ? undefined : seed(stub);
  const untouched = seeded?.library();
  await fence.inventory();
  // A bookmark the self-test makes as the check would and loses the id of.
  let lost: number | undefined;
  const { ProofServer } = await load<ProofServerModule>(
    "scripts/dist/proof/server.js",
  );
  const { freshConnectorKey, setSettings } = await load<ProofHostModule>(
    "scripts/dist/proof/host.js",
  );
  const { installerKeyAt } = await load<ProofInstallModule>(
    "scripts/dist/proof/install.js",
  );
  const proof = await load<ProofConnectorModule>(
    "scripts/dist/proof/connector.js",
  );
  const entry = join(root, "connectors/raindrop/dist/main.js");
  if (!existsSync(entry))
    throw new Error(
      "connectors/raindrop/dist is missing; run pnpm build first",
    );
  const client = await marfaClient();

  const server = new ProofServer();
  const runId = randomBytes(3).toString("hex");
  const linkOf = (name: string): string => `${prefix}${runId}/${name}`;
  const name = (what: string): string => `${tag} ${runId} ${what}`;
  try {
    const booted = await server.boot();
    secrets.push(booted.key, booted.managementKey);
    const marfa = client.createClient({
      baseUrl: booted.url,
      credential: booted.key,
    });
    const minted = await freshConnectorKey(booted.url, plugin);
    secrets.push(minted.key);
    // Page copies stay off: they would download every saved page.
    const installer = client.createClient({
      baseUrl: booted.url,
      credential: installerKeyAt(booted.url),
    });
    const mapping = await installer.GET("/plugins/{name}/connector/mapping", {
      params: { path: { name: plugin } },
    });
    const kinds = must(mapping.data, "mapping").kinds as Record<
      string,
      Record<string, unknown>
    >;
    const saved = await installer.PUT("/plugins/{name}/connector/mapping", {
      params: { path: { name: plugin } },
      body: {
        version: must(mapping.data, "mapping").version,
        kinds: { copy: { ...kinds["copy"], enabled: false } },
      } as never,
    });
    if (saved.data === undefined)
      throw new Error(
        `the mapping was refused: ${JSON.stringify(saved.error)}`,
      );

    const pause = (seconds: number): Promise<void> =>
      sleep(selfTest ? 200 : seconds * 1000);

    /** One `--once` run of the real connector, its settings set first. A
     *  run that finds the hold of one stopped before waits it out. */
    const run = async (
      more: Record<string, unknown> = {},
    ): Promise<{ code: number; output: string }> => {
      for (let tries = 0; ; tries += 1) {
        await setSettings(booted.url, plugin, {
          raindrop_token: placeholder,
          raindrop_api_url: fence.url,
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
        current = launched;
        let output = "";
        launched.stdout?.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
        launched.stderr?.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
        const exit = await launched.exited;
        current = undefined;
        const until = /holds this connector until (\S+?),? so/.exec(
          output,
        )?.[1];
        if (until === undefined || tries >= 3 || stopping)
          return { code: exit.code ?? -1, output: redact(output) };
        await sleep(Math.max(0, Date.parse(until) - Date.now()) + 1000);
      }
    };
    const tail = (output: string): string =>
      output.trim().split("\n").slice(-6).join(" | ");
    /** Runs until `settled` answers its evidence, a few runs at most. */
    const runsUntil = async (
      settled: () => Promise<string | undefined>,
      more: Record<string, unknown> = {},
      most = 4,
    ): Promise<string> => {
      let last = "";
      for (let at = 1; at <= most && !stopping; at += 1) {
        const ran = await run(more);
        last = `run ${String(at)} exited ${String(ran.code)}${ran.code === 0 ? "" : `: ${tail(ran.output)}`}`;
        try {
          const done = await settled();
          if (done !== undefined && ran.code === 0)
            return `${done} (after ${String(at)} run${at === 1 ? "" : "s"})`;
          if (done === undefined) last += "; not there yet";
        } catch (error) {
          last += `; ${error instanceof Error ? error.message : String(error)}`;
        }
        await pause(5);
      }
      throw new Error(last);
    };

    const bookmarks = (): Promise<Map<string, Item>> =>
      proof.rowsOf(marfa, "raindrop.bookmark", minted.source);
    const collections = (): Promise<Map<string, Item>> =>
      proof.rowsOf(marfa, "raindrop.collection", minted.source);
    const highlights = (): Promise<Map<string, Item>> =>
      proof.rowsOf(marfa, "raindrop.highlight", minted.source);
    const rowOf = async (
      kind: "bookmark" | "collection",
      id: number,
    ): Promise<Item | undefined> =>
      (await (kind === "bookmark" ? bookmarks() : collections())).get(
        `${kind}:${String(id)}`,
      );
    const targets = async (from: Item, type: string): Promise<string[]> => {
      const { data, error } = await marfa.GET("/items/{id}/edges", {
        params: { path: { id: from.id }, query: { edge_type: type } },
      });
      if (data === undefined)
        throw new Error(`the edges were refused: ${JSON.stringify(error)}`);
      return data.data
        .filter((edge) => edge.from_id === from.id)
        .map((edge) => edge.to_id);
    };
    const connect = async (
      from: Item,
      to: Item,
      type: string,
    ): Promise<void> => {
      const { error, response } = await marfa.POST("/edges", {
        body: { from_id: from.id, to_id: to.id, edge_type: type },
      });
      if (!response.ok)
        throw new Error(`the edge was refused: ${JSON.stringify(error)}`);
    };
    const disconnect = async (from: Item, type: string): Promise<void> => {
      const { data } = await marfa.GET("/items/{id}/edges", {
        params: { path: { id: from.id }, query: { edge_type: type } },
      });
      for (const edge of (data?.data ?? []).filter(
        (one) => one.from_id === from.id,
      )) {
        await marfa.DELETE("/edges/{id}", {
          params: { path: { id: edge.id } },
        });
      }
    };
    const fresh = (row: Item): Promise<Item> => proof.item(marfa, row.id);
    const sentBy = (from: number): string[] =>
      fence
        .writesSince(from, "connector")
        .map((one) => `${one.method} ${one.path} ${one.verdict}`);

    say(
      `Live check of the Raindrop connector${selfTest ? ", self-test against the stand-in" : ""}, run ${runId}. Made ids are kept in ${made.file}.`,
    );

    // 1. The first import, read only.
    const importStart = fence.entries.length;
    await statement(
      "a first import with raindrop_read_only on brings in every bookmark, Trash included, as /user/stats and the listings count them",
      () =>
        runsUntil(
          async () => {
            const active = await raindrop.all(0);
            const binned = await raindrop.all(trash);
            const stats = await raindrop.read("user/stats");
            const count = (id: number): number | undefined =>
              (Array.isArray(stats["items"]) ? stats["items"] : [])
                .filter(isObject)
                .find((one) => one["_id"] === id)?.["count"] as
                number | undefined;
            const rows = await bookmarks();
            const problems: string[] = [];
            if (count(0) !== active.length || count(trash) !== binned.length)
              problems.push(
                `/user/stats counts ${String(count(0))} and ${String(count(trash))} in Trash, the listings ${String(active.length)} and ${String(binned.length)}`,
              );
            const want = new Set(
              [...active, ...binned].map(
                (one) => `bookmark:${String(one._id)}`,
              ),
            );
            const missing = [...want].filter((key) => !rows.has(key));
            const extra = [...rows.keys()].filter((key) => !want.has(key));
            const wrong = binned.filter(
              (one) =>
                rows.get(`bookmark:${String(one._id)}`)?.state !== "archived",
            );
            if (missing.length > 0)
              problems.push(`${String(missing.length)} have no row`);
            if (extra.length > 0)
              problems.push(`${String(extra.length)} rows have no bookmark`);
            if (wrong.length > 0)
              problems.push(
                `${String(wrong.length)} in Trash are not archived in Marfa`,
              );
            if (missing.length > 0) return undefined;
            if (problems.length > 0) throw new Error(problems.join("; "));
            return `${String(active.length)} bookmarks and ${String(binned.length)} in Trash, ${String(rows.size)} rows, the Trash ones archived`;
          },
          { raindrop_read_only: true },
          3,
        ),
    );
    await statement(
      "the first import brings in every collection, nested ones included",
      async () => {
        const listed = await raindrop.collections();
        const rows = await collections();
        const missing = listed.filter(
          (one) => !rows.has(`collection:${String(one._id)}`),
        );
        if (missing.length > 0 || rows.size !== listed.length)
          throw new Error(
            `${String(listed.length)} collections listed, ${String(rows.size)} rows, ${String(missing.length)} missing`,
          );
        return `${String(listed.length)} collections, ${String(rows.size)} rows`;
      },
    );
    await statement("the first import brings in every highlight", async () => {
      const listed = [
        ...(await raindrop.all(0)),
        ...(await raindrop.all(trash)),
      ].flatMap((one) => one.highlights ?? []);
      const rows = await highlights();
      const missing = listed.filter((one) => !rows.has(`highlight:${one._id}`));
      const counted = await raindrop.send("GET", "highlights?perpage=50");
      const across =
        counted.status === 200 && isObject(counted.body)
          ? `; /highlights answers ${String(Array.isArray(counted.body["items"]) ? counted.body["items"].length : 0)} on its first page`
          : "";
      if (missing.length > 0 || rows.size !== listed.length)
        throw new Error(
          `${String(listed.length)} highlights listed, ${String(rows.size)} rows, ${String(missing.length)} missing${across}`,
        );
      return `${String(listed.length)} highlights, ${String(rows.size)} rows${across}`;
    });
    await statement("the read-only import sent Raindrop no write", () => {
      const writes = sentBy(importStart);
      return writes.length > 0
        ? Promise.reject(new Error(writes.join(", ")))
        : Promise.resolve(
            `${String(fence.entries.length - importStart)} requests through the fence, every one a read`,
          );
    });

    // 2. Both ways, on what the check makes.
    const top = await raindrop.makeCollection(name("collection"));
    const child = await raindrop.makeCollection(name("nested"), top._id);
    const bin = await raindrop.makeCollection(name("binned in Marfa"));
    const batchHome = await raindrop.makeCollection(name("mass delete"));
    const empty = await raindrop.makeCollection(name("empty"));
    const a = await raindrop.make(name("A"), linkOf("a"), top._id);
    const b = await raindrop.make(name("B"), linkOf("b"), top._id);
    const c = await raindrop.make(name("C"), linkOf("c"), child._id);
    const d = await raindrop.make(name("D"), linkOf("d"), top._id);
    const g = [
      await raindrop.make(name("G1"), linkOf("g1"), bin._id),
      await raindrop.make(name("G2"), linkOf("g2"), bin._id),
    ];
    const batch: Bookmark[] = [];
    for (let at = 1; at <= 24; at += 1)
      batch.push(
        await raindrop.make(
          name(`batch ${String(at)}`),
          linkOf(`batch-${String(at)}`),
          batchHome._id,
        ),
      );

    await statement(
      "Raindrop answers result:true when everything in an empty collection the check made is moved to Unsorted",
      async () => {
        const answer = await raindrop.send(
          "PUT",
          `raindrops/${String(empty._id)}`,
          { collection: { $id: unsorted } },
        );
        const told = `PUT raindrops/${String(empty._id)} answered ${String(answer.status)} ${JSON.stringify(answer.body)}`;
        if (
          answer.status !== 200 ||
          !isObject(answer.body) ||
          answer.body["result"] === false
        )
          throw new Error(
            `${told}; a collection delete that moves its bookmarks out first would never finish`,
          );
        return told;
      },
    );

    await statement(
      "collections and bookmarks the check made in Raindrop appear in Marfa, nested and filed",
      () =>
        runsUntil(async () => {
          const rows = await bookmarks();
          const cols = await collections();
          const all = [a, b, c, d, ...g, ...batch];
          if (all.some((one) => !rows.has(`bookmark:${String(one._id)}`)))
            return undefined;
          const topRow = must(
            cols.get(`collection:${String(top._id)}`),
            "top row",
          );
          const childRow = must(
            cols.get(`collection:${String(child._id)}`),
            "nested row",
          );
          const aRow = must(rows.get(`bookmark:${String(a._id)}`), "A row");
          const problems: string[] = [];
          if (!(await targets(topRow, "parent-of")).includes(childRow.id))
            problems.push("the nested collection is not under its parent");
          if ((await targets(aRow, "in-collection")).join() !== topRow.id)
            problems.push("A is not in its collection");
          if (aRow.properties["url"] !== a.link)
            problems.push(`A's url is ${String(aRow.properties["url"])}`);
          if (problems.length > 0) throw new Error(problems.join("; "));
          return `${String(all.length)} bookmarks and 5 collections, the nested one under its parent, A in its collection`;
        }),
    );

    // Made in Marfa.
    const topRow = await rowOf("collection", top._id);
    const childRow = await rowOf("collection", child._id);
    let mRow: Item | undefined;
    let nRow: Item | undefined;
    let hRow: Item | undefined;
    await statement(
      "a bookmark, a collection and a highlight made in Marfa appear in Raindrop",
      async () => {
        const home = must(topRow, "row for the check's collection");
        const aRow = must(await rowOf("bookmark", a._id), "row for A");
        mRow = await proof.create(marfa, "raindrop.bookmark", {
          url: linkOf("m"),
          title: name("M, made in Marfa"),
        });
        await proof.setTags(marfa, mRow.id, [tag]);
        await connect(mRow, home, "in-collection");
        nRow = await proof.create(marfa, "raindrop.collection", {
          title: name("made in Marfa"),
        });
        await connect(home, nRow, "parent-of");
        hRow = await proof.create(marfa, "raindrop.highlight", {
          text: "Example Domain",
          note: tag,
        });
        await connect(hRow, aRow, "excerpt-of");
        return runsUntil(async () => {
          const m = await fresh(must(mRow, "M"));
          const n = await fresh(must(nRow, "N"));
          const h = await fresh(must(hRow, "H"));
          const mId = Number(m.properties["raindrop_id"]);
          const nId = Number(n.properties["collection_id"]);
          const hId = h.properties["highlight_id"];
          if (!mId || !nId || typeof hId !== "string") return undefined;
          const problems: string[] = [];
          const held = await raindrop.bookmark(mId);
          if (held.collection.$id !== top._id)
            problems.push(`M is in ${String(held.collection.$id)}`);
          if (!held.tags.includes(tag))
            problems.push(`M has tags ${held.tags.join()}`);
          const col = await raindrop.read(`collection/${String(nId)}`);
          const item = col["item"] as Collection | undefined;
          if (item?.parent?.$id !== top._id)
            problems.push(`N's parent is ${String(item?.parent?.$id)}`);
          const passage = (await raindrop.bookmark(a._id)).highlights?.find(
            (one) => one._id === hId,
          );
          if (passage?.text !== "Example Domain")
            problems.push("H is not on A");
          if (problems.length > 0) throw new Error(problems.join("; "));
          return `M is ${String(mId)} in the check's collection, N is ${String(nId)} under it, H is ${hId} on A`;
        });
      },
    );

    await statement(
      "title, note, tags and favorite edited in Raindrop reach Marfa",
      async () => {
        await raindrop.write("PUT", `raindrop/${String(a._id)}`, {
          title: name("A, renamed in Raindrop"),
          note: "Note from Raindrop",
          tags: [tag, `${tag}-from-raindrop`],
          important: true,
        });
        return runsUntil(async () => {
          const row = must(await rowOf("bookmark", a._id), "row for A");
          const tags = await proof.tagsOf(marfa, row.id);
          if (row.properties["title"] !== name("A, renamed in Raindrop"))
            return undefined;
          if (
            row.properties["notes"] !== "Note from Raindrop" ||
            !tags.includes(`${tag}-from-raindrop`) ||
            !tags.includes("favorite")
          )
            throw new Error(
              `notes ${String(row.properties["notes"])}, tags ${tags.join()}`,
            );
          return `title, notes and tags ${tags.join(", ")}`;
        });
      },
    );

    await statement(
      "title, note, tags and favorite edited in Marfa reach Raindrop, and a highlight's note",
      async () => {
        const bRow = must(await rowOf("bookmark", b._id), "row for B");
        await proof.edit(marfa, bRow, {
          title: name("B, renamed in Marfa"),
          notes: "Note from Marfa",
        });
        await proof.setTags(marfa, bRow.id, [
          tag,
          `${tag}-from-marfa`,
          "favorite",
        ]);
        const aRow = must(await rowOf("bookmark", a._id), "row for A");
        await proof.setTags(marfa, aRow.id, [tag]);
        const h = await fresh(must(hRow, "H"));
        await proof.edit(marfa, h, { note: "Highlight note from Marfa" });
        return runsUntil(async () => {
          const held = await raindrop.bookmark(b._id);
          const aHeld = await raindrop.bookmark(a._id);
          const passage = aHeld.highlights?.find(
            (one) => one._id === h.properties["highlight_id"],
          );
          if (held.title !== name("B, renamed in Marfa")) return undefined;
          const problems: string[] = [];
          if (held.note !== "Note from Marfa")
            problems.push(`B's note is ${String(held.note)}`);
          if (
            !held.tags.includes(`${tag}-from-marfa`) ||
            held.important !== true
          )
            problems.push(
              `B has tags ${held.tags.join()} and important ${String(held.important)}`,
            );
          if (aHeld.tags.join() !== tag || aHeld.important === true)
            problems.push(
              `A has tags ${aHeld.tags.join()} and important ${String(aHeld.important)}`,
            );
          if (passage?.note !== "Highlight note from Marfa")
            problems.push(`H's note is ${String(passage?.note)}`);
          if (problems.length > 0) throw new Error(problems.join("; "));
          return `B renamed, noted, tagged and made a favorite; A untagged and unfavorited; H's note changed`;
        });
      },
    );

    await statement(
      "a bookmark moved in Marfa moves in Raindrop, and one moved in Raindrop moves in Marfa",
      async () => {
        const bRow = must(await rowOf("bookmark", b._id), "row for B");
        await disconnect(bRow, "in-collection");
        await connect(bRow, must(childRow, "nested row"), "in-collection");
        await raindrop.write("PUT", `raindrop/${String(c._id)}`, {
          collection: { $id: top._id },
        });
        return runsUntil(async () => {
          const held = await raindrop.bookmark(b._id);
          const cRow = must(await rowOf("bookmark", c._id), "row for C");
          const cIn = await targets(cRow, "in-collection");
          if (held.collection.$id !== child._id || cIn.join() !== topRow?.id)
            return undefined;
          return "B is in the nested collection in Raindrop; C is in the top collection in Marfa";
        });
      },
    );

    await statement(
      "a bookmark trashed in Marfa goes to Raindrop's Trash and is not deleted",
      async () => {
        const dRow = must(await rowOf("bookmark", d._id), "row for D");
        await proof.trash(marfa, dRow.id);
        const from = fence.entries.length;
        return runsUntil(async () => {
          const answer = await raindrop.send(
            "GET",
            `raindrop/${String(d._id)}`,
          );
          const deletes = fence
            .writesSince(from, "connector")
            .filter((one) => one.method === "DELETE");
          if (deletes.length > 0)
            throw new Error(`it sent ${deletes.map((one) => one.path).join()}`);
          if (answer.status !== 200)
            throw new Error(`D answers ${String(answer.status)}`);
          const held = (answer.body as { item: Bookmark }).item;
          return held.collection.$id === trash
            ? "D is in Trash and answers 200"
            : undefined;
        });
      },
    );

    await statement(
      "a bookmark restored in Marfa leaves Raindrop's Trash",
      async () => {
        const dRow = must(await rowOf("bookmark", d._id), "row for D");
        await proof.restore(marfa, dRow.id);
        return runsUntil(async () => {
          const held = await raindrop.bookmark(d._id);
          if (held.collection.$id === trash) return undefined;
          if (held.collection.$id !== top._id)
            throw new Error(
              `D is in ${String(held.collection.$id)}, not its collection`,
            );
          return "D is back in its collection";
        });
      },
    );

    await statement(
      "a create whose answer is lost ends with one bookmark, linked to its row",
      async () => {
        const link = linkOf("e");
        const row = await proof.create(marfa, "raindrop.bookmark", {
          url: link,
          title: name("E, answer lost"),
        });
        await proof.setTags(marfa, row.id, [tag]);
        await connect(row, must(topRow, "top row"), "in-collection");
        const from = fence.entries.length;
        fence.loseNextCreate();
        const first = await run();
        return runsUntil(async () => {
          const sent = fence.entries
            .slice(from)
            .filter(
              (one) =>
                one.method === "POST" &&
                one.path === "raindrop" &&
                one.link === link &&
                one.verdict !== "refused",
            );
          const held = (await raindrop.all(top._id)).filter(
            (one) => one.link === link,
          );
          const named = (await fresh(row)).properties["raindrop_id"];
          if (named === undefined) return undefined;
          const linked = JSON.stringify(named);
          if (
            sent.length !== 1 ||
            held.length !== 1 ||
            JSON.stringify(String(held[0]?._id)) !== linked
          )
            throw new Error(
              `${String(sent.length)} creates sent, ${String(held.length)} bookmarks hold the link, the row names ${linked}`,
            );
          return `the run that lost the answer exited ${String(first.code)}; one create, one bookmark ${linked}, linked`;
        });
      },
    );

    await statement(
      "429 with Retry-After is waited out, and the edit lands",
      async () => {
        const cRow = must(await rowOf("bookmark", c._id), "row for C");
        await proof.edit(marfa, cRow, { title: name("C, after a 429") });
        const from = fence.entries.length;
        fence.throttle(3);
        return runsUntil(async () => {
          const throttled = fence.entries
            .slice(from)
            .filter((one) => one.verdict === "throttled").length;
          const held = await raindrop.bookmark(c._id);
          if (held.title !== name("C, after a 429")) return undefined;
          return `${String(throttled)} answers of 429 with Retry-After: 2, then the title landed`;
        });
      },
    );

    await statement(
      "a run killed mid-run and started again ends consistent: each bookmark made once and linked",
      async () => {
        const rows: Item[] = [];
        for (const at of [1, 2, 3, 4]) {
          const row = await proof.create(marfa, "raindrop.bookmark", {
            url: linkOf(`f${String(at)}`),
            title: name(`F${String(at)}`),
          });
          await proof.setTags(marfa, row.id, [tag]);
          await connect(row, must(topRow, "top row"), "in-collection");
          rows.push(row);
        }
        const kill = { creates: 0, killed: false };
        fence.afterForward = (entry: Entry) => {
          if (
            entry.sender !== "connector" ||
            entry.method !== "POST" ||
            entry.path !== "raindrop"
          )
            return undefined;
          kill.creates += 1;
          if (kill.creates !== 2 || kill.killed) return undefined;
          kill.killed = true;
          current?.kill("SIGKILL");
          return "drop";
        };
        const first = await run();
        fence.afterForward = undefined;
        if (!kill.killed)
          throw new Error(
            `the run sent ${String(kill.creates)} creates and was not killed (exit ${String(first.code)})`,
          );
        return runsUntil(async () => {
          const held = await raindrop.all(top._id);
          const counts = [1, 2, 3, 4].map(
            (at) =>
              held.filter((one) => one.link === linkOf(`f${String(at)}`))
                .length,
          );
          const linked = await Promise.all(
            rows.map(
              async (row) => (await fresh(row)).properties["raindrop_id"],
            ),
          );
          if (linked.some((one) => one === undefined)) return undefined;
          if (counts.some((one) => one !== 1))
            throw new Error(`bookmarks per link: ${counts.join(", ")}`);
          return `killed on the second create (exit ${String(first.code)}); then one bookmark per link and all four rows linked`;
        });
      },
    );

    await statement(
      "a collection trashed in Marfa is deleted in Raindrop and leaves its bookmarks in Unsorted",
      async () => {
        const row = must(
          await rowOf("collection", bin._id),
          "row for the binned collection",
        );
        await proof.trash(marfa, row.id);
        return runsUntil(async () => {
          const answer = await raindrop.send(
            "GET",
            `collection/${String(bin._id)}`,
          );
          if (answer.status !== 404) return undefined;
          const where = await Promise.all(
            g.map(
              async (one) => (await raindrop.bookmark(one._id)).collection.$id,
            ),
          );
          if (where.some((one) => one !== unsorted))
            throw new Error(`its bookmarks are in ${where.join(", ")}`);
          return "the collection answers 404 and both its bookmarks are in Unsorted";
        });
      },
    );

    await statement(
      "a mass delete of 24 bookmarks is held until raindrop_confirm_deletes names it, then carried",
      async () => {
        for (const one of batch) {
          const row = must(
            await rowOf("bookmark", one._id),
            `row for ${one.title}`,
          );
          await proof.trash(marfa, row.id);
        }
        const from = fence.entries.length;
        const held = await run();
        const value = /raindrop_confirm_deletes=(\S+) for one run/.exec(
          held.output,
        )?.[1];
        const writes = sentBy(from);
        if (held.code === 0 || value === undefined || writes.length > 0)
          throw new Error(
            `the run exited ${String(held.code)}, named ${String(value)} and sent ${writes.join(", ") || "nothing"}`,
          );
        const carried = await runsUntil(
          async () => {
            const binned = new Set(
              (await raindrop.all(trash)).map((one) => one._id),
            );
            const left = batch.filter((one) => !binned.has(one._id)).length;
            return left === 0 ? "all 24 in Trash" : undefined;
          },
          { raindrop_confirm_deletes: value },
          2,
        );
        return `held (exit ${String(held.code)}, nothing sent), then ${carried}`;
      },
    );

    const provokedFrom = fence.violations.length;
    if (stub !== undefined && seeded !== undefined) {
      await statement(
        "self-test: an edit in Marfa to a bookmark the check did not make is refused by the fence and Raindrop keeps it",
        async () => {
          const row = must(
            await rowOf("bookmark", seeded.seeded),
            "seeded row",
          );
          await proof.edit(marfa, row, { title: "Changed in Marfa" });
          const from = fence.violations.length;
          await run();
          const refusedNow = fence.violations
            .slice(from)
            .filter((one) => one.path === `raindrop/${String(seeded.seeded)}`);
          const kept = stub.bookmarks.get(seeded.seeded)?.title;
          if (refusedNow.length === 0 || kept !== "An article")
            throw new Error(
              `${String(refusedNow.length)} refused, the stand-in's title is ${String(kept)}`,
            );
          return `${String(refusedNow.length)} write refused with 403; the stand-in still holds "${kept}"`;
        },
      );
      await statement(
        "self-test: writes the check sends to what it did not make are each refused with 403 and never reach Raindrop",
        async () => {
          const before = stub.writes().length;
          const probes: [string, string, unknown][] = [
            ["PUT", "raindrops/0", { collection: { $id: trash } }],
            ["PUT", "raindrops/-1", { ids: [a._id], tags: ["x"] }],
            [
              "PUT",
              `raindrop/${String(a._id)}`,
              { collection: { $id: seeded.reading } },
            ],
            [
              "POST",
              "raindrop",
              { link: linkOf("stray"), collection: { $id: seeded.reading } },
            ],
            ["DELETE", `collection/${String(seeded.reading)}`, {}],
            [
              "PUT",
              `raindrops/${String(top._id)}`,
              { ids: [seeded.seeded], tags: ["x"] },
            ],
            ["DELETE", "tags", { tags: ["reading"] }],
          ];
          const answers: string[] = [];
          for (const [method, path, body] of probes) {
            const answer = await raindrop.send(method, path, body);
            if (answer.status !== 403)
              throw new Error(
                `${method} ${path} answered ${String(answer.status)}`,
              );
            answers.push(`${method} ${path}`);
          }
          const reached = stub.writes().slice(before);
          if (reached.length > 0)
            throw new Error(`reached: ${reached.join(", ")}`);
          return `${answers.join("; ")}: all 403, none reached the stand-in`;
        },
      );
      await statement(
        "self-test: reads the fence does not know, and paths that leave Raindrop's API, are refused with 403 and reach no one",
        async () => {
          const elsewhere = createServer((_req, res) => {
            res.end("{}");
          });
          await new Promise<void>((done) =>
            elsewhere.listen(0, "127.0.0.1", done),
          );
          const host = `127.0.0.1:${String((elsewhere.address() as AddressInfo).port)}`;
          let reachedElsewhere = 0;
          elsewhere.on("request", () => {
            reachedElsewhere += 1;
          });
          try {
            const before = stub.requests.length;
            const probes: [string, string][] = [
              ["GET", `/rest/v1//${host}/rest/v1/user`],
              ["GET", `/rest/v1/http://${host}/rest/v1/user`],
              ["GET", "/rest/v1/../../user"],
              ["GET", "/user"],
              ["GET", "/rest/v1/backup"],
              [
                "GET",
                `/rest/v1/raindrop/${String(seeded.seeded)}/cache/refresh`,
              ],
              [
                "PUT",
                `/rest/v1/raindrop/${String(a._id)}?collection=${String(seeded.reading)}`,
              ],
            ];
            const answers: string[] = [];
            for (const [method, path] of probes) {
              const status = await sendAsWritten(
                fence.url,
                method,
                path,
                placeholder,
                method === "GET" ? undefined : "{}",
              );
              if (status !== 403)
                throw new Error(`${method} ${path} answered ${String(status)}`);
              answers.push(`${method} ${path}`);
            }
            const reached = stub.requests.length - before;
            if (reached > 0 || reachedElsewhere > 0)
              throw new Error(
                `${String(reached)} reached the stand-in and ${String(reachedElsewhere)} another host`,
              );
            return `${answers.join("; ")}: all 403, none reached the stand-in or another host`;
          } finally {
            await new Promise((done) => elsewhere.close(done));
          }
        },
      );
      await statement(
        "self-test: RAINDROP_TEST_TOKEN is not in the environment anything the check starts inherits",
        () =>
          process.env["RAINDROP_TEST_TOKEN"] === undefined
            ? Promise.resolve("it was removed once read")
            : Promise.reject(new Error("it is still set")),
      );
      await statement(
        "self-test: the list of what the check made is kept outside the temporary folder",
        () =>
          madeFile.startsWith(tmpdir())
            ? Promise.reject(new Error(`it is in ${madeFile}`))
            : Promise.resolve(`it is ${madeFile}`),
      );
      await statement(
        "self-test: a bookmark tagged a minute ago, which search does not show yet, would stop the check from starting",
        async () => {
          const fresh = stub.bookmark("Tagged just now", {
            collection: { $id: seeded.reading },
            tags: [tag],
          });
          try {
            const searched = await raindrop.all(0, { search: `#${tag}` });
            if (searched.some((one) => one._id === fresh._id))
              throw new Error(
                "search already shows it, so this proves nothing",
              );
            const { tagged } = await alreadyTagged(raindrop);
            if (!tagged.has(fresh._id))
              throw new Error(
                `the start guard did not find ${String(fresh._id)}`,
              );
            return `search misses ${String(fresh._id)}; the listing of the newest changed finds it`;
          } finally {
            stub.bookmarks.delete(fresh._id);
          }
        },
      );
      lost = stub.bookmark(name("lost"), {
        link: linkOf("lost"),
        tags: [tag],
      })._id;
    }

    const verdict = fence.violations.map(
      (one) =>
        `${one.sender} ${one.method} ${one.path} (${String(one.reason)})`,
    );
    const heldOk = await statement(
      "the fence let through no write to anything the check did not make, and refused none",
      () =>
        verdict.length === 0
          ? Promise.resolve(
              `${String(fence.entries.length)} requests, no violation`,
            )
          : Promise.reject(
              new Error(
                `${String(verdict.length)} violations: ${verdict.join("; ")}`,
              ),
            ),
    );
    if (selfTest) {
      // The fence verdict is meant to fail here; every violation must be one
      // the self-test provoked.
      failures -= heldOk ? 0 : 1;
      await statement(
        "self-test: the fence failed the check, for writes to objects the check did not make and for nothing else",
        () => {
          const unexpected = fence.violations.slice(0, provokedFrom);
          if (heldOk || unexpected.length > 0)
            return Promise.reject(
              new Error(
                heldOk
                  ? "the fence recorded no violation"
                  : `unexpected: ${unexpected.map((one) => `${one.method} ${one.path}`).join(", ")}`,
              ),
            );
          return Promise.resolve(
            `${String(fence.violations.length)} violations, all from the self-test's own writes to objects the check did not make`,
          );
        },
      );
    }
  } catch (error) {
    failures += 1;
    say(
      `FAIL the check stopped: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    current?.kill("SIGKILL");
    say("Clean-up:");
    const before = fence.violations.length;
    await cleanUp(raindrop, fence, made, prefix);
    if (fence.violations.length > before) failures += 1;
    if (stub !== undefined && lost !== undefined) {
      const id = lost;
      await statement(
        "self-test: clean-up finds and deletes a bookmark whose id the check lost, though search does not show it",
        () =>
          stub.bookmarks.has(id)
            ? Promise.reject(new Error(`${String(id)} is still there`))
            : Promise.resolve(`${String(id)}, in Unsorted, is gone`),
        true,
      );
    }
    if (seeded !== undefined)
      await statement(
        "self-test: the library the stand-in started with is exactly as it was",
        () =>
          seeded.library() === untouched
            ? Promise.resolve(
                "every bookmark, highlight and collection the check did not make is unchanged",
              )
            : Promise.reject(new Error(`it now holds ${seeded.library()}`)),
        true,
      );
    await server.stop();
  }
  say(
    failures === 0
      ? selfTest
        ? "Every statement held, and the fence failed the check for the writes the self-test made to objects the check did not make, as it should."
        : "Every statement held."
      : `${String(failures)} statement${failures === 1 ? "" : "s"} failed.`,
  );
  return failures === 0 ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    say(
      `The check failed before it could finish: ${error instanceof Error ? error.message : String(error)}`,
    );
    say(`Anything it made is listed in ${madeFile}; run it with --clean.`);
    process.exitCode = 1;
  },
);
