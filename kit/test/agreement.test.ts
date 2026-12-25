import { describe, expect, it } from "vitest";
import {
  asAgreedSince,
  carried,
  changedInMarfa,
  mark,
  merge,
  noteWaiting,
  sideOf,
  withSent,
  type Agreement,
} from "../src/agreement.js";

const fields = ["title", "body", "labels"] as const;
const never = (): boolean => false;
const always = (): boolean => true;

function agreed(values: Record<string, unknown>): Agreement {
  return {
    vendor: sideOf(fields, values),
    marfa: sideOf(fields, values),
    state: "active",
    changedAt: "2026-09-28T10:00:00.000Z",
  };
}

const base = { title: "One", body: "Plain", labels: ["a"] };

function row(
  properties: Record<string, unknown>,
  updated = "2026-09-28T10:05:00.000Z",
) {
  return { properties, occurred_at: undefined, updated_at: updated };
}

describe("merge", () => {
  it.each([false, true])(
    "seeds missing first-adoption values and holds explicit local clears with observe=%s",
    (observe) => {
      const input = {
        fields,
        readOnly: never,
        observe: () => observe,
        firstHold: true,
        agreement: undefined,
        row: row({ title: "", labels: [] }),
        entry: {
          source_id: "one",
          properties: {
            title: "Reader title",
            body: "New body",
            labels: ["a"],
          },
        },
      };
      const first = merge(input);
      expect(first.properties).toEqual({
        title: "",
        body: "New body",
        labels: [],
      });
      expect(changedInMarfa(first.agreement, fields, first.properties)).toEqual(
        [],
      );
      expect(first.agreement.waiting).toBeUndefined();
      expect(
        merge({
          ...input,
          row: row(first.properties),
          agreement: first.agreement,
        }).properties,
      ).toEqual(first.properties);
    },
  );

  it("holds ambiguous first-adoption divergence without inventing outbound intent", () => {
    const input = {
      fields,
      readOnly: never,
      firstHold: true,
      agreement: undefined,
      row: row({ ...base, title: "Existing export title" }),
      entry: {
        source_id: "one",
        properties: { ...base, title: "Reader title" },
      },
    };
    const first = merge(input);
    expect(first.properties["title"]).toBe("Existing export title");
    expect(changedInMarfa(first.agreement, fields, first.properties)).toEqual(
      [],
    );
    expect(first.agreement.waiting).toBeUndefined();
    const again = merge({ ...input, agreement: first.agreement });
    expect(again.properties).toEqual(first.properties);
    expect(
      changedInMarfa(again.agreement, fields, {
        ...first.properties,
        title: "Explicit new edit",
      }),
    ).toEqual(["title"]);
  });
  it("keeps a change made in Marfa to a field the vendor did not change, and writes the vendor's change to another", () => {
    const merged = merge({
      fields,
      readOnly: never,
      agreement: agreed(base),
      row: row({ ...base, title: "One, from Marfa" }),
      entry: {
        source_id: "a:1",
        properties: { ...base, labels: ["a", "b"] },
        changed_at: "2026-09-28T10:10:00.000Z",
      },
    });
    expect(merged.properties).toEqual({
      title: "One, from Marfa",
      body: "Plain",
      labels: ["a", "b"],
    });
    expect(merged.write).toBe(true);
    expect(merged.lost).toEqual([]);
    expect(merged.kept).toEqual([]);
    expect(merged.agreement.waiting).toEqual({
      title: "2026-09-28T10:05:00.000Z",
    });
    expect(changedInMarfa(merged.agreement, fields, merged.properties)).toEqual(
      ["title"],
    );
  });

  it("gives a field both sides changed to the later change, and a tie to Marfa", () => {
    const later = merge({
      fields,
      readOnly: never,
      agreement: {
        ...agreed(base),
        waiting: { title: "2026-09-28T10:05:00.000Z" },
      },
      row: row({ ...base, title: "Marfa's" }, "2026-09-28T10:20:00.000Z"),
      entry: {
        source_id: "a:1",
        properties: { ...base, title: "Vendor's" },
        changed_at: "2026-09-28T10:07:00.000Z",
      },
    });
    expect(later.properties["title"]).toBe("Vendor's");
    expect(later.lost).toEqual(["title"]);
    expect(later.agreement.waiting).toBeUndefined();

    const tie = merge({
      fields,
      readOnly: never,
      agreement: agreed(base),
      row: row({ ...base, title: "Marfa's" }, "2026-09-28T10:07:00.000Z"),
      entry: {
        source_id: "a:1",
        properties: { ...base, title: "Vendor's" },
        changed_at: "2026-09-28T10:07:00.000Z",
      },
    });
    expect(tie.properties["title"]).toBe("Marfa's");
    expect(tie.kept).toEqual(["title"]);
    expect(tie.write).toBe(false);
  });

  it("agrees silently where both sides changed a field to the same value", () => {
    const merged = merge({
      fields,
      readOnly: never,
      agreement: agreed(base),
      row: row({ ...base, title: "Same" }),
      entry: {
        source_id: "a:1",
        properties: { ...base, title: "Same" },
        changed_at: "2026-09-28T10:10:00.000Z",
      },
    });
    expect(merged.lost).toEqual([]);
    expect(merged.kept).toEqual([]);
    expect(merged.write).toBe(false);
    expect(changedInMarfa(merged.agreement, fields, merged.properties)).toEqual(
      [],
    );
  });

  it("puts a read-only field back from the vendor, and names it", () => {
    const merged = merge({
      fields,
      readOnly: always,
      agreement: agreed(base),
      row: row(
        { ...base, body: "Edited in Marfa" },
        "2026-09-28T11:00:00.000Z",
      ),
      entry: {
        source_id: "a:1",
        properties: base,
        changed_at: "2026-09-28T10:00:00.000Z",
      },
    });
    expect(merged.properties["body"]).toBe("Plain");
    expect(merged.putBack).toEqual(["body"]);
    expect(merged.write).toBe(true);
    expect(merged.agreement.waiting).toBeUndefined();
  });

  it.each([
    [never, "dropped", []],
    [always, "done", ["title"]],
  ])(
    "keeps a word the vendor reads back as another only in a field Marfa can write",
    (readOnly, title, putBack) => {
      const merged = merge({
        fields,
        readOnly,
        finer: new Set(["title"]),
        readBack: "title",
        agreement: agreed(base),
        row: row({ ...base, title: "dropped" }),
        entry: { source_id: "one", properties: { ...base, title: "done" } },
      });
      expect(merged.properties["title"]).toBe(title);
      expect(merged.putBack).toEqual(putBack);
    },
  );

  it("leaves two sides that rightly differ as they are, and carries nothing", () => {
    // The vendor trimmed what was carried: the two halves differ on purpose.
    const agreement: Agreement = {
      vendor: sideOf(fields, { ...base, title: "Trimmed" }),
      marfa: sideOf(fields, { ...base, title: "Trimmed " }),
      state: "active",
    };
    const merged = merge({
      fields,
      readOnly: never,
      agreement,
      row: row({ ...base, title: "Trimmed " }),
      entry: {
        source_id: "a:1",
        properties: { ...base, title: "Trimmed" },
        changed_at: "2026-09-28T10:10:00.000Z",
      },
    });
    expect(merged.write).toBe(false);
    expect(changedInMarfa(merged.agreement, fields, merged.properties)).toEqual(
      [],
    );
  });

  it("clears a field the vendor cleared, and keeps a field the vendor does not hold", () => {
    const merged = merge({
      fields,
      readOnly: never,
      agreement: agreed(base),
      row: row({ ...base, notes: "Marfa's own" }),
      entry: {
        source_id: "a:1",
        properties: { title: "One", labels: ["a"] },
        changed_at: "2026-09-28T10:10:00.000Z",
      },
    });
    expect(merged.properties).toEqual({
      title: "One",
      labels: ["a"],
      notes: "Marfa's own",
    });
  });

  it("seeds a row with nothing agreed from the vendor, and carries nothing", () => {
    const merged = merge({
      fields,
      readOnly: never,
      agreement: undefined,
      row: row({ ...base, title: "Marfa's", notes: "kept" }),
      entry: {
        source_id: "a:1",
        properties: base,
        changed_at: "2026-09-28T10:10:00.000Z",
      },
    });
    expect(merged.properties).toEqual({ ...base, notes: "kept" });
    expect(merged.seeded).toEqual(["title"]);
    expect(changedInMarfa(merged.agreement, fields, merged.properties)).toEqual(
      [],
    );
  });

  it("keeps waiting marks that are not fields through a merge", () => {
    const merged = merge({
      fields,
      readOnly: never,
      agreement: {
        ...agreed(base),
        waiting: { "@state": "2026-09-28T10:01:00.000Z" },
      },
      row: row(base),
      entry: { source_id: "a:1", properties: base },
    });
    expect(merged.agreement.waiting).toEqual({
      "@state": "2026-09-28T10:01:00.000Z",
    });
  });

  it("writes the row's own time only where the vendor moved it", () => {
    const first = merge({
      fields,
      readOnly: never,
      agreement: undefined,
      row: row(base),
      entry: {
        source_id: "a:1",
        properties: base,
        occurred_at: "2026-09-01T00:00:00Z",
      },
    });
    expect(first.occurredAt).toBe("2026-09-01T00:00:00.000Z");
    const again = merge({
      fields,
      readOnly: never,
      agreement: first.agreement,
      row: { ...row(base), occurred_at: "2026-08-01T00:00:00.000Z" },
      entry: {
        source_id: "a:1",
        properties: base,
        occurred_at: "2026-09-01T00:00:00.000Z",
      },
    });
    expect(again.occurredAt).toBeUndefined();
    expect(again.write).toBe(false);
  });
});

