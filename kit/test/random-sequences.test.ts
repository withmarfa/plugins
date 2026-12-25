import { expect, it } from "vitest";
import type { Change, Entry, TypeDefinition } from "../src/define.js";
import { Unreachable } from "../src/rows.js";
import {
  Harness,
  linkedType,
  testFields,
  testType,
  vendor,
  type Vendor,
} from "./harness.js";
import type { Row } from "./scripted-server.js";

// `RANDOM_SEQUENCES` is how many to run, and `RANDOM_SEED` where to begin.
const count = Number(process.env["RANDOM_SEQUENCES"] ?? 0);
const first = Number(process.env["RANDOM_SEED"] ?? Date.now() % 1_000_000);

const faults = [
  "a value sent that no one typed",
  "a person's edit lost to an older value",
  "the service's change lost to an older value",
  "a condition that names an edit no one made",
  "two sides that never agree",
  "a tag or favorite sent that no one changed",
  "a person's tag or favorite lost",
  "the service's tag or favorite lost",
  "tags or a favorite that never agree",
  "a run with no fault that fails",
  "an edit not sent that nothing names",
  "an edit never sent that was replaced with no word",
  // The service told of its value once, as an edit in Marfa was the later one.
  "two sides that differ since a conflict was undone before it was sent",
  // The two sides agreed nothing yet, so the service's values stand.
  "a change lost on an item whose create was cut off",
  // Said by a run that stopped before its report.
  "a person's edit lost in a conflict with no word",
  "the service's change lost in a conflict with no word",
] as const;
type Fault = (typeof faults)[number];
const allowed: readonly Fault[] = faults.slice(-4);

const fields = ["title", "note", "link", "status"] as const;
const words = ["open", "started", "done"] as const;
const tagNames = ["a", "b", "c"] as const;
const favorite = "favorite";
type Side = "marfa" | "service";
type Value = string | boolean;

const other = "my.entry";
const statusOf = (...values: [string, string][]) => ({
  type: "status" as const,
  status_values: values.map(([value, group]) => ({ value, group })),
});
const kindType: TypeDefinition = {
  ...linkedType,
  fields: {
    ...linkedType.fields,
    status: statusOf(
      ["open", "not_started"],
      ["started", "in_progress"],
      ["done", "completed"],
    ) as never,
  },
};
// The other type's word where the kind says "started".
const doing = "doing";

function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

// A change that a person made on one side, over what that side then held.
interface Made {
  readonly side: Side;
  readonly value: Value;
  readonly at: number;
  // Not one from the other side that no run is known to have carried here: this
  // may have been made over it or beside it, and nothing says which.
  readonly over: Made | undefined;
  // What it was made over, though no run may know it.
  readonly beneath: Made | undefined;
  readonly before: Value;
  // The other side has held it.
  reached: boolean;
  // A run that ended well was told, or read, that the service took it.
  known: boolean;
}

// One field, tag or favorite of one item, as each side holds it.
class Unit {
  private here: Record<Side, { value: Value; from: Made | undefined }>;
  private made: Made[] = [];
  // Sent over a change that no run has read, which only the connector's own
  // check at the service can prevent.
  raced = false;
  private read = 0;
  private answered = true;
  // The service's change that a run last sent something else over, with none in
  // Marfa to send.
  private replaced: Made | undefined;
  // Set on both sides as a run read it, though one was undone since.
  disputed = false;
  // What a person set that no run is to send, until one side changes it.
  aside: Value | undefined;
  // Each of those, since setting one again over an unsent edit changes nothing.
  readonly asides = new Set<Value>();
  // Set back to what the service last said while the kind was off, so no change, or
  // set during its first run on again, which may have agreed the row as it stood.
  unmade: Value | undefined;
  // Each value ever sent with no answer, or by a run that was cut off.
  readonly lost = new Set<Value>();
  // As the service last stated it, or none since it was sent with no answer.
  private heard: Value | undefined;
  // When a person last set it in Marfa, though it was undone since.
  setAt = 0;
  // Sent with no answer, by when, until a run that ended well read the service.
  // Its user setting one of them can't be told from the answer.
  private readonly unanswered = new Map<Value, number>();
  // Read, and not known to be written in Marfa, since the run stopped. A person
  // setting one of them can't be told from that write.
  private readonly unwritten = new Set<Value>();

  constructor(
    readonly name: string,
    value: Value,
  ) {
    this.heard = value;
    this.here = {
      marfa: { value, from: undefined },
      service: { value, from: undefined },
    };
  }

  // An entry or an answer states it.
  stated(at: number, begins: boolean): Value {
    this.read = at;
    this.answered = true;
    this.disputed ||= this.contested();
    this.unwritten.add(this.here.service.value);
    const { value } = this.here.service;
    // News since the kind was turned on is carried whatever was agreed before.
    if (
      !isField(this.name) &&
      !begins &&
      this.heard !== undefined &&
      this.heard !== value
    ) {
      this.aside = undefined;
      this.asides.clear();
    }
    this.heard = value;
    if (isField(this.name) && this.aside === value) this.aside = undefined;
    return value;
  }

