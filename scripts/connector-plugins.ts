// Writes `connectors/<name>/plugin/` from each connector's own definition (the `connector()` its `src/definition.ts` exports, built to `dist/definition.js`), in the shape `marfa plugins check` reads. The guidance in `types/<id>.md` is the one hand-written part: a type with none, or guidance with no type, fails and leaves the files as they are.
// The output must not depend on who runs it: a definition is built with only the settings it names as `widest`, so no caller's environment reaches it and a type a setting changes is written in its widest shape.
//   node --experimental-strip-types scripts/connector-plugins.ts          writes the folders
//   node --experimental-strip-types scripts/connector-plugins.ts --check  fails when one is out of date
// Run `pnpm build` first: the folders are read from what the build made.
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { format, resolveConfig } from "prettier";
import {
  edgeTypesOf,
  shippedConnection,
  type Connector,
  type InboundDeclaration,
  type SettingsDeclaration,
} from "@withmarfa/connector";

// The first Marfa release that takes `tags` and `favorite` on a kind, `enabled` in a kind's default mapping, and a thumbnail on `core.bookmark`.
export const marfaRelease = "0.0.123";

// The first Marfa release that takes `connector.runs.every_minutes`; an older one refuses the key.
export const runIntervalRelease = "0.0.129";

// The first Marfa release that takes `multiline` on a setting; an older one refuses the key.
export const multilineRelease = "0.0.133";

// The first Marfa release that takes `connector.inbound`; an older one refuses the key.
export const inboundRelease = "0.0.142";

// The first Marfa release that takes `connector.inbound.unread`; an older one refuses the key.
export const unreadRelease = "0.0.147";

export const pluginFolder = "plugin";

// The limits `marfa plugins check` holds a plugin's description, a type's or an edge type's description, and a type's guidance to.
const longest = { description: 300, typeDescription: 200, guidance: 1000 };

function tooLong(text: unknown, limit: number): boolean {
  return typeof text === "string" && Array.from(text).length > limit;
}

type Settings = Readonly<Record<string, string | number | boolean | undefined>>;

interface Definition {
  build: (settings: Settings) => Connector;
  widest: Settings;
}

async function definitionOf(
  root: string,
  directory: string,
): Promise<Definition> {
  const built = join(root, directory, "dist", "definition.js");
  let module: { connector?: unknown; widest?: unknown };
  try {
    module = (await import(pathToFileURL(built).href)) as typeof module;
  } catch (error) {
    throw new Error(
      `${directory} has no built definition at ${directory}/dist/definition.js: run pnpm build, and keep its definition in src/definition.ts`,
      { cause: error },
    );
  }
  if (typeof module.connector !== "function") {
    throw new Error(
      `${directory}/src/definition.ts must export a function \`connector\` that returns the connector`,
    );
  }
  const widest: unknown = module.widest ?? {};
  if (
    typeof widest !== "object" ||
    widest === null ||
    !Object.values(widest).every((value) =>
      ["string", "number", "boolean"].includes(typeof value),
    )
  ) {
    throw new Error(
      `${directory}/src/definition.ts must export \`widest\` as each setting's name with the value that gives the connector its widest shape`,
    );
  }
  return {
    build: module.connector as Definition["build"],
    widest: widest as Settings,
  };
}

// The limits the server holds a declaration to (`plugins/inbound-names` and the install check).
const inboundLimits = { header: 100, event: 200, prefix: 100 };
const headerName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function inboundProblems(connector: Connector): string[] {
  const declared = connector.inbound?.declaration;
  if (declared === undefined) return [];
  const problems: string[] = [];
  const header = (name: string, what: string): void => {
    if (!headerName.test(name) || name.length > inboundLimits.header) {
      problems.push(`${what} as an HTTP header name`);
    }
  };
  const list = (events: readonly string[], what: string, empty: boolean) => {
    if (events.length === 0 && !empty) problems.push(`${what} naming an event`);
    if (new Set(events).size !== events.length) {
      problems.push(`${what} naming no event twice`);
    }
    if (
      events.some((event) => event === "" || event.length > inboundLimits.event)
    ) {
      problems.push(
        `${what} of events of 1 to ${String(inboundLimits.event)} characters`,
      );
    }
  };
  header(declared.eventHeader, "an inbound eventHeader");
  header(declared.signature.header, "an inbound signature header");
  if (declared.signature.prefix.length > inboundLimits.prefix) {
    problems.push(
      `an inbound signature prefix of at most ${String(inboundLimits.prefix)} characters`,
    );
  }
  const names = new Set(connector.types.map((kind) => kind.name));
  for (const [kind, events] of Object.entries(declared.events)) {
    if (!names.has(kind)) {
      problems.push(`inbound events only for a kind it declares, not ${kind}`);
    }
    list(events ?? [], `an inbound events list for ${kind}`, false);
  }
  list(declared.whenAnyKind, "an inbound whenAnyKind list", true);
  const unread = declared.unread ?? [];
  list(unread, "an inbound unread list", true);
  const read = new Set([
    ...Object.values(declared.events).flatMap((events) => events ?? []),
    ...declared.whenAnyKind,
  ]);
  for (const event of unread.filter((event) => read.has(event))) {
    problems.push(
      `an inbound unread list naming no event a kind reads or whenAnyKind names, not ${event}`,
    );
  }
  const secret = (connector.settings ?? []).find(
    (setting) => setting.name === declared.signature.secretSetting,
  );
  if (secret?.secret !== true) {
    problems.push(
      `an inbound signature secretSetting that names one of its secret settings, not ${declared.signature.secretSetting}`,
    );
  }
  return problems;
}

