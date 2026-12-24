import { Pacer } from "@withmarfa/connector/pacer";
import { expect, it, vi } from "vitest";
import { problems } from "../returned-library.js";
import { fixture, readerOn } from "../support.js";

// Confirming the deletions asks Reader for each document, past its 20 a minute.
vi.mock("../../src/pacing.js", () => {
  const pacer = new Pacer({ perMinute: 1_000_000 });
  return { pacerFor: () => pacer };
});

const id = (at: number) => `doc-${String(at + 10)}`;

async function deleted(count: number) {
  const run = await fixture(readerOn);
  const { marfa, vendor, once } = run;
  const save = (at: number, updated_at = "2026-01-01T00:00:00Z") =>
    vendor.documents.set(id(at), {
      id: id(at),
      category: "article",
      title: id(at),
      updated_at,
    });
  for (let at = 0; at < count; at++) save(at);
  await once();
  for (let at = 0; at < count; at++) vendor.documents.delete(id(at));
  const listing = () =>
    (marfa.connectorState?.["state"] as Record<string, unknown>)[
      "listing"
    ] as Record<string, unknown>;
  return {
    ...run,
    save,
    listing,
    /** Runs with the daily read of everything due. */
    daily: async (): Promise<void> => {
      delete listing()["fullAt"];
      await once();
    },
    value: (): string | undefined =>
      /readwise_confirm_archives=(\S+) for one run/.exec(
        marfa.problems.get("readwise")?.["archives-held"] ?? "",
      )?.[1],
    state: (at: number) => marfa.row(`primary:reader-document:${id(at)}`).state,
  };
}

it("holds a large deletion in Reader until readwise_confirm_archives names it", async () => {
  const run = await deleted(30);
  await run.daily();
  const first = run.value();
  expect(first).toMatch(/^30:/);
  expect(run.state(0)).toBe("active");
  expect(problems(run)).not.toContain("readwise:reader-delete-limit");

  const read = run.listing()["fullAt"];
  await run.once();
  expect(run.listing()["fullAt"]).toBe(read);
  expect(run.value()).toBe(first);

  // One comes back while the batch is held.
  run.save(0, new Date().toISOString());
  await run.once();
  const second = run.value();
  expect(second).toMatch(/^29:/);
  await run.once({ readwise_confirm_archives: first });
  expect(run.state(1)).toBe("active");

  await run.once({ readwise_confirm_archives: second });
  expect(run.state(0)).toBe("active");
  expect(run.state(1)).toBe("archived");
  expect(run.state(29)).toBe("archived");
  expect(run.value()).toBeUndefined();
});

it("asks for a new value where more is deleted while a batch is held", async () => {
  const run = await deleted(30);
  for (let at = 30; at < 35; at++) run.save(at, new Date().toISOString());
  await run.daily();
  const first = run.value();
  expect(first).toMatch(/^30:/);
  for (let at = 30; at < 35; at++) run.vendor.documents.delete(id(at));
  delete run.listing()["fullAt"];
  await run.once({ readwise_confirm_archives: first });
  expect(run.state(0)).toBe("active");
  const second = run.value();
  expect(second).toMatch(/^35:/);
  await run.once({ readwise_confirm_archives: second });
  expect(run.state(0)).toBe("archived");
  expect(run.state(34)).toBe("archived");
});