describe("carried", () => {
  it("records what was carried on Marfa's side, and the vendor's answer on its own", () => {
    const agreement = { ...agreed(base), waiting: { title: "t" } };
    const next = carried({
      fields,
      agreement,
      properties: { ...base, title: "Sent " },
      state: "active",
      changed: ["title"],
      answered: {
        source_id: "a:1",
        properties: { ...base, title: "Sent" },
        changed_at: "2026-09-28T12:00:00.000Z",
      },
    });
    expect(next.marfa["title"]).toBe(mark("Sent "));
    expect(next.vendor["title"]).toBe(mark("Sent"));
    expect(next.waiting).toBeUndefined();
    expect(next.changedAt).toBe("2026-09-28T12:00:00.000Z");
    const echo = merge({
      fields,
      readOnly: never,
      agreement: next,
      row: row({ ...base, title: "Sent " }),
      entry: {
        source_id: "a:1",
        properties: { ...base, title: "Sent" },
        changed_at: "2026-09-28T12:00:00.000Z",
      },
    });
    expect(echo.write).toBe(false);
    expect(changedInMarfa(echo.agreement, fields, echo.properties)).toEqual([]);
  });

  it("takes the carried values as the vendor's where it answered nothing", () => {
    const next = carried({
      fields,
      agreement: agreed(base),
      properties: { ...base, body: undefined },
      state: "active",
      changed: ["body"],
      answered: undefined,
    });
    expect(next.vendor["body"]).toBeUndefined();
    expect(next.marfa["body"]).toBeUndefined();
    expect(next.vendor["title"]).toBe(mark("One"));
  });

  it("ends the vendor's move of the fields carried, whatever form it answers in", () => {
    const moved = { title: mark("Zero"), body: mark("First") };
    const next = carried({
      fields,
      agreement: { ...agreed(base), moved },
      properties: { ...base, title: "Sent " },
      state: "active",
      changed: ["title"],
      answered: {
        source_id: "a:1",
        properties: { ...base, title: "Sent" },
      },
    });
    expect(next.moved).toEqual({ body: moved.body });
  });
});

