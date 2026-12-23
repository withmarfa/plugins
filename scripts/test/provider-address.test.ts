import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Connector } from "@withmarfa/connector";
import { afterEach, describe, expect, it, vi } from "vitest";

const root = resolve(import.meta.dirname, "../..");

async function foldersIn(name: string): Promise<string[]> {
  return (await readdir(join(root, name))).map((one) => `${name}/${one}`);
}

const connectors = [...(await foldersIn("connectors")), "template/connector"];

const notProviders: Readonly<Record<string, string>> = {
  apple_reminders_new_list: "a list on the owner's Mac",
  github_app_id: "an identifier",
  github_app_name: "a name",
  github_files: "paths in repositories",
  github_organization: "a name",
  github_public_url:
    "GitHub delivers to it, and setup has the owner confirm its origin",
  github_read_only: "a switch",
  github_repositories: "repository names",
  google_calendar_read_only_calendars: "calendars",
  google_client_id: "an identifier",
  podcasts_private_hosts: "allows hosts that the owner's own feeds name",
  readwise_account: "an account",
  rss_private_hosts: "allows hosts that the owner's own feeds name",
};

const confirmation = /_confirm_(accounts|archives|deletes|removals)$/;

const signIns: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "connectors/github": { github_personal_token: "x" },
};

interface Address {
  folder: string;
  setting: string;
  own: string | undefined;
  refusal: (value: string) => Promise<string>;
}

async function addressesIn(folder: string): Promise<Address[]> {
  const built = pathToFileURL(join(root, folder, "dist", "definition.js")).href;
  const { connector } = (await import(built)) as {
    connector: (settings: object) => Connector;
  };
  const { settings = [], checkEnv } = connector({});
  const values = {
    ...Object.fromEntries(
      settings.map((one) => [
        one.name,
        one.default ?? (one.required === true ? "x" : undefined),
      ]),
    ),
    ...signIns[folder],
  };
  return settings
    .filter(
      ({ name, kind, secret }) =>
        kind === "text" &&
        secret !== true &&
        !(name in notProviders) &&
        !confirmation.test(name),
    )
    .map(({ name, default: own }) => ({
      folder,
      setting: name,
      own: typeof own === "string" ? own : undefined,
      refusal: async (value: string) => {
        try {
          await checkEnv?.({ ...values, [name]: value });
          return "";
        } catch (error) {
          return String(error);
        }
      },
    }));
}

const addresses = (await Promise.all(connectors.map(addressesIn))).flat();

afterEach(() => {
  vi.unstubAllEnvs();
});

it("finds each setting that names a vendor's address", () => {
  expect(addresses.map(({ setting }) => setting).sort()).toEqual([
    "example_url",
    "github_api_url",
    "raindrop_api_url",
    "readwise_api_url",
    "readwise_books_api_url",
    "readwise_reader_api_url",
    "todoist_api_url",
  ]);
});

it.each(addresses)(
  "$folder stops at its start on a $setting that is not the vendor's",
  async ({ setting, own, refusal }) => {
    vi.stubEnv("MARFA_CONNECTOR_STAND_INS", undefined);
    const vendor = /must be an address at (https:\/\/[^\s,/]+),/.exec(
      await refusal("https://other.example/"),
    )?.[1];
    if (vendor === undefined)
      throw new Error(
        `${setting} is not read with providerAddress in checkEnv; if it names no vendor's address, add it to notProviders with the reason`,
      );
    const { origin, host, pathname } = new URL(own ?? vendor);
    expect(origin).toBe(vendor);
    const standIn = "http://127.0.0.1:8080/";
    for (const other of [
      `https://other.example${pathname}`,
      `${origin}.other.example${pathname}`,
      `https://${host}@other.example${pathname}`,
      standIn,
    ]) {
      const refused = await refusal(other);
      expect(refused).toContain(`${setting} must be an address at ${origin},`);
      expect(refused).not.toMatch(/other\.example|127\.0\.0\.1/);
    }
    for (const taken of [`${origin}${pathname}`, origin])
      expect(await refusal(taken)).toBe("");
    vi.stubEnv("MARFA_CONNECTOR_STAND_INS", "1");
    expect(await refusal(standIn)).toBe("");
  },
);

describe("the origin a connector passes to providerAddress", async () => {
  const folders = [...connectors, ...(await foldersIn("shared"))];

  it.each(folders)("is a constant in %s", async (folder) => {
    const src = join(root, folder, "src");
    const files = (await readdir(src, { recursive: true })).filter((name) =>
      name.endsWith(".ts"),
    );
    const code = (
      await Promise.all(files.map((name) => readFile(join(src, name), "utf8")))
    ).join("\n");
    const calls = code.match(/\bproviderAddress\(/g) ?? [];
    const read = [
      ...code.matchAll(
        /\bproviderAddress\(\s*[\w.]+,\s*(?:"(\w+)"|\w+),\s*(\w+),?\s*\)/g,
      ),
    ];
    expect(read, "each call names its origin").toHaveLength(calls.length);
    for (const [, setting, origin = ""] of read) {
      expect(code).toMatch(
        new RegExp(`\\bconst ${origin} =\\s*"https://[a-z0-9.-]+";`),
      );
      if (setting !== undefined)
        expect(addresses.map((one) => one.setting)).toContain(setting);
    }
  });
});
