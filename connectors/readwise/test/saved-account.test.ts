import { expect, it } from "vitest";
import { excerpt, few, highlightType } from "./returned-library.js";

const moved = {
  account: { readwise_account: "another" },
  "API address": { api: "readwise_api_url" },
  "Reader address": { api: "readwise_reader_api_url" },
} as const;

it.each([
  ["account", false, "Readwise"],
  ["account", true, "Readwise"],
  ["API address", false, "Readwise"],
  ["API address", true, "Readwise"],
  ["Reader address", true, "Reader"],
] as const)(
  "sends nothing once the %s is not the one its progress was saved under, with Reader on=%s",
  async (what, reader, api) => {
    const run = await few({ settings: { readwise_reader: reader } });
    const { marfa, vendor, id, once } = run;
    const change = moved[what];
    const extra =
      "api" in change
        ? { [change.api]: `${vendor.base}/elsewhere/` }
        : { ...change };
    marfa.edit(id(1_000), { text: "Cleaned" });
    marfa.trash(id(1_001));
    const made = marfa.insert(
      undefined,
      { text: "Made in Marfa" },
      highlightType,
    );
    marfa.drawEdge(made.id, marfa.row("primary:source:100").id, excerpt);
    vendor.requests.length = 0;

    await expect(once(extra)).rejects.toThrow(
      `${api} account or endpoint changed against saved progress`,
    );
    expect(vendor.requests).toEqual([]);

    await once();
    expect(vendor.writes.map(({ method }) => method)).toEqual(
      expect.arrayContaining(["PATCH", "DELETE", "POST"]),
    );
  },
);

it("sends nothing to another Reader address after Reader is turned off", async () => {
  const settings: Record<string, unknown> = { readwise_reader: true };
  const run = await few({ settings });
  settings["readwise_reader"] = false;
  run.marfa.edit(run.id(1_000), { text: "Cleaned" });
  run.vendor.requests.length = 0;
  await expect(
    run.once({ readwise_reader_api_url: `${run.vendor.base}/elsewhere/` }),
  ).rejects.toThrow("Reader account or endpoint changed");
  expect(run.vendor.requests).toEqual([]);
});