  value(side: Side): Value {
    return this.here[side].value;
  }

  last(side: Side): Made | undefined {
    return this.changes().findLast((one) => one.side === side);
  }

  wasSet(side: Side, value: Value): boolean {
    return this.typed.has(`${side} ${String(value)}`);
  }
  private readonly typed = new Set<string>();

  set(side: Side, value: Value, at: number): void {
    const { from } = this.here[side];
    const one: Made = {
      side,
      value,
      at,
      over:
        side === "service" && from?.side === "marfa" && !from.known
          ? undefined
          : from,
      beneath: from,
      before: this.here[side].value,
      reached: false,
      known: false,
    };
    this.raced ||= (side === "service" ? this.unanswered : this.unwritten).has(
      value,
    );
    this.typed.add(`${side} ${String(value)}`);
    if (side === "marfa") this.setAt = at;
    this.made.push(one);
    this.here[side] = { value, from: one };
  }

  before(side: Side): Value | undefined {
    return this.made.findLast((one) => one.side === side)?.before;
  }

  // One undone before the other side heard of it changed nothing.
  private changes(): Made[] {
    return this.made.filter((one) => {
      let first = one;
      const undone = new Set<Made>();
      for (;;) {
        undone.add(first);
        if (first.over?.side !== one.side || first.over.reached) break;
        first = first.over;
      }
      const last = this.made.findLast(
        (other) =>
          undone.has(other) ||
          (other.side === one.side &&
            [...undone].some((earlier) => follows(other, earlier))),
      );
      return (
        last?.value !== first.before ||
        [...undone, last].some(({ reached }) => reached)
      );
    });
  }

  unheard(value: Value, at: number): void {
    this.unanswered.set(value, at);
    this.lost.add(value);
  }

  sent(value: Value, answered: boolean): void {
    this.answered = answered;
    this.heard = answered ? value : undefined;
    const theirs = this.last("service");
    // One that the service's user set to the very value is taken for this.
    if (
      theirs !== undefined &&
      (theirs.at > this.read || theirs.value === value)
    )
      this.raced = true;
    if (theirs?.value !== value && this.last("marfa") === undefined)
      this.replaced = theirs;
    const mine = this.made.findLast(
      (one) => one.side === "marfa" && one.value === value,
    );
    if (mine !== undefined) mine.reached = true;
    this.carried("service", value);
  }

  // A change of the service's is gone though none in Marfa stood against it.
  lostToNothing(): boolean {
    const { replaced } = this;
    return (
      replaced !== undefined &&
      replaced === this.last("service") &&
      replaced.value !== this.here.service.value &&
      !this.made.some(({ side, at }) => side === "marfa" && at > replaced.at)
    );
  }

  // The connector wrote this on one side.
  carried(side: Side, value: Value): void {
    if (this.here[side].value === value) return;
    const from = this.made.findLast((one) => one.value === value);
    if (from !== undefined && from.side !== side) from.reached = true;
    this.here[side] = { value, from };
  }

  // The run ended well, so what it carried here is agreed. It read the service
  // then, unless a change to the item still waits in the journal.
  ended(read: number | undefined): void {
    this.unwritten.clear();
    for (const [value, at] of this.unanswered)
      if (read !== undefined && at < read) this.unanswered.delete(value);
    const { marfa, service } = this.here;
    if (service.from?.side === "marfa" && this.answered)
      service.from.known = true;
    // Set alike on both sides, it is agreed, and what follows is over both.
    const alike = this.changes().findLast((one) =>
      [marfa.from, service.from].includes(one),
    );
    if (
      read !== undefined &&
      marfa.value === service.value &&
      alike !== undefined
    ) {
      for (const { from } of [marfa, service])
        if (from !== undefined) from.reached = true;
      marfa.from = service.from = alike;
    }
  }

  contested(): boolean {
    const changes = this.changes();
    return changes.some((one) =>
      changes.some(
        (other) =>
          one.side !== other.side &&
          !follows(one, other) &&
          !follows(other, one),
      ),
    );
  }

  // What the two sides should hold: the one value, or either of two that were
  // set apart.
  wanted(): readonly Made[] {
    const [mine, theirs] = [this.last("marfa"), this.last("service")];
    if (mine === undefined || theirs === undefined)
      return [mine ?? theirs].filter((one) => one !== undefined);
    if (follows(mine, theirs)) return [mine];
    if (follows(theirs, mine)) return [theirs];
    return [mine, theirs];
  }

  // No run may be known to have carried it, as no run is to say it did.
  turnedOff(): void {
    const { value } = this.here.marfa;
    if (this.lost.has(value)) this.asides.add(value);
  }

  // Whether the last of it was written in Marfa can't be told once its rows are
  // of a type that the log is no longer read of.
  mapped(): void {
    this.disputed ||= this.unwritten.size > 0;
  }

  // What a person set and no run has carried is agreed as it stands.
  setAside(): void {
    const last = this.made.findLast(({ side }) => side === "marfa");
    const { value } = this.here.marfa;
    if (last?.value !== value || last.reached) return;
    if (value === this.heard) {
      this.unmade = value;
      return;
    }
    this.aside = value;
    this.asides.add(value);
  }