const shortestRunEvery = 5;
const longestRunEvery = 1440;

function problemsOf(connector: Connector): string[] {
  const problems: string[] = [];
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(connector.name)) {
    problems.push(
      "a name of lowercase words and numbers joined by hyphens, which is the plugin's name",
    );
  }
  for (const field of ["title", "mark", "maker", "sourceName"] as const) {
    if (connector[field] === undefined) problems.push(`a ${field}`);
  }
  const description = connector.description ?? "";
  if (description === "" || description.length > longest.description) {
    problems.push(
      `a description of 1 to ${String(longest.description)} characters`,
    );
  }
  if (
    connector.runEvery !== undefined &&
    !(
      Number.isInteger(connector.runEvery) &&
      connector.runEvery >= shortestRunEvery &&
      connector.runEvery <= longestRunEvery
    )
  ) {
    problems.push(
      `a runEvery of a whole number of minutes from ${String(shortestRunEvery)} to ${String(longestRunEvery)}`,
    );
  }
  for (const kind of connector.types) {
    if (kind.name === undefined || kind.direction === undefined) {
      problems.push(`a name and a direction for the kind of ${kind.type.id}`);
    }
  }
  const described = [
    ...connector.types.map((kind) => kind.type),
    ...(connector.connections ?? []).filter(
      (connection) => shippedConnection(connection.id) === undefined,
    ),
  ];
  for (const { id, description } of described) {
    if (tooLong(description, longest.typeDescription)) {
      problems.push(
        `a description of at most ${String(longest.typeDescription)} characters on ${id}`,
      );
    }
  }
  return [...problems, ...inboundProblems(connector)];
}

function inboundOf(
  declared: InboundDeclaration<SettingsDeclaration>,
): Record<string, unknown> {
  return {
    event_header: declared.eventHeader,
    events: Object.fromEntries(
      Object.entries(declared.events).map(([kind, events]) => [
        kind,
        [...(events ?? [])],
      ]),
    ),
    when_any_kind: [...declared.whenAnyKind],
    ...(declared.unread === undefined ? {} : { unread: [...declared.unread] }),
    signature: {
      header: declared.signature.header,
      algorithm: declared.signature.algorithm,
      encoding: declared.signature.encoding,
      prefix: declared.signature.prefix,
      secret: declared.signature.secretSetting,
    },
  };
}

function releaseParts(release: string): number[] {
  if (!/^\d+\.\d+\.\d+$/.test(release)) {
    throw new Error(`${release} is not a Marfa release such as 0.0.145`);
  }
  return release.split(".").map(Number);
}

function laterRelease(needed: string, asked: string | undefined): string {
  if (asked === undefined) return needed;
  const [a, b] = [releaseParts(needed), releaseParts(asked)];
  const first = a.findIndex((part, at) => part !== b[at]);
  return first !== -1 && (b[first] ?? 0) > (a[first] ?? 0) ? asked : needed;
}

function manifestOf(connector: Connector): Record<string, unknown> {
  const inbound = connector.inbound?.declaration;
  const edgeTypes = [...edgeTypesOf(connector.connections ?? [])];
  return {
    name: connector.name,
    title: connector.title,
    description: connector.description,
    mark: connector.mark,
    maker: connector.maker,
    marfa: laterRelease(
      inbound?.unread !== undefined
        ? unreadRelease
        : inbound !== undefined
          ? inboundRelease
          : (connector.settings ?? []).some(
                (setting) => setting.multiline === true,
              )
            ? multilineRelease
            : connector.runEvery !== undefined
              ? runIntervalRelease
              : marfaRelease,
      connector.marfa,
    ),
    connector: {
      source: connector.source,
      source_name: connector.sourceName,
      ...(connector.sourceMark === undefined
        ? {}
        : { source_mark: connector.sourceMark }),
      kinds: connector.types.map((kind) => ({
        name: kind.name,
        type: kind.type.id,
        direction: kind.direction,
        ...(kind.enabled === false
          ? { default_mapping: { enabled: false } }
          : {}),
        ...(kind.tags === true ? { tags: true } : {}),
        ...(kind.favorite === true ? { favorite: true } : {}),
      })),
      ...(edgeTypes.length === 0 ? {} : { edge_types: edgeTypes }),
      settings: (connector.settings ?? []).map((setting) => ({
        name: setting.name,
        label: setting.label,
        kind: setting.kind,
        ...(setting.secret === true ? { secret: true } : {}),
        ...(setting.multiline === true ? { multiline: true } : {}),
        ...(setting.default === undefined ? {} : { default: setting.default }),
        required: setting.required === true,
        ...(setting.choices === undefined
          ? {}
          : { choices: [...setting.choices] }),
      })),
      ...(connector.signIn === undefined
        ? {}
        : {
            sign_in: {
              kind: connector.signIn.kind,
              provider: connector.signIn.provider,
              scopes: [...connector.signIn.scopes],
              client_id_setting: connector.signIn.clientIdSetting,
              client_secret_setting: connector.signIn.clientSecretSetting,
              token_setting: connector.signIn.tokenSetting,
            },
          }),
      ...(inbound === undefined ? {} : { inbound: inboundOf(inbound) }),
      runs: {
        on: "host",
        ...(connector.runEvery === undefined
          ? {}
          : { every_minutes: connector.runEvery }),
      },
    },
  };
}