it("agrees nothing on a field that the answer to a trash keeps", () => {
  const agreement = agreed(base);
  const next = carried({
    fields,
    agreement,
    properties: base,
    state: "trashed",
    changed: [],
    answered: {
      source_id: "a:1",
      properties: { title: "Closed", labels: ["a"] },
      keep: ["body"],
    },
  });
  expect(next.vendor).toEqual(sideOf(fields, { ...base, title: "Closed" }));
  expect(next.beforeBin).toEqual({ title: mark("One") });
});

it("goes back after two answers in the bin to what was agreed before the first", () => {
  const inBin = (agreement: Agreement, title: string) =>
    carried({
      fields,
      agreement,
      properties: base,
      state: "trashed",
      changed: [],
      answered: { source_id: "a:1", properties: { ...base, title } },
    });
  const next = inBin(inBin(agreed(base), "Closed"), "Closed again");
  expect(next.vendor["title"]).toBe(mark("Closed again"));
  expect(next.beforeBin).toEqual({ title: mark("One") });
});

it("keeps what is sent of a field named like an object's own method", () => {
  const agreement: Agreement = { ...agreed(base), sent: { title: ["a"] } };
  expect(withSent(agreement, { toString: "b" }).sent).toEqual({
    title: ["a"],
    toString: ["b"],
  });
});