  settle(): void {
    this.made = [];
    this.replaced = undefined;
    this.raced = false;
    this.disputed = false;
    this.unmade = undefined;
    this.here.marfa.from = undefined;
    this.here.service.from = undefined;
  }
}

function follows(
  one: Made,
  other: Made,
  by: "over" | "beneath" = "over",
): boolean {
  for (let last = one[by]; last !== undefined; last = last[by])
    if (last === other) return true;
  return false;
}

interface Thing {
  readonly id: string;
  readonly units: Map<string, Unit>;
  changed: number;
  // No run that read it has ended well.
  fresh: boolean;
  // Changed in Marfa while it was, or tagged on either side.
  early: boolean;
}

function unitOf({ id, units }: Thing, name: string): Unit {
  const unit = units.get(name);
  if (unit === undefined) throw new Error(`${id} holds no ${name}`);
  return unit;
}

class Sequence {
  readonly steps: string[] = [];
  readonly found: [Fault, string][] = [];
  private readonly random: () => number;
  private readonly things = new Map<string, Thing>();
  private readonly held: Vendor = vendor();
  private readonly timed: boolean;
  private readonly answers: "whole" | "none";
  // Hands over only what changed since the last run that ended well.
  private readonly delta: boolean;
  // Takes the note from a few words, as a status does.
  private readonly repeats: boolean;
  private since = 0;
  private read = 0;
  // Handed over with a field left out, so read again whatever changed.
  private again = new Set<string>();
  private left = new Set<string>();
  private made = 0;
  private failing: "before" | "after" | "killed" | "limited" | undefined;
  private missed = false;
  private down = false;
  private faulty = false;
  // What a run sent and got no answer to, or had yet to send as it was limited.
  private untaken: { id: string; name: string; value: Value }[] = [];
  private words = new Set<string>();
  private saidLast: Readonly<Record<string, string>> = {};
  // What a run may have saved as sent, since it saves all that it is to send.
  private saved: { readonly unit: Unit; readonly value: Value }[] = [];
  private began = 0;
  // A run did since what both sides hold was last checked.
  private stopped = false;
  // What the last run named as not sent, and what runs said was replaced.
  private naming = new Set<string>();
  private replaced = new Set<string>();
  // How many lines the runs before logged.
  private logged = 0;
  // Turns the kind off and on, maps it onto another type and back, and moves the
  // field that keeps the note there.
  private readonly remaps: boolean;
  private on = true;
  // Restored since the last run that ended well: a restore made as the kind is
  // turned off isn't sent, so the service has nothing to state the item for.
  private restored = false;
  // The run under way is the first with the kind on again: an edit that it finds
  // as it settles the rows stays unsent, and one made later is sent.
  private begins = false;
  private onto: string = testType.id;
  private notePlace = "note";
  // Where the last run that ended well keeps the note of a row on that type.
  private noteAt = "note";
  // Edits of the note that the mapping left where they were made.
  private readonly strays = new Map<
    Thing,
    { readonly place: string; readonly value: Value }
  >();
  // What the kit wrote of the kind in the last run that ended well, and in this.
  private written = "";
  private writes = "";

  private constructor(
    private readonly harness: Harness,
    seed: number,
  ) {
    this.random = randomFrom(seed);
    this.timed = this.chance(0.6);
    this.answers = this.chance(0.7) ? "whole" : "none";
    this.delta = this.chance(0.5);
    this.repeats = this.chance(0.5);
    this.remaps = this.chance(0.5);
    if (this.remaps) {
      this.held.kindType = kindType;
      this.held.kindFields = [...testFields, "status"];
      harness.server.types.set(testType.id, { ...kindType });
      harness.server.installType({
        id: other,
        fields: {
          title: { type: "string" },
          note: { type: "string" },
          summary: { type: "string" },
          link: { type: "url" },
          status: statusOf(
            ["open", "not_started"],
            [doing, "in_progress"],
            ["done", "completed"],
          ),
        },
      });
    }
    this.held.journaled = this.chance(0.5);
    this.held.tagKind = { tags: true, favorite: true };
    this.held.duringChange = () => {
      if (this.chance(0.15)) this.edit(this.pick(["marfa", "service"]));
    };
    const compares = this.chance(0.5);
    if (compares)
      this.held.now = ({ item, changed }) => {
        const one = this.things.get(String(item.properties["vendor_id"]));
        return one && changed.size > 0 ? this.entry(one, changed) : undefined;
      };
    this.held.answer = (change) => this.take(change);
    this.held.twoWayRead = async (context) => {
      this.read = this.now();
      this.left = new Set();
      this.writes = JSON.stringify(context.written(testType.id));
      const whole = !this.delta || this.writes !== this.written;
      await context.upsert(
        testType.id,
        [...this.things.values()]
          .filter(
            ({ id, changed }) =>
              whole || changed > this.since || this.again.has(id),
          )
          .map((one) => this.entry(one)),
      );
    };
    this.steps.push(
      `seed ${String(seed)}: ${this.timed ? "timed" : "untimed"}, answers ${this.answers}, ${this.held.journaled ? "journaled" : "direct"}${this.delta ? ", reads what changed" : ""}${this.repeats ? ", repeats words" : ""}${compares ? ", compared before each write" : ""}${this.remaps ? ", mapped anew" : ""}`,
    );
  }

