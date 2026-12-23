import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Connector } from "@withmarfa/connector";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");

const folders = [
  ...(await readdir(join(root, "connectors"))).map(
    (name) => `connectors/${name}`,
  ),
  "template/connector",
];

interface Address {
  folder: string;
  setting: string;
  own: string;
  refusal: (value: string) => Promise<string>;
}

// A setting whose default is a web address names the vendor.
async function addressesIn(folder: string): Promise<Address[]> {
  const built = pathToFileURL(join(root, folder, "dist", "definition.js")).href;
  const { connector } = (await import(built)) as {
    connector: (settings: object) => Connector;
  };
  const { settings = [], checkEnv } = connector({});
  const values = Object.fromEntries(
    settings.map((one) => [
      one.name,
      one.default ?? (one.required === true ? "x" : undefined),
    ]),
  );
  return settings.flatMap(({ name, default: own }) =>
    typeof own === "string" && own.startsWith("https://")
      ? [
          {
            folder,
            setting: name,
            own,
            refusal: async (value: string) => {
              try {
                await checkEnv?.({ ...values, [name]: value });
                return "";
              } catch (error) {
                return String(error);
              }
            },
          },
        ]
      : [],
  );
}

const addresses = (await Promise.all(folders.map(addressesIn))).flat();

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
    const { origin, host, pathname } = new URL(own);
    for (const other of [
      `https://other.example${pathname}`,
      `${origin}.other.example${pathname}`,
      `https://${host}@other.example${pathname}`,
    ]) {
      const refused = await refusal(other);
      expect(refused).toContain(`${setting} must be an address at ${origin} `);
      expect(refused).not.toContain("other.example");
    }
    for (const taken of [
      own,
      own.replace(/\/$/, ""),
      "http://127.0.0.1:8080/",
    ]) {
      expect(await refusal(taken)).not.toContain(setting);
    }
  },
);
