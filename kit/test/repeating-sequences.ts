import { expect, it } from "vitest";
import { randomFrom } from "./random.js";
import { coreTask, type Row, type ScriptedServer } from "./scripted-server.js";

// `RANDOM_SEQUENCES` is how many to run, and `RANDOM_SEED` where to begin.
const count = Number(process.env["RANDOM_SEQUENCES"] ?? 8);
const first = Number(process.env["RANDOM_SEED"] ?? 1);

/** One item that repeats each day, or is due once, at a stand-in for a service, and its connector. */
export interface RepeatingItem {
  readonly marfa: ScriptedServer;
  readonly isOnce: boolean;
  readonly row: () => Row;
  /** The day that the row shows, on a type that has the date. */
  readonly dayOf: (row: Row) => string | undefined;
  /** The date as a person writes it on the row. */
  readonly dateOn: (day: string) => Record<string, unknown>;
  readonly there: () => {
    day: string;
    title: string;
    isOpen: boolean;
    repeats?: boolean;
  };
  readonly completeThere: () => void;
  readonly editThere: (change: { day: string } | { title: string }) => void;
  /** The days that the connector completed, in order. */
  readonly completed: () => readonly string[];
  readonly sends: () => number;
  readonly run: (losesAnswers: boolean) => Promise<number>;
  readonly close: () => Promise<void>;
  /** A daily repeat as a person writes it on the row, in words of its own for each number. */
  readonly repeat?: (nth: number) => Record<string, unknown>;
  /** The service's own bin. */
  readonly bin?: {
    readonly isGone: () => boolean;
    readonly bringBack: () => void;
    /** The next run's delete isn't answered, and with `isUnsent` never reaches the service. */
    readonly loseNext: (isUnsent: boolean) => void;
  };
}

/** What the sequences do beside completing, moving and renaming the item. */
export type Also = "sets another repeat" | "bins it and brings it back";

type Fault =
  | "a day completed that nobody completed in Marfa"
  | "a day completed other than the one completed in Marfa"
  | "a completion lost of an item that nobody changed at the service"
  | "a completion lost of an item that is due once"
  | "a completion not sent with no word"
  | "a day that a person set lost with no copy"
  | "two sides that never agree"
  | "a series that nobody ended"
  | "an item deleted that somebody brought back at the service"
  | "an item left that a person binned"
  | "a row out of the bin that nobody brought back"
  | "a row in the bin of an item that somebody brought back at the service"
  | "a run that failed";

const dayAt = (after: number): string =>
  new Date(Date.UTC(2026, 9, 5 + after)).toISOString().slice(0, 10);