  static async run(seed: number): Promise<Sequence> {
    const harness = await Harness.create();
    const one = new Sequence(harness, seed);
    try {
      await one.play();
    } finally {
      await harness.close();
    }
    return one;
  }

  private chance(of: number): boolean {
    return this.random() < of;
  }

  private pick<T>(from: readonly T[]): T {
    return from[Math.floor(this.random() * from.length)] as T;
  }

  // The service's clock is Marfa's.
  private now(): number {
    const { server } = this.harness;
    server.advance(1000);
    return server.time;
  }

  // The whole item, or all but a field that could not be read this time, which
  // the row then holds from an earlier one. Of one read to compare some fields,
  // the kit takes nothing else.
  private entry(one: Thing, compared?: ReadonlySet<string>): Entry {
    const at = this.now();
    const keeps =
      compared === undefined && this.chance(0.15) && this.faulty && !one.fresh;
    const kept = keeps ? [this.pick(this.fields)] : [];
    if (keeps) this.left.add(one.id);
    const value = (name: string) => {
      const unit = one.units.get(name);
      return this.on && (compared === undefined || compared.has(name))
        ? unit?.stated(at, this.begins)
        : unit?.value("service");
    };
    const note = this.on && value("note");
    if (note !== false && this.strays.get(one)?.value === note)
      this.strays.delete(one);
    return {
      source_id: one.id,
      properties: {
        ...Object.fromEntries(
          this.fields
            .filter((name) => !kept.includes(name))
            .map((name) => [name, value(name)]),
        ),
        vendor_id: one.id,
      },
      ...(kept.length > 0 && { keep: kept }),
      tags: tagNames.filter((name) => value(name) === true),
      favorite: value(favorite) === true,
      ...(this.timed && { changed_at: new Date(one.changed).toISOString() }),
    };
  }

  private get fields(): (typeof fields)[number][] {
    return fields.filter((name) => this.remaps || name !== "status");
  }

  private placeOn(row: Row, name: string): string {
    return name === "note" && row.type === other ? this.noteAt : name;
  }

  // As the kind reads it, or none until a run fills its new place.
  private shown(row: Row, name: string): Value | undefined {
    const value = row.properties[this.placeOn(row, name)];
    return value === doing
      ? "started"
      : typeof value === "string"
        ? value
        : undefined;
  }

  private sourceOf(id: string): string {
    return this.harness.server.byId(id).source_id ?? "";
  }

  private row(id: string) {
    return this.harness.server.rows.find(({ source_id }) => source_id === id);
  }

  // What the connector wrote in Marfa since this last looked.
  private look(): void {
    for (const one of this.things.values()) {
      const row = this.row(one.id);
      if (row === undefined) continue;
      const tags = this.harness.server.tags.get(row.id) ?? [];
      for (const [name, unit] of one.units) {
        const value = isField(name)
          ? this.shown(row, name)
          : tags.includes(name);
        if (value !== undefined) unit.carried("marfa", value);
      }
    }
  }

  private edit(
    side: Side,
    named?: { id: string; name: string },
    given?: Value,
  ): void {
    const one =
      named === undefined
        ? this.pick([...this.things.values()])
        : this.things.get(named.id);
    const row = one && this.row(one.id);
    if (one === undefined || row === undefined) return;
    if (side === "marfa" && row.state !== "active") return;
    this.look();
    const name =
      named?.name ??
      this.pick([...this.fields, ...this.fields, ...tagNames, favorite]);
    if (side === "marfa" && name === "note" && this.noteAt !== this.notePlace)
      return;
    // Nor may a person give it one that keeps a rewrite waiting.
    if (
      side === "marfa" &&
      name === "status" &&
      this.harness.server.mapping.rewrites.length > 0
    )
      return;
    const unit = unitOf(one, name);
    const now = unit.value(side);
    const before = unit.before(side);
    const undo = before !== undefined && before !== now && this.chance(0.3);
    this.made += 1;
    if (given === now) return;
    const value =
      given ??
      (!isField(name)
        ? now !== true
        : undo
          ? before
          : name === "link"
            ? `https://${side}.example/${String(this.made)}`
            : name === "status" || (name === "note" && this.repeats)
              ? this.pick(words.filter((word) => word !== now))
              : `${side} ${String(this.made)}`);
    unit.set(side, value, this.now());
    if (side === "marfa") {
      unit.aside = undefined;
      const inexact = name === "status" && value === "started";
      if (!this.on || (inexact && this.onto === other)) unit.setAside();
      if (this.begins) unit.asides.add((unit.unmade = value));
      if ((this.begins || !this.on) && !isField(name))
        unit.asides.add((unit.aside = value));
      // Set where no run had filled the place, beside the service's own.
      if (name === "note" && this.shown(row, name) === undefined)
        unit.disputed = true;
    }
    one.early ||= one.fresh && (side === "marfa" || !isField(name));
    if (side === "service") one.changed = this.now();
    else if (isField(name))
      this.harness.server.edit(row.id, {
        [this.placeOn(row, name)]:
          name === "status" && value === "started" && row.type === other
            ? doing
            : value,
      });
    else {
      const tags = this.harness.server.tags.get(row.id) ?? [];
      this.harness.server.setTags(
        row.id,
        value === true ? [...tags, name] : tags.filter((tag) => tag !== name),
      );
    }
    this.steps.push(`${side} sets ${name} of ${one.id} to ${String(value)}`);
  }