describe("asAgreedSince", () => {
  it("keeps of what was journaled only what the write carried", () => {
    const journaled: Agreement = {
      ...agreed(base),
      sent: { title: ["a"], body: ["b"] },
      beforeBin: { body: "b" },
      unsaid: { kept: ["body"] },
    };
    const now: Agreement = {
      ...agreed({ ...base, body: "Later" }),
      sent: { title: ["c"], labels: ["d"] },
    };
    expect(
      asAgreedSince(journaled, now, new Set(["title"]), {
        status: false,
        connections: false,
      }),
    ).toEqual({
      ...now,
      sent: { title: ["a"], labels: ["d"] },
    });
  });

  it.each([false, true])(
    "keeps the status and the connections since only where the write carries none, carrying %s",
    (carries) => {
      const sides = (at: string): Agreement => ({
        ...agreed(base),
        file: { key: at, ref: at, mime: at },
        waiting: { title: at, body: at },
        edited: { title: at, body: at },
        moved: { title: at, body: at },
        theirs: { title: at, body: at },
      });
      const parts = (at: string): Partial<Agreement> => ({
        paired: { type: at, row: at, base: at },
        connections: { [at]: [] },
        apart: { [at]: [] },
        pending: { [at]: [] },
        refusals: { [at]: { targets: [], why: at } },
        positions: { [at]: { [at]: 1 } },
        pendingAt: { [at]: { [at]: 1 } },
      });
      const both = { title: "then", body: "now" };
      expect(
        asAgreedSince(
          { ...sides("then"), ...parts("then") },
          { ...sides("now"), ...parts("now") },
          new Set(["title"]),
          { status: carries, connections: carries },
        ),
      ).toEqual({
        ...sides("now"),
        ...parts(carries ? "then" : "now"),
        waiting: both,
        edited: both,
        moved: both,
        theirs: both,
      });
    },
  );
});

describe("a field the vendor changed while an edit of it waited", () => {
  // The vendor went from "First" to "Theirs", and Marfa agreed "Plain".
  const theirs = { ...base, body: "Theirs" };
  const waited: Agreement = {
    ...agreed(base),
    vendor: sideOf(fields, theirs),
    moved: { body: mark("First") },
  };
  const read = (
    input: Partial<Parameters<typeof merge>[0]> = {},
    properties: Record<string, unknown> = theirs,
  ) =>
    merge({
      fields,
      readOnly: never,
      agreement: waited,
      row: row(base),
      entry: { source_id: "a:1", properties },
      ...input,
    });

  it("lands once the edit is undone, from the first entry that gives it", () => {
    expect(read().properties["body"]).toBe("Theirs");
    expect(read().agreement.moved).toBeUndefined();
    const without = read({}, { ...theirs, "@unwritten": ["body"] });
    expect(without.properties["body"]).toBe("Plain");
    expect(without.agreement.moved).toEqual(waited.moved);
  });

  it("isn't noted for a create whose answer was lost, where nothing was agreed", () => {
    const made: Agreement = {
      vendor: {},
      marfa: {},
      state: "active",
      made: "2026-09-28T10:00:00.000Z",
      waiting: { title: "2026-09-28T10:05:00.000Z" },
    };
    const input = {
      fields,
      readOnly: never,
      entry: {
        source_id: "a:1",
        properties: { title: "One" },
        changed_at: "2026-09-28T10:01:00.000Z",
      },
    };
    const edited = merge({
      ...input,
      agreement: made,
      row: row({ title: "One, edited" }),
    });
    expect(edited.agreement.moved).toBeUndefined();
    const cleared = merge({
      ...input,
      agreement: { ...edited.agreement, made: made.made ?? "" },
      row: row({}),
    });
    expect(cleared.properties).not.toHaveProperty("title");
  });

  it("doesn't land where the vendor went back, or nothing says it moved", () => {
    expect(read({}, { ...base, body: "First" }).properties["body"]).toBe(
      "Plain",
    );
    const before = { ...waited, theirs: { body: "Theirs" } };
    Reflect.deleteProperty(before, "moved");
    expect(read({ agreement: before }).properties["body"]).toBe("Plain");
  });

  it("never replaces a row's value the view can't read back", () => {
    const properties = { title: "One", labels: ["a"], "@unread": ["body"] };
    const kept = read({ row: row(properties) });
    expect(kept.write).toBe(false);
    expect(kept.agreement.moved).toEqual(waited.moved);
  });

  it.each([
    ["adopt", { adopt: new Set(["body"]) }, "First"],
    ["finer", { finer: new Set(["body"]) }, "Plain"],
  ])("is agreed as it stands where %s names it", (_how, input, from) => {
    const agreement = { ...waited, moved: { body: mark(from) } };
    const kept = read({ ...input, agreement });
    expect(kept.properties["body"]).toBe("Plain");
    expect(kept.agreement.moved).toBeUndefined();
    expect(kept.agreement.waiting).toBeUndefined();
  });
});

