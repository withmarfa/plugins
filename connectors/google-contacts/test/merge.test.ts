import { describe, expect, it } from "vitest";
import { canonical, type Json } from "../src/json.js";
import { listFields, showEntry, type RowEntry } from "../src/lists.js";
import { mergeList } from "../src/merge.js";
import { Random } from "./random.js";

const emails = listFields.find((one) => one.field === "emails");
if (emails === undefined) throw new Error("emails are gone");
const list = emails;

const mail = (value: string, label?: string): RowEntry => ({
  value: `${value}@example.com`,
  ...(label !== undefined && { label }),
});
const raw = (value: string, type?: string, more: Json = {}): Json => ({
  value: `${value}@example.com`,
  ...(type !== undefined && { type }),
  ...more,
});
const shown = (all: readonly Json[]): RowEntry[] =>
  all.map((one) => showEntry(list, one)).filter((one) => one !== undefined);

interface Case {
  readonly agreed: readonly RowEntry[];
  readonly row: readonly RowEntry[];
  readonly google: readonly Json[];
  readonly merged: readonly Json[];
}

// Both sides start from one list and change it on their own.
function drawn(seed: number): Case {
  const random = new Random(seed);
  const words = ["a", "b", "c", "d", "e", "f", "g"];
  const some = (): Json =>
    random.chance(15)
      ? { value: `not an email ${random.pick(words)}` }
      : raw(
          random.pick(words),
          random.chance(50) ? random.pick(["home", "work"]) : undefined,
          random.chance(30) ? { displayName: random.pick(words) } : {},
        );
  const base = random.many(5, some);
  const change = (all: readonly Json[]): Json[] => {
    const next = all.flatMap((one) =>
      random.chance(20)
        ? []
        : random.chance(25)
          ? [{ ...one, ...some() }]
          : [one],
    );
    next.push(...random.many(2, some));
    if (random.chance(20)) next.reverse();
    return next;
  };
  const agreed = shown(base);
  const row = random.chance(20) ? agreed : shown(change(base));
  const google = random.chance(20) ? base : change(base);
  return { agreed, row, google, merged: mergeList(list, agreed, row, google) };
}

const cases = Array.from({ length: 3_000 }, (_, at) => drawn(at * 7_919 + 1));
const keys = (all: readonly unknown[]): string[] => all.map(canonical).sort();

describe("a merged list", () => {
  it("is the row's where Google changed nothing, and Google's where the row changed nothing", () => {
    for (const { agreed, row, google, merged } of cases) {
      if (canonical(shown(google)) === canonical(agreed))
        expect(shown(merged)).toEqual(row);
      if (canonical(row) === canonical(agreed)) expect(merged).toEqual(google);
    }
  });

  it("keeps every value both still hold or either added, and every entry Marfa can't show", () => {
    for (const { agreed, row, google, merged } of cases) {
      const known = new Set(agreed.map((one) => one["value"]));
      const left = new Set(merged.map((one) => one["value"]));
      const inBoth = (one: RowEntry): boolean =>
        [row, shown(google)].every((all) =>
          all.some((other) => other["value"] === one["value"]),
        );
      for (const one of agreed)
        if (inBoth(one)) expect(left).toContain(one["value"]);
      for (const one of [...row, ...google])
        if (!known.has(one["value"] as string))
          expect(left).toContain(one["value"]);
      const hidden = (all: readonly Json[]): Json[] =>
        all.filter((one) => showEntry(list, one) === undefined);
      expect(keys(hidden(merged))).toEqual(keys(hidden(google)));
    }
  });

  it("takes nothing of Google's away where the agreed list is not known", () => {
    for (const { row, google } of cases) {
      const merged = mergeList(list, [], row, google);
      const left = keys(merged);
      for (const one of google) expect(left).toContain(canonical(one));
      const values = new Set(shown(merged).map(canonical));
      for (const one of row) expect(values).toContain(canonical(one));
    }
  });

  it("changes nothing more when it is merged again", () => {
    for (const { row, merged } of cases)
      expect(mergeList(list, row, row, merged)).toEqual(merged);
  });

  it.each<[string, RowEntry[], RowEntry[], Json[], Json[]]>([
    [
      "an entry added on each side",
      [mail("a")],
      [mail("a"), mail("m")],
      [raw("a"), raw("g")],
      [raw("a"), raw("m"), raw("g")],
    ],
    [
      "the same entry added on both",
      [mail("a")],
      [mail("a"), mail("b")],
      [raw("a"), raw("b", undefined, { displayName: "B" })],
      [raw("a"), raw("b", undefined, { displayName: "B" })],
    ],
    [
      "a change that landed unheard, beside an entry Google added",
      [mail("a", "home")],
      [mail("m", "work")],
      [raw("g"), raw("m", "work", { displayName: "M" })],
      [raw("g"), raw("m", "work", { displayName: "M" })],
    ],
    [
      "an entry changed on one side, its hidden name kept",
      [mail("a", "home"), mail("b")],
      [mail("z", "home"), mail("b")],
      [raw("a", "home", { displayName: "A" }), raw("b")],
      [raw("z", "home", { displayName: "A" }), raw("b")],
    ],
    [
      "one value changed on both",
      [mail("a")],
      [mail("m")],
      [raw("g")],
      [raw("m"), raw("g")],
    ],
    [
      "a value changed in Marfa and its label in Google",
      [mail("a", "home")],
      [mail("m", "home")],
      [raw("a", "work")],
      [raw("m", "work")],
    ],
    [
      "removed in Marfa and changed in Google",
      [mail("a", "home"), mail("b")],
      [mail("b")],
      [raw("z", "home"), raw("b")],
      [raw("z", "home"), raw("b")],
    ],
    [
      "removed in Google and changed in Marfa",
      [mail("a", "home"), mail("b")],
      [mail("m", "home"), mail("b")],
      [raw("b")],
      [raw("m", "home"), raw("b")],
    ],
    [
      "removed on each side",
      [mail("a"), mail("b"), mail("c")],
      [mail("b"), mail("c")],
      [raw("a"), raw("b")],
      [raw("b")],
    ],
  ])("settles %s", (_, agreed, row, google, merged) => {
    expect(mergeList(list, agreed, row, google)).toEqual(merged);
  });
});
