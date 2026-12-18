import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { plan, stale } from "../connector-plugins.js";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "../..");

const places: string[] = [];
afterEach(async () => {
  for (const place of places.splice(0)) {
    await rm(place, { recursive: true, force: true });
  }
});

interface Fake {
  extra?: string;
  leaving?: string[];
  guidance?: Record<string, string>;
}

function definition(name: string, fake: Fake = {}): string {
  let fields: Record<string, string> = {
    name: `"${name}"`,
    title: `"${name} title"`,
    mark: `"lucide:box"`,
    maker: `"WithMarfa"`,
    description: `"The ${name} connector."`,
    source: `"${name}"`,
    sourceName: `"${name} source"`,
    types: `[{ name: "item", direction: "in", type: { id: "${name}.item", label: "Item" } }]`,
  };
  for (const left of fake.leaving ?? []) {
    fields = Object.fromEntries(
      Object.entries(fields).filter(([key]) => key !== left),
    );
  }
  const body = Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ");
  return `export function connector(settings) { return { ${body}${fake.extra === undefined ? "" : `, ${fake.extra}`} }; }`;
}

async function repository(
  folders: Record<string, [string, Fake?]>,
): Promise<string> {
  const place = await mkdtemp(join(tmpdir(), "connector-plugins-"));
  places.push(place);
  await mkdir(join(place, "connectors"), { recursive: true });
  for (const [folder, [name, fake]] of Object.entries(folders)) {
    const dist = join(place, "connectors", folder, "dist");
    await mkdir(dist, { recursive: true });
    await writeFile(join(dist, "definition.js"), definition(name, fake));
    const guidance = fake?.guidance ?? { [`${name}.item`]: "Use for items.\n" };
    const types = join(place, "connectors", folder, "plugin", "types");
    await mkdir(types, { recursive: true });
    for (const [id, text] of Object.entries(guidance)) {
      await writeFile(join(types, `${id}.md`), text);
    }
  }
  return place;
}

async function written(place: string): Promise<Map<string, string>> {
  const made = await plan(place);
  expect(made.missing).toEqual([]);
  return made.write;
}

async function tree(folder: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const entry of await readdir(folder, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    found.set(path.slice(folder.length + 1), await readFile(path, "utf8"));
  }
  return found;
}

function manifest(text: string | undefined): {
  connector: {
    source: string;
    kinds: { name: string; type: string; direction: string }[];
    edge_types?: string[];
    settings: Record<string, unknown>[];
    sign_in?: Record<string, unknown>;
    runs?: Record<string, unknown>;
  };
  [key: string]: unknown;
} {
  return JSON.parse(text ?? "null") as ReturnType<typeof manifest>;
}