describe("a field the type no longer declares", () => {
  it("is taken off a row the next time it is written, and a row without it is left alone", () => {
    const held = { ...base, pr_state: "open", draft: false };
    const merged = merge({
      fields,
      readOnly: never,
      retired: ["pr_state", "draft"],
      agreement: agreed(base),
      row: row(held),
      entry: { source_id: "a:1", properties: base },
    });
    expect(merged.properties).toEqual(base);
    expect(merged.write).toBe(true);
    const clean = merge({
      fields,
      readOnly: never,
      retired: ["pr_state", "draft"],
      agreement: agreed(base),
      row: row(base),
      entry: { source_id: "a:1", properties: base },
    });
    expect(clean.write).toBe(false);
  });

  it("gives way to the vendor's new shape of a field whose old shape both sides agreed on", () => {
    const old = { ...base, labels: ["someone"] };
    const merged = merge({
      fields,
      readOnly: never,
      agreement: agreed(old),
      row: row(old),
      entry: {
        source_id: "a:1",
        properties: { ...base, labels: [{ name: "someone" }] },
      },
    });
    expect(merged.properties["labels"]).toEqual([{ name: "someone" }]);
    expect(merged.write).toBe(true);
    expect(merged.lost).toEqual([]);
  });
});

describe("noteWaiting", () => {
  const at = (minute: number) =>
    new Date(Date.UTC(2026, 8, 28, 10, minute)).toISOString();
  const seen = (
    from: Agreement,
    ...frames: [Record<string, unknown>, number][]
  ) =>
    frames.reduce<Agreement>(
      (agreement, [values, minute]) => ({
        ...agreement,
        ...noteWaiting(agreement, fields, { ...base, ...values }, at(minute)),
      }),
      from,
    ).waiting;

  it.each<[string, [Record<string, unknown>, number][], object]>([
    [
      "moves for a new value and not for another field",
      [
        [{ title: "x" }, 1],
        [{ title: "y" }, 2],
        [{ title: "y", body: "z" }, 3],
      ],
      { title: at(2), body: at(3) },
    ],
    [
      "moves for a clear",
      [
        [{ title: "x" }, 1],
        [{ title: undefined }, 2],
      ],
      { title: at(2) },
    ],
    [
      "starts again for a value put back where it was agreed and changed again",
      [
        [{ title: "x" }, 1],
        [{}, 2],
        [{ title: "x" }, 3],
      ],
      { title: at(3) },
    ],
    [
      "lets go of a value put back where it was agreed",
      [
        [{ title: "x" }, 1],
        [{}, 2],
      ],
      {},
    ],
    [
      "goes back to the frame that shows the value first",
      [
        [{ title: "x" }, 5],
        [{ title: "x" }, 1],
      ],
      { title: at(1) },
    ],
  ])("%s", (_, frames, waiting) => {
    expect(seen(agreed(base), ...frames)).toEqual(waiting);
  });

  it("keeps the time of an agreement with no mark until the value is seen to change", () => {
    const old = { ...agreed(base), waiting: { title: at(1) } };
    expect(seen(old, [{ title: "y" }, 2])).toEqual({ title: at(1) });
    expect(seen(old, [{ title: "y" }, 2], [{ title: "z" }, 3])).toEqual({
      title: at(3),
    });
  });
});
