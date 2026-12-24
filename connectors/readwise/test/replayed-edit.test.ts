import { expect, it } from "vitest";
import { library } from "./returned-library.js";

it("keeps Readwise's later text after an edit of the note is sent again", async () => {
  const run = await library();
  const { marfa, vendor } = run;
  // Marfa's clock at this machine's, so the change at Readwise is the later one.
  marfa.advance(Date.now() - Date.parse("2026-09-25T00:00:00.000Z"));
  Object.assign(run.live(1_000) ?? {}, { note: "First note" });
  await run.once();
  const { id } = run.row(1_000);

  marfa.edit(id, { note: "Note from Marfa" });
  vendor.fail("down", /^PATCH \/v2\/highlights\/1000\/$/);
  await run.once();
  expect(run.live(1_000)?.note).toBe("First note");

  const edited = marfa.edit(id, { text: "Text from Marfa" });
  Object.assign(run.live(1_000) ?? {}, {
    text: "Later text from Readwise",
    updated_at: new Date(Date.parse(edited.updated_at) + 1_000).toISOString(),
  });
  const said: string[] = [];
  for (let runs = 0; runs < 2; runs += 1) {
    await run.once();
    said.push(...Object.keys(marfa.problems.get("readwise") ?? {}));
  }
  expect(run.live(1_000)?.note).toBe("Note from Marfa");
  expect({ text: run.live(1_000)?.text, said }).toEqual({
    text: "Later text from Readwise",
    said: [`conflict-lost:${id}`],
  });
});
