import { Pacer } from "@withmarfa/connector/pacer";
import { expect, it, vi } from "vitest";
import type * as Config from "../../src/reader/config.js";
import { fixture, readerOn } from "../support.js";

// Asking for each document by ID goes past Reader's 20 a minute.
vi.mock("../../src/pacing.js", () => {
  const pacer = new Pacer({ perMinute: 1_000_000 });
  return { pacerFor: () => pacer };
});
vi.mock("../../src/reader/config.js", async (original) => ({
  ...(await original<typeof Config>()),
  missingLimit: 30,
}));

it("asks for each of more deletions than one day's limit, while the first of them are held", async () => {
  const { marfa, vendor, once } = await fixture(readerOn);
  const documents = Array.from({ length: 60 }, (_, at) => `many-${String(at)}`);
  for (const id of documents)
    vendor.documents.set(id, { id, category: "article", location: "new" });
  await once();
  for (const id of documents.slice(0, 50)) vendor.documents.delete(id);
  const asked = () =>
    vendor.requests.flatMap(
      (line) => /^GET \/v3\/list\/\?id=(many-\d+)$/.exec(line)?.[1] ?? [],
    );
  const daily = async (): Promise<string | undefined> => {
    const state = marfa.connectorState?.["state"] as Record<string, object>;
    Reflect.deleteProperty(state["listing"] ?? {}, "fullAt");
    await once();
    return marfa.problems.get("readwise")?.["archives-held"];
  };
  expect(await daily()).toMatch(/readwise_confirm_archives=30:/);
  expect(asked()).toHaveLength(30);
  expect(await daily()).toMatch(/readwise_confirm_archives=50:/);
  await daily();
  expect(asked().sort()).toEqual(documents.slice(0, 50).sort());
});