describe("the generated plugin folder of each connector", () => {
  it("has one folder for each folder of connectors/, and no other", async () => {
    const folders = (
      await readdir(join(root, "connectors"), { withFileTypes: true })
    )
      .filter((entry) => entry.isDirectory())
      .map((entry) => `connectors/${entry.name}/plugin/plugin.json`)
      .sort();
    expect(folders.length).toBeGreaterThan(0);
    const made = await written(root);
    expect(
      [...made.keys()].filter((path) => path.endsWith("/plugin.json")).sort(),
    ).toEqual(folders);
  });

  it("is what is committed, so a definition changed without regenerating it fails here", async () => {
    const made = await plan(root);
    expect(await stale(root, made)).toEqual([]);
  });

  it("fails the check for a folder that is out of date, which the same folder in order does not", async () => {
    const place = await repository({ alpha: ["alpha"] });
    const made = await plan(place);
    expect(await stale(place, made)).toEqual([...made.write.keys()].sort());
    for (const [path, text] of made.write) {
      await mkdir(join(place, path, ".."), { recursive: true });
      await writeFile(join(place, path), text);
    }
    expect(await stale(place, await plan(place))).toEqual([]);

    const changed = "connectors/alpha/plugin/plugin.json";
    await writeFile(join(place, changed), "{}\n");
    expect(await stale(place, await plan(place))).toEqual([changed]);
  });

  it("gains a folder when a connector is added and loses it when removed, with no other edit", async () => {
    const place = await repository({
      alpha: ["alpha"],
      beta: ["beta"],
    });
    const folders = async () =>
      [...(await written(place)).keys()]
        .filter((path) => path.endsWith("/plugin.json"))
        .sort();
    expect(await folders()).toEqual([
      "connectors/alpha/plugin/plugin.json",
      "connectors/beta/plugin/plugin.json",
    ]);
    await rm(join(place, "connectors", "alpha"), { recursive: true });
    expect(await folders()).toEqual(["connectors/beta/plugin/plugin.json"]);
  });

  it("names what a connector sets in the manifest, its kinds and its settings, and leaves out what it does not set", async () => {
    const place = await repository({
      full: [
        "full",
        {
          extra: `sourceMark: "lucide:box", settings: [
            { name: "full_token", label: "Token", kind: "text", secret: true, required: true },
            { name: "full_mode", label: "Mode", kind: "choice", choices: ["a", "b"], default: "a" },
            { name: "full_limit", label: "Limit", kind: "number" },
          ]`,
        },
      ],
      bare: ["bare"],
    });
    const made = await written(place);
    expect(
      JSON.parse(made.get("connectors/full/plugin/plugin.json") ?? ""),
    ).toEqual({
      name: "full",
      title: "full title",
      description: "The full connector.",
      mark: "lucide:box",
      maker: "WithMarfa",
      marfa: "0.0.123",
      connector: {
        source: "full",
        source_name: "full source",
        source_mark: "lucide:box",
        kinds: [{ name: "item", type: "full.item", direction: "in" }],
        settings: [
          {
            name: "full_token",
            label: "Token",
            kind: "text",
            secret: true,
            required: true,
          },
          {
            name: "full_mode",
            label: "Mode",
            kind: "choice",
            default: "a",
            required: false,
            choices: ["a", "b"],
          },
          {
            name: "full_limit",
            label: "Limit",
            kind: "number",
            required: false,
          },
        ],
        runs: { on: "host" },
      },
    });
    const bare = manifest(made.get("connectors/bare/plugin/plugin.json"));
    expect(bare.connector).not.toHaveProperty("source_mark");
    expect(bare.connector).not.toHaveProperty("edge_types");
    expect(bare.connector.settings).toEqual([]);
  });

  it("writes multiline for a setting that declares it true, and nothing for one that does not", async () => {
    const place = await repository({
      lines: [
        "lines",
        {
          extra: `settings: [
            { name: "lines_key", label: "Key", kind: "text", secret: true, multiline: true },
            { name: "lines_list", label: "List", kind: "text", multiline: false },
            { name: "lines_name", label: "Name", kind: "text" },
          ]`,
        },
      ],
    });
    const made = await written(place);
    const { settings } = manifest(
      made.get("connectors/lines/plugin/plugin.json"),
    ).connector;
    expect(
      manifest(made.get("connectors/lines/plugin/plugin.json"))["marfa"],
    ).toBe("0.0.133");
    expect(settings[0]).toMatchObject({ name: "lines_key", multiline: true });
    expect(settings[1]).not.toHaveProperty("multiline");
    expect(settings[2]).not.toHaveProperty("multiline");
  });

  it("writes default_mapping.enabled false for a kind that ships off, and nothing for one that ships on", async () => {
    const place = await repository({
      quiet: [
        "quiet",
        {
          extra: `types: [
            { name: "item", direction: "in", type: { id: "quiet.item", label: "Item" } },
            { name: "picture", direction: "in", enabled: false, type: { id: "quiet.picture", label: "Picture" } },
            { name: "note", direction: "in", enabled: true, type: { id: "quiet.note", label: "Note" } },
          ]`,
          guidance: {
            "quiet.item": "Use for items.\n",
            "quiet.picture": "Use for pictures.\n",
            "quiet.note": "Use for notes.\n",
          },
        },
      ],
    });
    const made = await written(place);
    const kinds = manifest(made.get("connectors/quiet/plugin/plugin.json"))
      .connector.kinds as unknown[];
    expect(kinds).toEqual([
      { name: "item", type: "quiet.item", direction: "in" },
      {
        name: "picture",
        type: "quiet.picture",
        direction: "in",
        default_mapping: { enabled: false },
      },
      { name: "note", type: "quiet.note", direction: "in" },
    ]);
  });

  it("writes a connector's sign-in as the manifest's sign_in, and none for a connector without one", async () => {
    const place = await repository({
      signing: [
        "signing",
        {
          extra: `settings: [
            { name: "g_client", label: "Client ID", kind: "text", required: true },
            { name: "g_secret", label: "Client secret", kind: "text", secret: true, required: true },
            { name: "g_token", label: "Token", kind: "text", secret: true },
          ], signIn: {
            kind: "oauth2", provider: "google", scopes: ["openid", "https://example.test/scope"],
            clientIdSetting: "g_client", clientSecretSetting: "g_secret", tokenSetting: "g_token",
          }`,
        },
      ],
      plain: ["plain"],
    });
    const made = await written(place);
    expect(
      manifest(made.get("connectors/signing/plugin/plugin.json")).connector,
    ).toHaveProperty("sign_in", {
      kind: "oauth2",
      provider: "google",
      scopes: ["openid", "https://example.test/scope"],
      client_id_setting: "g_client",
      client_secret_setting: "g_secret",
      token_setting: "g_token",
    });
    expect(
      manifest(made.get("connectors/plain/plugin/plugin.json")).connector,
    ).not.toHaveProperty("sign_in");
  });

  it("writes a connector's inbound declaration as the manifest's inbound, and none for a connector without one", async () => {
    const settings = `settings: [{ name: "hook_secret", label: "Secret", kind: "text", secret: true }]`;
    const inbound = (change: string) =>
      `${settings}, inbound: { declaration: { eventHeader: "X-Event", events: { item: ["created", "edited"] }, whenAnyKind: ["ping"], signature: { header: "X-Signature", prefix: "sha256=", algorithm: "sha256", encoding: "hex", secretSetting: "hook_secret"${change} } }, verify: () => true, hints: () => "everything" }`;
    const place = await repository({
      hooked: ["hooked", { extra: inbound("") }],
      unread: [
        "unread",
        {
          extra: inbound("").replace(
            `whenAnyKind: ["ping"],`,
            `whenAnyKind: ["ping"], unread: ["push"],`,
          ),
        },
      ],
      plain: ["plain"],
    });
    const made = await written(place);
    expect(
      manifest(made.get("connectors/hooked/plugin/plugin.json")).connector,
    ).toHaveProperty("inbound", {
      event_header: "X-Event",
      events: { item: ["created", "edited"] },
      when_any_kind: ["ping"],
      signature: {
        header: "X-Signature",
        algorithm: "sha256",
        encoding: "hex",
        prefix: "sha256=",
        secret: "hook_secret",
      },
    });
    expect(
      manifest(made.get("connectors/plain/plugin/plugin.json")).connector,
    ).not.toHaveProperty("inbound");
    expect(
      manifest(made.get("connectors/hooked/plugin/plugin.json"))["marfa"],
    ).toBe("0.0.142");
    const unread = manifest(made.get("connectors/unread/plugin/plugin.json"));
    expect(unread.connector).toHaveProperty("inbound.unread", ["push"]);
    expect(unread["marfa"]).toBe("0.0.147");
    expect(
      manifest(made.get("connectors/plain/plugin/plugin.json"))["marfa"],
    ).toBe("0.0.123");
  });

  it("writes the release a connector's runs need where its definition alone needs an older one", async () => {
    const place = await repository({
      newer: ["newer", { extra: `marfa: "0.0.145"` }],
      older: ["older", { extra: `marfa: "0.0.99"` }],
      ten: ["ten", { extra: `marfa: "0.1.0"` }],
    });
    const made = await written(place);
    const release = (folder: string): unknown =>
      manifest(made.get(`connectors/${folder}/plugin/plugin.json`))["marfa"];
    expect(release("newer")).toBe("0.0.145");
    expect(release("older")).toBe("0.0.123");
    expect(release("ten")).toBe("0.1.0");
  });

  it("writes runs.every_minutes for a definition that declares runEvery, and only runs.on without one", async () => {
    const place = await repository({
      daily: ["daily", { extra: `runEvery: 1440` }],
      quick: ["quick", { extra: `runEvery: 5, marfa: "0.0.99"` }],
      plain: ["plain"],
    });
    const made = await written(place);
    const read = (folder: string) =>
      manifest(made.get(`connectors/${folder}/plugin/plugin.json`));
    expect(read("daily").connector.runs).toEqual({
      on: "host",
      every_minutes: 1440,
    });
    expect(read("quick").connector.runs).toEqual({
      on: "host",
      every_minutes: 5,
    });
    expect(read("plain").connector.runs).toEqual({ on: "host" });
    expect(read("daily")["marfa"]).toBe("0.0.129");
    expect(read("plain")["marfa"]).toBe("0.0.123");
  });

  it("keeps the later release where a runEvery connector's other features need one", async () => {
    const place = await repository({
      multi: [
        "multi",
        {
          extra: `runEvery: 60, settings: [{ name: "key", label: "Key", kind: "text", multiline: true }]`,
        },
      ],
      later: ["later", { extra: `runEvery: 60, marfa: "0.0.145"` }],
    });
    const made = await written(place);
    const release = (folder: string): unknown =>
      manifest(made.get(`connectors/${folder}/plugin/plugin.json`))["marfa"];
    expect(release("multi")).toBe("0.0.133");
    expect(release("later")).toBe("0.0.145");
  });

  it("refuses a runEvery the server would refuse", async () => {
    for (const held of ["4", "1441", "7.5", "0", "-5", "NaN", `"60"`]) {
      const place = await repository({
        odd: ["odd", { extra: `runEvery: ${held}` }],
      });
      await expect(plan(place), held).rejects.toThrow(
        /connectors\/odd\/src\/definition\.ts needs .*runEvery of a whole number of minutes from 5 to 1440/,
      );
    }
  });

  it("refuses an inbound declaration the server would refuse, naming each problem", async () => {
    const declaration = (events: string, signature: string, any = "[]") =>
      `settings: [{ name: "hook_secret", label: "Secret", kind: "text", secret: true }, { name: "plain_value", label: "Value", kind: "text" }],
       inbound: { declaration: { eventHeader: "X-Event", events: ${events}, whenAnyKind: ${any}, signature: { header: "X-Signature", prefix: "", algorithm: "sha256", encoding: "hex", ${signature} } } }`;
    const refused = async (extra: string): Promise<string> => {
      const place = await repository({ bad: ["bad", { extra }] });
      return plan(place).then(
        () => "",
        (error: unknown) => (error as Error).message,
      );
    };
    expect(
      await refused(
        declaration(`{ item: ["a"] }`, `secretSetting: "hook_secret"`),
      ),
    ).toBe("");
    expect(
      await refused(
        declaration(`{ other: ["a"] }`, `secretSetting: "hook_secret"`),
      ),
    ).toContain("inbound events only for a kind it declares, not other");
    expect(
      await refused(
        declaration(`{ item: ["a"] }`, `secretSetting: "plain_value"`),
      ),
    ).toContain("secret settings, not plain_value");
    expect(
      await refused(declaration(`{ item: ["a"] }`, `secretSetting: "missing"`)),
    ).toContain("secret settings, not missing");
    expect(
      await refused(
        declaration(`{ item: [] }`, `secretSetting: "hook_secret"`),
      ),
    ).toContain("an inbound events list for item naming an event");
    expect(
      await refused(
        declaration(`{ item: ["a", "a"] }`, `secretSetting: "hook_secret"`),
      ),
    ).toContain("naming no event twice");
    expect(
      await refused(
        declaration(
          `{ item: ["a"] }`,
          `secretSetting: "hook_secret"`,
          `["a", ""]`,
        ),
      ),
    ).toContain("an inbound whenAnyKind list of events of 1 to 200 characters");
    const overlap = await refused(
      declaration(
        `{ item: ["a"] }`,
        `secretSetting: "hook_secret"`,
        `["b"], unread: ["a", "b", "c"]`,
      ),
    );
    const read =
      "an inbound unread list naming no event a kind reads or whenAnyKind names, not";
    expect(overlap).toContain(`${read} a`);
    expect(overlap).toContain(`${read} b`);
    expect(overlap).not.toContain(`${read} c`);
    expect(
      await refused(
        declaration(`{ item: ["a"] }`, `secretSetting: "hook_secret"`).replace(
          `"X-Event"`,
          `"X Event"`,
        ),
      ),
    ).toContain("an inbound eventHeader as an HTTP header name");
  });

  it("writes a type for each kind, an edge type for each connection Marfa does not ship, and names every connection in the connector's edge_types", async () => {
    const place = await repository({
      linked: [
        "linked",
        {
          extra: `connections: [
            { id: "linked.in-box", cardinality: "many-to-one", from_type_constraints: ["linked.item"], to_type_constraints: ["linked.item"] },
            { id: "attached-to", cardinality: "many-to-many", from_type_constraints: ["linked.item"], to_type_constraints: ["linked.item"] },
            { id: "child-of", cardinality: "many-to-one", from_type_constraints: ["linked.item"], to_type_constraints: ["linked.item"] },
          ]`,
        },
      ],
    });
    const made = await written(place);
    expect(
      [...made.keys()].filter((path) => !path.endsWith("plugin.json")),
    ).toEqual([
      "connectors/linked/plugin/types/linked.item.json",
      "connectors/linked/plugin/edge-types/linked.in-box.json",
    ]);
    expect(
      manifest(made.get("connectors/linked/plugin/plugin.json")).connector
        .edge_types,
    ).toEqual(["linked.in-box", "attached-to", "parent-of"]);
  });

  it("refuses a connector that cannot be a plugin, naming what it lacks", async () => {
    for (const left of [
      "title",
      "mark",
      "maker",
      "sourceName",
      "description",
    ]) {
      const place = await repository({
        odd: ["odd", { leaving: [left] }],
      });
      await expect(plan(place)).rejects.toThrow(
        new RegExp(
          `connectors/odd/src/definition\\.ts needs .*${left === "description" ? "description" : `a ${left}`}`,
        ),
      );
    }
    const long = await repository({
      long: ["long", { extra: `description: "${"a".repeat(301)}"` }],
    });
    await expect(plan(long)).rejects.toThrow(/a description of 1 to 300/);
    const wordy = (description: string) =>
      `types: [{ name: "item", direction: "in", type: { id: "wordy.item", label: "Item", description: "${description}" } }]`;
    const typed = await repository({
      wordy: ["wordy", { extra: wordy("😀".repeat(201)) }],
    });
    await expect(plan(typed)).rejects.toThrow(
      /a description of at most 200 characters on wordy\.item/,
    );
    const edged = await repository({
      wordy: [
        "wordy",
        {
          extra: `connections: [{ id: "wordy.in-box", cardinality: "many-to-one", from_type_constraints: ["wordy.item"], to_type_constraints: ["wordy.item"], description: "${"a".repeat(201)}" }]`,
        },
      ],
    });
    await expect(plan(edged)).rejects.toThrow(
      /a description of at most 200 characters on wordy\.in-box/,
    );
    const exact = await repository({
      wordy: ["wordy", { extra: wordy("😀".repeat(200)) }],
    });
    await expect(plan(exact)).resolves.toBeDefined();
    const unnamed = await repository({
      unnamed: [
        "unnamed",
        {
          extra: `types: [{ type: { id: "unnamed.item" } }]`,
        },
      ],
    });
    await expect(plan(unnamed)).rejects.toThrow(
      /a name and a direction for the kind of unnamed\.item/,
    );
    const named = await repository({ Odd: ["Not A Plugin Name"] });
    await expect(plan(named)).rejects.toThrow(/a name of lowercase words/);
  });

  it("refuses a folder with no built definition, naming it, and a definition that does not export connector as a function", async () => {
    const place = await repository({ alpha: ["alpha"] });
    await mkdir(join(place, "connectors", "unbuilt"), { recursive: true });
    await expect(plan(place)).rejects.toThrow(/connectors\/unbuilt/);
    const odd = await mkdtemp(join(tmpdir(), "connector-plugins-"));
    places.push(odd);
    await mkdir(join(odd, "connectors", "odd", "dist"), { recursive: true });
    await writeFile(
      join(odd, "connectors", "odd", "dist", "definition.js"),
      "export const connector = 1;",
    );
    await expect(plan(odd)).rejects.toThrow(
      /connectors\/odd\/src\/definition\.ts must export a function/,
    );
  });

  it("builds a definition from the settings it names as its widest, and from none otherwise", async () => {
    const place = await mkdtemp(join(tmpdir(), "connector-plugins-"));
    places.push(place);
    for (const [folder, widest] of [
      ["plain", ""],
      ["wide", `export const widest = { PICTURES: "save" };`],
    ] as const) {
      const dist = join(place, "connectors", folder, "dist");
      await mkdir(dist, { recursive: true });
      await writeFile(
        join(dist, "definition.js"),
        `${widest}
        export function connector(settings) {
          return {
            name: "${folder}", title: "T", mark: "lucide:box", maker: "M", description: "D",
            source: "${folder}", sourceName: "S",
            types: [
              { name: "entry", direction: "in", type: { id: "${folder}.entry" } },
              ...(settings.PICTURES === "save"
                ? [{ name: "picture", direction: "in", type: { id: "${folder}.picture" } }]
                : []),
            ],
          };
        }`,
      );
      const types = join(place, "connectors", folder, "plugin", "types");
      await mkdir(types, { recursive: true });
      for (const id of ["entry", "picture"]) {
        if (folder === "plain" && id === "picture") continue;
        await writeFile(join(types, `${folder}.${id}.md`), "Guidance.\n");
      }
    }
    const made = await written(place);
    expect(
      manifest(
        made.get("connectors/plain/plugin/plugin.json"),
      ).connector.kinds.map((kind) => kind.name),
    ).toEqual(["entry"]);
    expect(
      manifest(
        made.get("connectors/wide/plugin/plugin.json"),
      ).connector.kinds.map((kind) => kind.name),
    ).toEqual(["entry", "picture"]);
  });

  it("takes a widest of text, numbers and booleans, and refuses any other value", async () => {
    // Each in a folder of its own, since a module is imported once.
    const placed = async (widest: string): Promise<string> => {
      const place = await mkdtemp(join(tmpdir(), "connector-plugins-"));
      places.push(place);
      const dist = join(place, "connectors", "odd", "dist");
      await mkdir(dist, { recursive: true });
      await writeFile(
        join(dist, "definition.js"),
        `export const widest = ${widest};\n${definition("odd")}`,
      );
      return place;
    };
    await expect(
      plan(await placed(`{ mode: "save", limit: 3, on: true }`)),
    ).resolves.toBeDefined();
    await expect(
      plan(await placed(`{ mode: { save: true } }`)),
    ).rejects.toThrow(
      /connectors\/odd\/src\/definition\.ts must export `widest` as each setting's name with the value/,
    );
  });

  it("finds guidance missing, empty, over 1,000 characters or left with no type, which nothing generates", async () => {
    const place = await repository({
      none: ["none", { guidance: {} }],
      empty: ["empty", { guidance: { "empty.item": "  \n" } }],
      huge: ["huge", { guidance: { "huge.item": "x".repeat(1001) } }],
      orphan: [
        "orphan",
        { guidance: { "orphan.item": "Fine.\n", "orphan.old": "Left.\n" } },
      ],
    });
    const made = await plan(place);
    expect(made.missing).toEqual([
      "connectors/empty/plugin/types/empty.item.md holds no guidance",
      "connectors/huge/plugin/types/huge.item.md is longer than 1000 characters",
      "connectors/none/plugin/types/none.item.md holds no guidance",
    ]);
    expect(made.extra).toEqual([
      "connectors/orphan/plugin/types/orphan.old.md",
    ]);
  });

  it("removes the JSON of a type or connection no definition names any more, and leaves the guidance as written", async () => {
    const place = await repository({ alpha: ["alpha"] });
    for (const [path, text] of await written(place)) {
      await mkdir(join(place, path, ".."), { recursive: true });
      await writeFile(join(place, path), text);
    }
    const stray = join(place, "connectors/alpha/plugin/edge-types/old.json");
    await mkdir(join(stray, ".."), { recursive: true });
    await writeFile(stray, "{}\n");
    const made = await plan(place);
    expect(made.extra).toEqual(["connectors/alpha/plugin/edge-types/old.json"]);
    expect(await stale(place, made)).toEqual([
      "connectors/alpha/plugin/edge-types/old.json",
    ]);
  });

  it("is the same whatever settings the caller's environment holds", async () => {
    const done = await run(
      process.execPath,
      [
        "--experimental-strip-types",
        join(root, "scripts/connector-plugins.ts"),
        "--check",
      ],
      {
        cwd: root,
        env: { ...process.env },
      },
    ).catch((error: unknown) => {
      throw new Error("the generator refused the folders", { cause: error });
    });
    expect(done.stderr).not.toMatch(/out of date/);
  });
});