  // Turns the kind off or on, or maps it anew, but for a mapping that leaves rows
  // on a type it no longer names, where nothing of theirs is carried.
  private remap(): void {
    const { mapping } = this.harness.server;
    if (
      this.on &&
      (mapping.rewrites.length > 0 || this.noteAt !== this.notePlace)
    )
      return;
    const active = [...this.things.keys()].every(
      (id) => (this.row(id)?.state ?? "active") === "active",
    );
    // A rewrite never erases a word that its type lacks, so it would wait.
    const movable =
      active &&
      [...this.things.values()].every((one) => {
        const status = unitOf(one, "status");
        return (
          status.aside === undefined &&
          (status.value("marfa") !== "started" ||
            !status.wasSet("marfa", "started"))
        );
      });
    const way = !this.on
      ? "on"
      : this.pick([
          ...(active && !this.restored ? ["off"] : []),
          ...(this.onto === other
            ? ["to another field", ...(movable ? ["back"] : [])]
            : ["onto another type", ...(movable ? ["with its rows"] : [])]),
        ]);
    this.look();
    for (const one of this.things.values()) {
      const row = this.row(one.id);
      const note = unitOf(one, "note");
      for (const unit of one.units.values()) {
        unit.mapped();
        if (way === "off") unit.turnedOff();
      }
      if (way === "off")
        for (const [name, unit] of one.units)
          if (isField(name)) unit.setAside();
          else if (unit.value("marfa") !== unit.value("service"))
            unit.asides.add((unit.aside = unit.value("marfa")));
      if (way === "back" || way === "with its rows") this.strays.delete(one);
      if (way.endsWith("type") || way.endsWith("rows")) {
        const status = unitOf(one, "status");
        if (status.value("marfa") === "started") status.setAside();
      }
      if (way !== "to another field" || row?.type !== other) continue;
      note.setAside();
      if (note.aside !== undefined)
        this.strays.set(one, { place: this.noteAt, value: note.aside });
      note.aside = undefined;
      note.settle();
    }
    if (way === "on" || way === "off") this.on = this.begins = way === "on";
    else if (way === "to another field")
      this.notePlace = this.notePlace === "note" ? "summary" : "note";
    else this.onto = way === "back" ? testType.id : other;
    if (this.onto !== other) this.notePlace = "note";
    mapping.version += 1;
    mapping.kinds["entry"] = {
      enabled: this.on,
      target_type: this.onto,
      ...(this.onto === other && {
        fields: {
          title: { from: "title" },
          [this.notePlace]: { from: "note" },
          link: { from: "link" },
          status: { from: "status" },
        },
      }),
    };
    if (way === "back" || way === "with its rows")
      mapping.rewrites = [
        {
          number: mapping.version,
          version: mapping.version,
          kinds: ["entry"],
          requested_at: new Date(this.now()).toISOString(),
        },
      ];
    this.harness.server.saveMapping();
    this.steps.push(`the owner maps the kind ${way}`);
  }

  // Trashes an item in Marfa, or restores one, which the service only closes. The
  // journaling stand-in answers a remake of what the service still holds as made,
  // so it is given none.
  private move(): void {
    const row = this.row(this.pick([...this.things.keys()]));
    if (row === undefined || !this.on) return;
    // One in the bin is left on the type that the rewrite was to move it from.
    if (this.harness.server.mapping.rewrites.length > 0) return;
    const trash = row.state === "active";
    if (!trash && this.held.journaled === true) return;
    if (trash) this.harness.server.trash(row.id);
    else this.harness.server.restore(row.id);
    this.restored ||= !trash;
    const one = this.things.get(row.source_id ?? "");
    if (one !== undefined) one.early ||= one.fresh;
    this.steps.push(
      `marfa ${trash ? "trashes" : "restores"} ${String(row.source_id)}`,
    );
  }

