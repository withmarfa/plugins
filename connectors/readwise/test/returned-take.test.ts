import { describe, expect, it } from "vitest";
import {
  excerpt,
  few,
  first,
  highlightType,
  linkedId,
  problems,
  seen,
  sendings,
} from "./returned-library.js";

const take = { readwise_returned_highlights: "Take the source's copy" };

describe('with "Take the source\'s copy"', () => {
  it("brings every copy in as a new highlight, and archives the person's own as it stands", async () => {
    const run = await few({ each: 6, settings: take });
    const { marfa, vendor, id, held } = run;
    marfa.edit(id(1_000), { text: "Cleaned", note: "Mine", color: "blue" });
    marfa.setTags(id(1_000), ["kept"]);
    marfa.edit(id(1_002), { text: "Cleaned and archived" });
    marfa.trash(id(1_003));
    marfa.trash(id(1_004));
    await run.once();
    marfa.transition(id(1_002), "archived");
    marfa.purgeById(id(1_004));
    await run.walk();
    const before = seen(run).filter(({ type }) => type === highlightType);
    const sent = sendings(vendor);

    const live = await run.returns();

    const archived = (state: string) =>
      state === "active" ? "archived" : state;
    const own = new Set(before.map((row) => row.id));
    const after = seen(run).filter(({ type }) => type === highlightType);
    expect(after.filter((row) => own.has(row.id))).toEqual(
      before.map((row) => ({ ...row, state: archived(row.state) })),
    );
    expect(held(1_000).properties).toMatchObject({
      text: "Cleaned",
      note: "Mine",
      color: "blue",
    });
    expect(after).toHaveLength(before.length + live.length);
    live.forEach((copy, at) => {
      const row = run.row(copy);
      expect(row).toMatchObject({
        state: "active",
        properties: { text: first(1_000 + at), color: "yellow" },
      });
      expect(marfa.targetsOf(row.id, excerpt)).toEqual([
        marfa.row("primary:source:100").id,
      ]);
    });
    expect(problems(run)).toEqual([]);
    expect(sendings(vendor)).toEqual(sent);

    const settled = seen(run);
    run.nextDay();
    await run.walk();
    expect(seen(run)).toEqual(settled);
  });

  it("keeps an edit made while the copy is written", async () => {
    const run = await few({ settings: take });
    const { marfa, id, held } = run;
    marfa.edit(id(1_000), { text: "Cleaned" });
    await run.once();
    let edited = false;
    marfa.refuseWhere(
      "POST /items/bulk",
      () => {
        if (!edited) marfa.edit(id(1_000), { text: "Newer words" });
        edited = true;
        return false;
      },
      400,
      "refused",
    );
    const [live = 0] = await run.returns();
    await run.walk();
    expect(edited).toBe(true);
    expect(held(1_000)).toMatchObject({
      state: "archived",
      properties: { text: "Newer words" },
    });
    expect(run.row(live).properties["text"]).toBe(first(1_000));
  });

  it("changes no row of a library by itself, whichever way the setting is changed", async () => {
    const settings: Record<string, unknown> = {};
    const run = await few({ settings, each: 6 });
    const { marfa, id } = run;
    marfa.edit(id(1_000), { text: "Cleaned", note: "Mine" });
    marfa.trash(id(1_001));
    marfa.transition(id(1_002), "archived");
    marfa.trash(id(1_003));
    await run.walk();
    marfa.purgeById(id(1_003));
    await run.walk();
    const change = async (to: Record<string, unknown>) => {
      const before = seen(run);
      const sent = sendings(run.vendor);
      settings["readwise_returned_highlights"] =
        to["readwise_returned_highlights"];
      for (let days = 0; days < 2; days++) {
        run.nextDay();
        await run.walk();
        expect(seen(run)).toEqual(before);
      }
      expect(sendings(run.vendor)).toEqual(sent);
    };
    await run.returns();
    await change(take);
    await run.returns();
    expect(run.held(1_000)).toMatchObject({
      state: "archived",
      properties: { text: "Cleaned", note: "Mine" },
    });
    await change({ readwise_returned_highlights: "Keep mine" });
    const kept = seen(run);
    await run.returns();
    expect(seen(run)).toEqual(kept);
  });

  it("forgets the copies that waited for a deletion", async () => {
    const settings: Record<string, unknown> = {
      readwise_reader_inbound_only: true,
    };
    const run = await few({ settings });
    run.marfa.trash(run.id(1_000));
    await run.walk();
    const [copy = 0] = run.vendor.sendAgain();
    run.nextDay();
    await run.walk();
    expect(problems(run)).toEqual(["readwise:returned-waiting"]);
    Object.assign(settings, take);
    run.nextDay();
    await run.walk();
    expect(problems(run)).toEqual([]);
    expect(linkedId(run.row(copy).properties)).toBe(copy);
    expect(run.held(1_000).state).toBe("trashed");
  });

  it("lets the later change win where the same highlight holds again what Marfa replaced", async () => {
    const run = await few({ settings: take });
    const { marfa, id, held } = run;
    marfa.edit(id(1_000), { text: "Cleaned", color: "blue" });
    await run.once();
    Object.assign(run.live(1_000) ?? {}, {
      text: first(1_000),
      color: "yellow",
      updated_at: new Date().toISOString(),
    });
    run.nextDay();
    await run.walk();
    expect(held(1_000).properties).toMatchObject({
      text: first(1_000),
      color: "yellow",
    });
    expect(run.rows(highlightType)).toHaveLength(4);
    expect(problems(run)).toEqual([]);
    marfa.edit(id(1_000), { text: "Cleaned again" });
    await run.once();
    expect(run.live(1_000)?.text).toBe("Cleaned again");
  });
});