describe("the plugins the real connectors are published as", () => {
  const folderOf = async (name: string) => {
    const base = `connectors/${name}/plugin/`;
    const found = new Map<string, string>();
    for (const [path, text] of (await plan(root)).write) {
      if (path.startsWith(base)) found.set(path.slice(base.length), text);
    }
    for (const [path, text] of await tree(
      join(root, "connectors", name, "plugin"),
    )) {
      if (path.endsWith(".md")) found.set(path, text);
    }
    return found;
  };
  const kindsOf = async (name: string) =>
    manifest((await folderOf(name)).get("plugin.json")).connector.kinds;

  it("holds the picture type and the entry type in the widest shape, for RSS, whatever its settings", async () => {
    const folder = await folderOf("rss");
    expect((await kindsOf("rss")).map((kind) => kind.type)).toEqual([
      "rss.entry",
      "rss.picture",
    ]);
    const entry = JSON.parse(folder.get("types/rss.entry.json") ?? "") as {
      fields: Record<string, unknown>;
    };
    expect(Object.keys(entry.fields)).toContain("rss_pictures");
    expect(folder.has("types/rss.picture.json")).toBe(true);
  });

  it("holds the file types GitHub writes for the attachments it retains", async () => {
    expect((await kindsOf("github")).map((kind) => kind.type)).toEqual(
      expect.arrayContaining(["github.file", "github.file.image"]),
    );
  });

  it("holds Readwise's sources, highlights, books and lists in their widest shape, carried back with Reader on, beside its file and picture types", async () => {
    expect(
      (await kindsOf("readwise")).map((kind) => [kind.type, kind.direction]),
    ).toEqual([
      ["readwise.source", "both"],
      ["readwise.highlight", "both"],
      ["readwise.book", "both"],
      ["readwise.list", "both"],
      ["readwise.file", "in"],
      ["readwise.picture", "in"],
    ]);
  });

  // Marfa gives a source and a type to one installed plugin, so two plugins
  // that share either cannot both install.
  it("gives each connector a source and types no other connector names", async () => {
    const sources = new Map<string, string>();
    const types = new Map<string, string>();
    for (const name of await readdir(join(root, "connectors"))) {
      const { connector } = manifest((await folderOf(name)).get("plugin.json"));
      expect(sources.get(connector.source), connector.source).toBeUndefined();
      sources.set(connector.source, name);
      for (const { type } of connector.kinds) {
        expect(types.get(type), type).toBeUndefined();
        types.set(type, name);
      }
    }
  });

  it("holds a type, in each connector, for every type its definition lists, and guidance beside each", async () => {
    for (const name of await readdir(join(root, "connectors"))) {
      const folder = await folderOf(name);
      const types = manifest(folder.get("plugin.json")).connector.kinds.map(
        (kind) => kind.type,
      );
      expect(types.length).toBeGreaterThan(0);
      for (const type of types) {
        expect(folder.has(`types/${type}.json`)).toBe(true);
        expect(folder.get(`types/${type}.md`)?.trim()).not.toBe("");
      }
      expect(
        [...folder.keys()].filter((path) => path.startsWith("types/")),
      ).toHaveLength(types.length * 2);
    }
  });

  // Each connector's edge types are found in its definition's connections and every `connections` an entry of its `run` names: the key a host mints for it writes these and no others.
  it.each([
    [
      "github",
      [
        "attached-to",
        "about",
        "github.in-repository",
        "github.sub-issue-of",
        "github.blocked-by",
        "github.relates-to",
        "github.duplicate-of",
        "references",
        "in-thread",
        "comments-on",
        "parent-of",
        "in-collection",
        "github.closes",
        "github.closed-by",
      ],
    ],
    ["google-calendar", ["google.calendar.in-calendar", "parent-of"]],
    ["google-contacts", ["in-collection"]],
    ["google-tasks", ["in-collection", "parent-of"]],
    ["podcasts", ["in-collection", "derived-from", "attached-to"]],
    [
      "readwise",
      [
        "excerpt-of",
        "references",
        "in-collection",
        "readwise.highlights-in",
        "attached-to",
      ],
    ],
    ["rss", ["attached-to"]],
    ["todoist", undefined],
    ["youtube", ["in-collection"]],
  ])("names the edge types %s writes, and no other", async (name, expected) => {
    const folder = await folderOf(name);
    expect(manifest(folder.get("plugin.json")).connector.edge_types).toEqual(
      expected,
    );
    const own = [...folder.keys()]
      .filter((path) => path.startsWith("edge-types/"))
      .map((path) => path.slice("edge-types/".length, -".json".length))
      .sort();
    expect(own).toEqual(
      (expected ?? []).filter((id) => id.includes(".")).sort(),
    );
  });

  it("signs Google Calendar in through Marfa, naming three settings it declares, two of them secrets, and asks for no scope beyond the calendar and the account", async () => {
    const { connector } = manifest(
      (await folderOf("google-calendar")).get("plugin.json"),
    );
    const signIn = connector.sign_in ?? {};
    expect(signIn).toEqual({
      kind: "oauth2",
      provider: "google",
      scopes: [
        "openid",
        "https://www.googleapis.com/auth/calendar.events",
        "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
      ],
      client_id_setting: "google_client_id",
      client_secret_setting: "google_client_secret",
      token_setting: "google_refresh_token",
    });
    const named = (name: unknown) =>
      connector.settings.find((setting) => setting["name"] === name);
    expect(named(signIn["client_id_setting"])).toMatchObject({
      kind: "text",
      required: true,
    });
    expect(named(signIn["client_id_setting"])).not.toHaveProperty("secret");
    expect(named(signIn["client_secret_setting"])).toMatchObject({
      secret: true,
      required: true,
    });
    expect(named(signIn["token_setting"])).toMatchObject({
      secret: true,
      required: false,
    });
  });

  it("declares each setting as the contract takes it, and names every secret", async () => {
    for (const name of await readdir(join(root, "connectors"))) {
      const settings = manifest((await folderOf(name)).get("plugin.json"))
        .connector.settings;
      expect(settings.length).toBeGreaterThan(0);
      for (const setting of settings) {
        expect(setting["name"]).toMatch(/^[a-z][a-z0-9_]*$/);
        expect(setting["secret"] === true ? setting["kind"] : "text").toBe(
          "text",
        );
        if (setting["secret"] === true) {
          expect(setting).not.toHaveProperty("default");
        }
      }
    }
    const github = manifest((await folderOf("github")).get("plugin.json"))
      .connector.settings;
    expect(
      github
        .filter((setting) => setting["secret"] === true)
        .map((one) => one["name"]),
    ).toEqual([
      "github_private_key",
      "github_webhook_secret",
      "github_personal_token",
      "github_notifications_token",
    ]);
  });
});