export interface Folder {
  directory: string;
  json: Map<string, unknown>;
  guidance: string[];
}

export function folderOf(directory: string, connector: Connector): Folder {
  const problems = problemsOf(connector);
  if (problems.length > 0) {
    throw new Error(
      `${directory}/src/definition.ts needs ${problems.join("; ")}`,
    );
  }
  const json = new Map<string, unknown>([
    ["plugin.json", manifestOf(connector)],
  ]);
  for (const kind of connector.types) {
    json.set(`types/${kind.type.id}.json`, kind.type);
  }
  for (const connection of connector.connections ?? []) {
    if (shippedConnection(connection.id) === undefined) {
      json.set(`edge-types/${connection.id}.json`, connection);
    }
  }
  return {
    directory,
    json,
    guidance: connector.types.map((kind) => kind.type.id),
  };
}

async function folders(root: string): Promise<Folder[]> {
  const names = (
    await readdir(join(root, "connectors"), { withFileTypes: true })
  )
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const found: Folder[] = [];
  for (const name of names) {
    const directory = `connectors/${name}`;
    const definition = await definitionOf(root, directory);
    found.push(folderOf(directory, definition.build(definition.widest)));
  }
  return found;
}

async function formatted(
  root: string,
  path: string,
  value: unknown,
): Promise<string> {
  const options = (await resolveConfig(join(root, path))) ?? {};
  return format(JSON.stringify(value), {
    ...options,
    filepath: join(root, path),
  });
}

async function filesUnder(folder: string, inside = ""): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(join(folder, inside), { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const path = inside === "" ? entry.name : `${inside}/${entry.name}`;
    if (entry.isDirectory()) files.push(...(await filesUnder(folder, path)));
    else files.push(path);
  }
  return files.sort();
}

export interface Plan {
  write: Map<string, string>;
  extra: string[];
  missing: string[];
}

export async function plan(root: string): Promise<Plan> {
  const write = new Map<string, string>();
  const extra: string[] = [];
  const missing: string[] = [];
  for (const folder of await folders(root)) {
    const base = `${folder.directory}/${pluginFolder}`;
    for (const [inside, value] of folder.json) {
      write.set(
        `${base}/${inside}`,
        await formatted(root, `${base}/${inside}`, value),
      );
    }
    const held = await filesUnder(join(root, base));
    const wanted = new Set(folder.guidance.map((id) => `types/${id}.md`));
    for (const file of held) {
      if (file.endsWith(".json") && !folder.json.has(file)) {
        extra.push(`${base}/${file}`);
      } else if (file.endsWith(".md") && !wanted.has(file)) {
        extra.push(`${base}/${file}`);
      } else if (!file.endsWith(".json") && !file.endsWith(".md")) {
        extra.push(`${base}/${file}`);
      }
    }
    for (const file of wanted) {
      const text = await readFile(join(root, base, file), "utf8").catch(
        () => undefined,
      );
      if (text === undefined || text.trim() === "") {
        missing.push(`${base}/${file} holds no guidance`);
      } else if (Array.from(text).length > longest.guidance) {
        missing.push(
          `${base}/${file} is longer than ${String(longest.guidance)} characters`,
        );
      }
    }
  }
  return { write, extra, missing };
}

export async function stale(root: string, made: Plan): Promise<string[]> {
  const differing: string[] = [];
  for (const [path, text] of made.write) {
    const current = await readFile(join(root, path), "utf8").catch(
      () => undefined,
    );
    if (current !== text) differing.push(path);
  }
  return [...differing, ...made.extra, ...made.missing];
}

async function write(root: string, made: Plan): Promise<void> {
  for (const path of made.extra) {
    await rm(join(root, path), { force: true });
  }
  for (const [path, text] of made.write) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
  }
}

async function main(): Promise<void> {
  const root = resolve(import.meta.dirname, "..");
  const made = await plan(root);
  if (process.argv.includes("--check")) {
    const differing = await stale(root, made);
    if (differing.length > 0) {
      console.error(
        `the plugin folders are out of date with the connectors' definitions: run pnpm build, then pnpm connectors:generate, write any guidance that is missing, and commit the result\n${differing.join("\n")}`,
      );
      process.exitCode = 1;
    }
    return;
  }
  await write(root, made);
  if (made.missing.length > 0) {
    console.error(made.missing.join("\n"));
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