  private take(change: Change): Entry | undefined {
    const one = this.things.get(String(change.item.properties["vendor_id"]));
    if (one === undefined) return undefined;
    this.look();
    const { failing } = this;
    this.failing = undefined;
    this.missed = failing === "before" || failing === "limited";
    const sent: [string, Value][] = [
      ...[...change.changed].map((name): [string, Value] => [
        name,
        String(change.item.properties[name]),
      ]),
      ...(change.tags?.added ?? []).map((name): [string, Value] => [
        name,
        true,
      ]),
      ...(change.tags?.removed ?? []).map((name): [string, Value] => [
        name,
        false,
      ]),
      ...(change.favorite === undefined
        ? []
        : [[favorite, change.favorite] as [string, Value]]),
    ];
    this.steps.push(
      `  sent ${change.kind} ${one.id}: ${sent.map(([name, value]) => `${name}=${String(value)}`).join(", ")}${failing === undefined ? "" : `, fails ${failing}`}`,
    );
    for (const [name, value] of sent)
      this.saved.push({ unit: unitOf(one, name), value });
    for (const { units } of this.things.values())
      for (const unit of units.values())
        if (unit.value("marfa") !== unit.value("service"))
          this.saved.push({ unit, value: unit.value("marfa") });
    if (failing === "limited")
      throw new Unreachable("limited", {
        requestNotApplied: true,
        retryAt: new Date(
          this.harness.clock.now().getTime() + 1000,
        ).toISOString(),
      });
    if (failing !== undefined)
      for (const [name, value] of sent)
        unitOf(one, name).unheard(value, this.now());
    if (failing === "before") throw new Unreachable("not sent");
    for (const [name, value] of sent) {
      const unit = unitOf(one, name);
      // Over a write that raced it, the service gets its own value back.
      if (
        !unit.wasSet("marfa", value) &&
        !(unit.raced && unit.last("service")?.value === value)
      )
        this.find(
          one,
          isField(name)
            ? "a value sent that no one typed"
            : "a tag or favorite sent that no one changed",
          `${name}: ${String(value)}`,
        );
      unit.sent(value, failing === undefined);
    }
    // It closes or opens one as well.
    if (sent.length > 0 || change.kind !== "updated") one.changed = this.now();
    if (failing !== undefined)
      this.untaken.push(
        ...sent.map(([name, value]) => ({ id: one.id, name, value })),
      );
    if (failing === "killed") this.down = true;
    if (failing === "after") throw new Unreachable("no answer");
    return this.answers === "whole" ? this.entry(one) : undefined;
  }

  private async sync(faulty: boolean): Promise<void> {
    const { server } = this.harness;
    this.faulty = faulty;
    let left = Infinity;
    if (faulty && this.chance(0.5)) left = Math.floor(this.random() * 24);
    if (faulty && this.chance(0.4))
      this.failing = this.pick(["before", "after", "killed", "limited"]);
    this.steps.push(
      `run${left === Infinity ? "" : `, cut off after ${String(left)} requests`}`,
    );
    this.down = false;
    this.began = this.now();
    this.saved = [];
    server.beforeAnswer = ({ method, path }) => {
      // A hold not let go keeps the next run from starting.
      if (path.endsWith("/hold")) return;
      if (left === 0) this.down = true;
      left -= 1;
      if (this.down)
        server.refuseWhere(`${method} ${path}`, () => true, 503, "unavailable");
      else if (faulty && this.chance(0.01)) this.edit("marfa");
    };
    this.begins &&= this.on;
    this.logged = this.harness.lines.length;
    const code = await this.harness.twoWay(this.held);
    this.stopped ||= code !== 0;
    if (code === 0) this.begins = this.restored = false;
    else
      for (const { unit, value } of this.saved) unit.unheard(value, this.now());
    server.beforeAnswer = undefined;
    server.stopRefusing();
    this.failing = undefined;
    if (code === 0 && this.on && server.mapping.rewrites.length === 0)
      this.noteAt = this.notePlace;
    this.look();
    if (this.missed)
      for (const { id, units } of this.things.values())
        for (const [name, unit] of units)
          if (unit.value("marfa") !== unit.value("service"))
            this.untaken.push({ id, name, value: unit.value("marfa") });
    this.missed = false;
    this.harness.clock.advance(60_000);
    if (code === 0) {
      const waiting = JSON.stringify(this.harness.kept()["outbound"] ?? []);
      for (const one of this.things.values()) {
        one.fresh &&= !this.on;
        const waits = waiting.includes(JSON.stringify(one.id));
        for (const unit of one.units.values())
          unit.ended(waits ? undefined : this.read);
      }
      this.since = this.read;
      this.again = this.left;
      this.written = this.writes;
    } else for (const id of this.left) this.again.add(id);
    if (!faulty && code !== 0)
      this.found.push([
        "a run with no fault that fails",
        this.harness.lines.slice(-3).join("; "),
      ]);
    this.said(code === 0);
  }

  private find(one: Thing, fault: Fault, what: string): void {
    this.found.push([
      one.early ? "a change lost on an item whose create was cut off" : fault,
      `${one.id} ${what}`,
    ]);
  }

