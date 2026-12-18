import { canonical, type Json } from "./json.js";
import {
  changeEntry,
  newEntry,
  showEntry,
  type ListField,
  type RowEntry,
} from "./lists.js";

/** For each of `to`, where it was in `from`: the same entry first, then the one most like it. */
export function pair(
  list: ListField,
  from: readonly (RowEntry | undefined)[],
  to: readonly RowEntry[],
): (number | undefined)[] {
  const left = new Map<string, number[]>();
  from.forEach((one, at) => {
    if (one === undefined) return;
    const key = canonical(one);
    left.set(key, [...(left.get(key) ?? []), at]);
  });
  const found = to.map((one) => left.get(canonical(one))?.shift());
  const free = new Set([...left.values()].flat());
  const likely: { at: number; was: number; like: number }[] = [];
  to.forEach((one, at) => {
    if (found[at] !== undefined) return;
    for (const was of free) {
      const other = from[was] ?? {};
      const same = Object.keys(list.members).filter(
        (name) => one[name] !== undefined && one[name] === other[name],
      );
      const like =
        same.length +
        (same.includes(list.identity) ? 10 : 0) +
        (from.length === to.length && at === was ? 5 : 0);
      if (like > 0) likely.push({ at, was, like });
    }
  });
  likely.sort((a, b) => b.like - a.like || a.at - b.at || a.was - b.was);
  for (const { at, was } of likely) {
    if (found[at] !== undefined || !free.has(was)) continue;
    found[at] = was;
    free.delete(was);
  }
  return found;
}

interface Placed {
  readonly raw: Json;
  readonly google?: number;
  readonly row?: number;
}

function without(
  all: readonly RowEntry[],
  those: readonly RowEntry[],
): RowEntry[] {
  const left = those.map(canonical);
  return all.filter((one) => {
    const at = left.indexOf(canonical(one));
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

/**
 * Google's list with what the row changed in it since the two agreed. With no
 * agreed list nothing of Google's goes. Where both changed one value of one
 * entry, both are kept.
 */
export function mergeList(
  list: ListField,
  before: readonly RowEntry[],
  row: readonly RowEntry[],
  google: readonly Json[],
): Json[] {
  const shown = google.map((raw) => showEntry(list, raw));
  // What both hold by now they agree on, such as a change that landed unheard.
  const mine = without(row, before);
  const theirs = without(
    shown.filter((one) => one !== undefined),
    before,
  );
  const agreed = [...before, ...without(mine, without(mine, theirs))];
  const visible = shown.flatMap((one, at) => (one === undefined ? [] : [at]));
  const inGoogle = pair(
    list,
    agreed,
    visible.map((at) => shown[at] ?? {}),
  );
  const agreedAt = new Map(
    visible.flatMap((at, index) => {
      const was = inGoogle[index];
      return was === undefined ? [] : [[was, at] as const];
    }),
  );
  const fresh = new Set(
    visible.filter((_, index) => inGoogle[index] === undefined),
  );
  const inRow = pair(list, agreed, row);
  const placed: Placed[] = [];
  const settled = new Set<number>();

  row.forEach((entry, at) => {
    const was = inRow[at];
    const base = was === undefined ? undefined : agreed[was];
    const held = was === undefined ? undefined : agreedAt.get(was);
    if (base === undefined || held === undefined) {
      if (base === undefined || canonical(base) !== canonical(entry))
        placed.push({ raw: newEntry(list, entry), row: at });
      return;
    }
    settled.add(held);
    const raw = google[held] ?? {};
    const now = shown[held] ?? {};
    if (clash(list, base, entry, now)) {
      placed.push({ raw, google: held });
      placed.push({ raw: newEntry(list, entry), row: at });
      return;
    }
    const merged = { ...now };
    for (const name of Object.keys(list.members))
      if (base[name] !== entry[name]) {
        const to = entry[name];
        if (to === undefined) Reflect.deleteProperty(merged, name);
        else merged[name] = to;
      }
    placed.push({
      raw: changeEntry(list, raw, now, merged),
      google: held,
      row: at,
    });
  });

  for (const [was, at] of agreedAt) {
    if (settled.has(at)) continue;
    // Taken out of the row. A value Google has changed since is not the one
    // that was taken out.
    if (changedIn(list, agreed[was] ?? {}, shown[at] ?? {}).length > 0)
      placed.push({ raw: google[at] ?? {}, google: at });
  }
  google.forEach((raw, at) => {
    if (shown[at] === undefined || fresh.has(at))
      placed.push({ raw, google: at });
  });
  // Each side may have taken away another of two entries with one value.
  const value = (one: RowEntry | undefined): string | undefined =>
    one?.[list.identity];
  const left = new Set(placed.map(({ raw }) => value(showEntry(list, raw))));
  for (const at of visible) {
    const one = value(shown[at]);
    if (
      one !== undefined &&
      !left.has(one) &&
      row.some((other) => value(other) === one)
    ) {
      left.add(one);
      placed.push({ raw: google[at] ?? {}, google: at });
    }
  }
  const kept = inRow
    .filter((was) => was !== undefined)
    .filter((was) => was < before.length);
  const moved = kept.some((was, at) => at > 0 && was < (kept[at - 1] ?? 0));
  return weave(placed, moved ? "row" : "google");
}

/** The members changed between the two, apart from what kind of entry it is. */
function changedIn(list: ListField, from: RowEntry, to: RowEntry): string[] {
  return Object.keys(list.members).filter(
    (name) =>
      (name !== "label" || list.identity === "label") &&
      from[name] !== to[name],
  );
}

function clash(
  list: ListField,
  before: RowEntry,
  row: RowEntry,
  google: RowEntry,
): boolean {
  const theirs = changedIn(list, before, google);
  return changedIn(list, before, row).some(
    (name) => theirs.includes(name) && row[name] !== google[name],
  );
}

// In the order of one side, with what only the other holds after the entry it
// follows there.
function weave(placed: readonly Placed[], order: "row" | "google"): Json[] {
  const other = order === "row" ? "google" : "row";
  const by = (side: "row" | "google") =>
    placed
      .filter((one) => one[side] !== undefined)
      .sort((a, b) => (a[side] ?? 0) - (b[side] ?? 0));
  const woven = by(order);
  let before: Placed | undefined;
  for (const one of by(other)) {
    if (one[order] === undefined)
      woven.splice(
        before === undefined ? 0 : woven.indexOf(before) + 1,
        0,
        one,
      );
    before = one;
  }
  return woven.map(({ raw }) => raw);
}