export const firstDay = dayAt(0);
export const dayAfter = (day: string): string => {
  const next = new Date(`${day}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
};

/** Has the owner map the kind onto `core.task`, with these fields alone. */
export function mapOntoTask(
  marfa: ScriptedServer,
  kind: string,
  fields: readonly string[],
): void {
  marfa.store(coreTask);
  marfa.mapping.version += 1;
  marfa.mapping.kinds[kind] = {
    enabled: true,
    target_type: coreTask.id,
    fields: Object.fromEntries(fields.map((field) => [field, { from: field }])),
  };
  marfa.saveMapping();
}

interface Made {
  readonly day: string;
  // The item was completed or moved at the service, unseen in Marfa.
  isApart: boolean;
}

async function sequence(
  seed: number,
  make: () => Promise<RepeatingItem>,
  kind: string,
  also: Also | undefined,
): Promise<{ found: Fault[]; steps: string[] }> {
  const random = randomFrom(seed);
  const fails = seed % 2 === 0;
  const hasDate = also !== undefined || seed % 4 < 3;
  const completesAgain = seed % 4 === 2;
  const bins = also === undefined && seed % 8 > 5;
  const item = await make();
  const { marfa } = item;
  if (!hasDate) mapOntoTask(marfa, kind, ["title", "status"]);
  const found: Fault[] = [];
  const steps: string[] = [hasDate ? "with its date" : "without its date"];
  const say = (fault: Fault): void => {
    found.push(fault);
    steps.push(`  ${fault}`);
  };
  let completion: Made | undefined;
  let moved: (Made & { isTaken: boolean }) | undefined;
  let last: string | undefined;
  // The day that a person takes the row to be at.
  let seen = firstDay;
  // The day there when a run last read the item.
  let read = firstDay;
  let isApart = false;
  let fresh = 30;
  const freshDay = (): string => dayAt((fresh += 10));
  const setApart = (): void => {
    isApart = true;
    for (const one of [completion, moved]) if (one) one.isApart = true;
  };
  const shown = (): string => item.dayOf(item.row()) ?? seen;
  const hasCopyOf = (day: string): boolean =>
    marfa.rows.some(
      (one) =>
        marfa.tags.get(one.id)?.includes("conflicted-copy") === true &&
        item.dayOf(one) === day,
    );
  const namesLost = (): boolean =>
    Object.keys(marfa.problems.get(marfa.keySource) ?? {}).includes(
      `conflict-lost:${item.row().id}`,
    );
  const run = async (how: "well" | "unanswered" | "killed"): Promise<void> => {
    marfa.advance(60_000);
    const before = shown();
    const sends = item.sends();
    const already = item.completed().length;
    if (how === "killed")
      marfa.beforeAnswer = ({ method, path }) => {
        // A hold not let go keeps the next run from starting.
        if (path.endsWith("/hold") || item.sends() === sends) return;
        marfa.refuseWhere(`${method} ${path}`, () => true, 503, "unavailable");
      };
    const from = item.there().day;
    const code = await item.run(how === "unanswered");
    marfa.beforeAnswer = undefined;
    marfa.stopRefusing();
    const now = item.there();
    const row = item.row();
    const isOpen = row.properties["status"] !== "completed";
    steps.push(
      `run ${how}: ${String(code)}, ${String(item.sends() - sends)} sent; row ${isOpen ? "open" : "completed"} ${shown()} ${String(row.properties["title"])}; there ${now.isOpen ? "open" : "completed"} ${now.day} ${now.title}`,
    );
    if (code !== 0 && how !== "killed") say("a run that failed");
    const days = item.isOnce ? [] : item.completed().slice(already);
    for (const day of days) {
      steps.push(`  completed ${day}`);
      if (moved?.day === day) moved.isTaken = true;
      // A date set once its completion was sent is no completion of that date.
      if (completion === undefined || (completion.day === last && day !== last))
        say("a day completed that nobody completed in Marfa");
      else if (![completion.day, before].includes(day))
        say("a day completed other than the one completed in Marfa");
      completion = undefined;
      last = day;
    }
    if (moved?.day === now.day) moved.isTaken = true;
    if (completion !== undefined && isOpen) {
      // No step reopens it at the service.
      if (item.isOnce) say("a completion lost of an item that is due once");
      else if (
        completion.day !== last &&
        !(hasCopyOf(completion.day) && namesLost())
      ) {
        if (!completion.isApart)
          say(
            "a completion lost of an item that nobody changed at the service",
          );
        else if (
          code === 0 &&
          marfa.runs.at(-1)?.summary?.includes("was completed in Marfa") !==
            true
        )
          say("a completion not sent with no word");
      }
      completion = undefined;
    }
    // No run brings a row in the bin what the service has.
    if (code === 0 && row.state !== "trashed") {
      isApart = false;
      // A row that is open again after its completion went shows what comes next.
      seen = isOpen && item.completed().length > already ? now.day : from;
      read = from;
    }
  };
  const edit = (properties: Record<string, unknown>): void => {
    marfa.edit(item.row().id, properties);
  };
  const moveThere = (): void => {
    item.editThere({ day: freshDay() });
    setApart();
    steps.push(`service moves to ${item.there().day}`);
  };
  let repeats = 0;
  const setRepeat = (): void => {
    if (item.repeat === undefined) return;
    steps.push("Marfa sets its repeat");
    edit(item.repeat((repeats += 1)));
  };
  const binAndBringBack = async (): Promise<void> => {
    const { bin } = item;
    if (bin === undefined) return;
    const { id } = item.row();
    const how = (["answered", "unanswered", "unsent"] as const)[
      Math.floor(random() * 3)
    ];
    steps.push(`Marfa bins it, ${how ?? ""}`);
    marfa.trash(id);
    if (how !== "answered") bin.loseNext(how === "unsent");
    await run("well");
    const isBack = bin.isGone() && random() < 0.6;
    if (isBack) {
      marfa.advance(1_000);
      steps.push("service brings it back");
      bin.bringBack();
    }
    for (let runs = 0; runs < 2; runs += 1) {
      await run("well");
      const isBinned = item.row().state === "trashed";
      if (isBack && bin.isGone())
        say("an item deleted that somebody brought back at the service");
      else if (!isBack && !bin.isGone())
        say("an item left that a person binned");
      if (isBack && isBinned)
        say(
          "a row in the bin of an item that somebody brought back at the service",
        );
      else if (!isBack && !isBinned)
        say("a row out of the bin that nobody brought back");
    }
    if (item.row().state !== "trashed") return;
    marfa.advance(60_000);
    steps.push("Marfa restores it");
    marfa.restore(id);
    await run("well");
  };
  const act = async (at: number): Promise<void> => {
    if (also !== undefined && random() < 0.25) {
      if (also === "bins it and brings it back") await binAndBringBack();
      else setRepeat();
      return;
    }
    const isCompleted = item.row().properties["status"] === "completed";
    const chance = random();
    if (bins && chance < 0.12) {
      const complete = (): void => {
        if (item.row().properties["status"] === "completed") return;
        completion = { day: shown(), isApart };
        steps.push(`Marfa completes ${completion.day}`);
        edit({ status: "completed" });
        marfa.advance(60_000);
      };
      const { id } = item.row();
      if (item.isOnce && random() < 0.5) moveThere();
      if (random() < 0.3) complete();
      steps.push("Marfa bins it");
      marfa.trash(id);
      const isUnsure = fails && random() < 0.4;
      await run(isUnsure ? "unanswered" : "well");
      if (isUnsure) await run("well");
      marfa.advance(60_000);
      steps.push("Marfa restores it");
      marfa.restore(id);
      marfa.advance(60_000);
      if (random() < 0.3) complete();
      await run("well");
    } else if (chance < 0.22) {
      if (isCompleted) {
        if (!completesAgain) return;
        steps.push("Marfa reopens");
        edit({ status: "not_started" });
        marfa.advance(1_000);
      }
      completion = { day: shown(), isApart };
      steps.push(`Marfa completes ${completion.day}`);
      edit({ status: "completed" });
    } else if (chance < 0.27) {
      if (!isCompleted) return;
      completion = undefined;
      steps.push("Marfa reopens");
      edit({ status: "not_started" });
    } else if (chance < 0.38) {
      if (!hasDate) return;
      moved = { day: freshDay(), isApart, isTaken: false };
      steps.push(`Marfa moves to ${moved.day}`);
      edit(item.dateOn(moved.day));
    } else if (chance < 0.45) {
      steps.push(`Marfa renames ${String(at)}`);
      edit({ title: `Marfa ${String(at)}` });
    } else if (chance < 0.53) {
      item.completeThere();
      setApart();
      steps.push(`service completes, now ${item.there().day}`);
    } else if (chance < 0.58) {
      moveThere();
    } else if (chance < 0.63) {
      item.editThere({ title: `service ${String(at)}` });
      // A service that keeps one time for the whole item then has its next day as changed now.
      if (item.there().day !== read) setApart();
      steps.push(`service renames ${String(at)}`);
    } else if (fails && random() < 0.4) {
      await run(random() < 0.5 ? "unanswered" : "killed");
    } else await run("well");
  };
  try {
    await item.run(false);
    for (let at = 0; at < 14; at += 1) {
      marfa.advance(60_000);
      await act(at);
    }
    for (let runs = 0; runs < 3; runs += 1) await run("well");
    const row = item.row();
    const there = item.there();
    if (
      (row.properties["status"] === "completed") === there.isOpen ||
      (hasDate && item.dayOf(row) !== there.day) ||
      row.properties["title"] !== there.title
    )
      say("two sides that never agree");
    if (there.repeats === false) say("a series that nobody ended");
    if (moved !== undefined && !moved.isTaken && !hasCopyOf(moved.day))
      say("a day that a person set lost with no copy");
  } finally {
    await item.close();
  }
  return { found, steps };
}

export function runsRandomSequences(
  kind: string,
  make: () => Promise<RepeatingItem>,
  also?: Also,
): void {
  it(
    `completes each day once, and loses none, over ${String(count)} random sequences${also === undefined ? "" : ` where a person ${also}`} from ${String(first)}`,
    { timeout: 60_000 + count * 3_000 },
    async () => {
      const seeds: Partial<Record<Fault, number[]>> = {};
      let example = "";
      for (let seed = first; seed < first + count; seed += 1) {
        const { found, steps } = await sequence(seed, make, kind, also);
        if (found.length > 0 && example === "")
          example = [`seed ${String(seed)}`, ...steps].join("\n");
        for (const fault of new Set(found)) (seeds[fault] ??= []).push(seed);
      }
      expect(seeds, example).toEqual({});
    },
  );
}