  // Of what stands unsent, only what a run names now counts.
  private saidUnsent(ended: boolean): void {
    this.naming = new Set();
    for (const line of this.harness.lines.slice(this.logged)) {
      const [, id] =
        /the vendor's change to status on (\S+) replaces/.exec(line) ?? [];
      if (id === undefined) continue;
      this.replaced.add(`${this.sourceOf(id)} status`);
      this.steps.push(`  logs ${line}`);
    }
    for (const [key, message] of Object.entries(this.harness.problems())) {
      this.steps.push(`  says ${key}: ${message}`);
      // It names three and counts the rest.
      if (key.startsWith("mapping-status-back:") && message.includes(" more)"))
        for (const { id } of this.things.values())
          this.naming.add(`${id} status`);
      for (const one of this.things.values()) {
        const id = this.row(one.id)?.id;
        if (id === undefined || !message.includes(id)) continue;
        if (key.startsWith("replaced:")) this.replaced.add(`${one.id} note`);
        if (key.startsWith("mapping-status-back:"))
          this.naming.add(`${one.id} status`);
        if (!/^edits?-left/.test(key)) continue;
        for (const [, named = ""] of message.matchAll(
          new RegExp(`([a-z]+(?:, [a-z]+)*) on ${id}`, "g"),
        ))
          for (const field of named.split(", ")) {
            this.naming.add(`${one.id} ${field}`);
            const unit = unitOf(one, field);
            if (
              ended &&
              unit.value("marfa") === unit.value("service") &&
              one.changed <= this.read &&
              unit.setAt <= this.began &&
              !this.left.has(one.id) &&
              !this.strays.has(one) &&
              // One sent with no answer before the mapping moved it.
              (field !== "note" || unit.lost.size === 0)
            )
              this.find(
                one,
                "a condition that names an edit no one made",
                `${key} of ${field}`,
              );
          }
      }
    }
  }

  private said(ended: boolean): void {
    this.saidUnsent(ended);
    for (const [key, message] of Object.entries(this.harness.problems())) {
      const [name, id] = key.split(":");
      if (name === undefined || !/^(conflict-|put-back)/.test(name)) continue;
      const one = this.things.get(this.sourceOf(id ?? ""));
      if (one === undefined) continue;
      for (const field of fields) {
        if (!new RegExp(`\\b${field}\\b`).test(message.split(" on ")[0] ?? ""))
          continue;
        this.words.add(`${one.id} ${field}`);
        if (name === "conflict-lost") this.replaced.add(`${one.id} ${field}`);
        const unit = one.units.get(field);
        if (
          ended &&
          name === "conflict-lost" &&
          unit?.aside !== undefined &&
          unit.value("marfa") === unit.aside &&
          unit.setAt <= this.began
        )
          this.find(
            one,
            "a condition that names an edit no one made",
            `${name} of ${field}, which still stands`,
          );
        // Kept by a run that failed, or of an edit no run sent.
        if (
          unit?.aside !== undefined ||
          (!ended && this.saidLast[key] === message) ||
          (name !== "put-back" && (unit?.asides.size ?? 0) > 0) ||
          // Undone while the run went on, which had read it before.
          (unit?.setAt ?? 0) > this.began
        )
          continue;
        if (unit?.disputed !== true && unit?.contested() !== true)
          this.find(
            one,
            "a condition that names an edit no one made",
            `${name} of ${field}`,
          );
      }
    }
    this.saidLast = this.harness.problems();
  }

  // An edit that no run sends is named while it stands, and said to be replaced.
  private unsent(one: Thing, name: string, aside: Value, held: unknown): void {
    const key = `${one.id} ${name}`;
    const there = unitOf(one, name).value("service");
    if (held === aside) {
      if (held !== there && !this.naming.has(key))
        this.find(
          one,
          "an edit not sent that nothing names",
          `${name}: ${String(held)} here, ${String(there)} there`,
        );
    } else if (
      aside !== there &&
      !this.replaced.has(key) &&
      // One sent with no answer before it may be all that the service replaced.
      unitOf(one, name).lost.size === 0
    )
      this.find(
        one,
        this.stopped
          ? "a person's edit lost in a conflict with no word"
          : "an edit never sent that was replaced with no word",
        `${name}: ${String(aside)}, now ${String(held)}`,
      );
  }

  // What each side holds once three runs met no fault.
  private settled(): void {
    for (const [one, { place, value }] of this.strays) {
      const row = this.row(one.id);
      if (row?.state !== "active") continue;
      this.unsent(one, "note", value, row.properties[place]);
      if (row.properties[place] !== value) this.strays.delete(one);
    }
    for (const one of this.things.values()) {
      const row = this.row(one.id);
      if (row?.state !== "active") continue;
      for (const [name, unit] of one.units) {
        const key = `${one.id} ${name}`;
        const [here, there] = [unit.value("marfa"), unit.value("service")];
        const field = isField(name);
        const lose = (side: Side): void => {
          this.find(
            one,
            side === "marfa"
              ? field
                ? "a person's edit lost to an older value"
                : "a person's tag or favorite lost"
              : field
                ? "the service's change lost to an older value"
                : "the service's tag or favorite lost",
            `${name}: ${String(there)}, not ${String(unit.last(side)?.value)}`,
          );
        };
        const wanted = unit.wanted();
        if ((!field || this.naming.has(key)) && unit.asides.has(here))
          unit.aside ??= here;
        if (unit.aside !== undefined) {
          if (field) this.unsent(one, name, unit.aside, here);
          if (here === there || here !== unit.aside) unit.aside = undefined;
          unit.settle();
          continue;
        }
        // Either way it is named, where the service's user set what a run had sent.
        if (unit.raced && this.naming.has(key)) {
          unit.settle();
          continue;
        }
        // A person who undoes an unsent edit changes what the row was agreed to
        // hold, as if they had set it.
        if (field && this.words.has(key) && unit.asides.size > 0) {
          unit.settle();
          continue;
        }
        if (here !== there)
          this.find(
            one,
            !field
              ? "tags or a favorite that never agree"
              : this.delta && this.words.has(key)
                ? "two sides that differ since a conflict was undone before it was sent"
                : "two sides that never agree",
            `${name}: ${String(here)} here, ${String(there)} there`,
          );
        else if (!unit.raced) {
          const lost = wanted.filter(
            ({ value }) => value !== there && !(field && value === unit.unmade),
          );
          if (unit.lostToNothing()) lose("service");
          else if (wanted.length > 0 && lost.length === wanted.length)
            for (const { side } of lost) lose(side);
          else if (
            field &&
            lost.length > 0 &&
            !this.words.has(key) &&
            !wanted.some((one) =>
              lost.some((other) => follows(one, other, "beneath")),
            )
          )
            this.find(
              one,
              lost[0]?.side === "marfa"
                ? "a person's edit lost in a conflict with no word"
                : "the service's change lost in a conflict with no word",
              `${name}: ${String(there)}, not ${String(lost[0]?.value)}`,
            );
        }
        unit.settle();
      }
      one.early &&= [...one.units.values()].some(
        (unit) => unit.value("marfa") !== unit.value("service"),
      );
    }
    this.words = new Set();
    this.replaced = new Set();
    this.stopped = false;
  }

  private add(): void {
    const id = `v${String(this.things.size + 1)}`;
    this.things.set(id, {
      id,
      units: new Map(
        Object.entries({
          title: `${id} title`,
          note: `${id} note`,
          link: `https://a.example/${id}`,
          ...(this.remaps && { status: "open" }),
          a: true,
          b: false,
          c: true,
          [favorite]: false,
        }).map(([name, value]) => [name, new Unit(name, value)]),
      ),
      changed: this.now(),
      fresh: true,
      early: false,
    });
    this.steps.push(`the service adds ${id}`);
  }

  private async play(): Promise<void> {
    this.add();
    this.add();
    await this.sync(false);
    for (const one of this.things.values())
      for (const unit of one.units.values()) unit.settle();
    for (let round = 0; round < 3; round += 1) {
      if (this.chance(0.3)) this.add();
      for (let step = 0; step < 3; step += 1) {
        // Undone or edited again, set by the service's user as well, or both.
        this.untaken = this.untaken.filter((named) => {
          const held = this.things.get(named.id)?.units.get(named.name);
          const undone = this.chance(0.6) ? held?.value("service") : undefined;
          const next = this.random();
          if (next < 0.5) this.edit("marfa", named, undone);
          if (next > 0.3 && next < 0.6)
            this.edit("service", named, named.value);
          return next < 0.3 || next > 0.8;
        });
        const edits = Math.floor(this.random() * 4);
        for (let at = 0; at < edits; at += 1)
          this.edit(this.pick(["marfa", "service"]));
        if (this.chance(0.1)) this.move();
        if (this.remaps && this.chance(0.3)) this.remap();
        await this.sync(this.chance(0.7));
      }
      if (!this.on) this.remap();
      const during = this.held.duringChange;
      this.held.duringChange = undefined;
      for (let runs = 0; runs < 3; runs += 1) await this.sync(false);
      this.held.duringChange = during;
      this.settled();
    }
  }
}

function isField(name: string): name is (typeof fields)[number] {
  return (fields as readonly string[]).includes(name);
}

it(
  `loses no value in ${String(count)} random sequences from seed ${String(first)}`,
  async () => {
    const tally = new Map<Fault, number>(faults.map((fault) => [fault, 0]));
    const shown = new Map<Fault, string[]>(faults.map((fault) => [fault, []]));
    for (let seed = first; seed < first + count; seed += 1) {
      const { steps, found } = await Sequence.run(seed);
      for (const [fault, said] of found) {
        tally.set(fault, (tally.get(fault) ?? 0) + 1);
        const seen = shown.get(fault) ?? [];
        if (seen.length < Number(process.env["RANDOM_SHOW"] ?? 0))
          seen.push([...steps, `${fault}: ${said}`].join("\n"));
      }
    }
    console.log(
      [
        `${String(count)} sequences from seed ${String(first)}`,
        ...[...tally].map(([fault, times]) => `${String(times)}\t${fault}`),
      ].join("\n"),
    );
    console.log([...shown.values()].flat().join("\n\n"));
    expect(
      [...tally].filter(
        ([fault, times]) => times > 0 && !allowed.includes(fault),
      ),
    ).toEqual([]);
  },
  count * 5_000,
);
