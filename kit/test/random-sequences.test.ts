import { expect, it } from "vitest";
import type { Change, Entry } from "../src/define.js";
import { Refused, Unreachable } from "../src/rows.js";
import { Harness, testType, vendor, type Vendor } from "./harness.js";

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
  "an item closed at the service though its row is active",
  "an item open at the service though its row is in the bin or purged",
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

const fields = ["title", "note", "link"] as const;
const words = ["open", "started", "done"] as const;
const tagNames = ["a", "b", "c"] as const;
const favorite = "favorite";
type Side = "marfa" | "service";
type Value = string | boolean;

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
  // Made again since the service's user last set it, so that value may come back.
  wasRemade = false;
  private read = 0;
  private answered = true;
  // The service's change that a run last sent something else over, with none in
  // Marfa to send.
  private replaced: Made | undefined;
  // Set on both sides as a run read it, though one was undone since.
  disputed = false;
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
    this.here = {
      marfa: { value, from: undefined },
      service: { value, from: undefined },
    };
  }

  // An entry or an answer states it.
  stated(at: number): Value {
    this.read = at;
    this.answered = true;
    this.disputed ||= this.contested();
    this.unwritten.add(this.here.service.value);
    return this.here.service.value;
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
  }

  sent(value: Value, answered: boolean): void {
    this.answered = answered;
    const theirs = this.last("service");
    // One that the service's user set to the very value is taken for this.
    if (
      theirs !== undefined &&
      (theirs.at > this.read || theirs.value === value)
    )
      this.raced = true;
    if (theirs?.value !== value && this.last("marfa") === undefined)
      this.replaced = theirs;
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
  // then, unless a change to the item still waits in the journal. It settles
  // nothing of an item in the bin.
  ended(read: number | undefined, inBin: boolean): void {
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
    if (!inBin && marfa.value === service.value && alike !== undefined) {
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

  // The service made the item again with this, whatever it held before.
  remade(value: Value): void {
    const { marfa } = this.here;
    const since = marfa.from?.side === "marfa" ? marfa.from : undefined;
    this.settle();
    this.wasRemade = true;
    this.here.service = { value, from: undefined };
    if (since === undefined || marfa.value === value) return;
    const edit = { ...since, over: undefined, beneath: undefined };
    this.made = [{ ...edit, before: value, reached: false, known: false }];
    marfa.from = this.made[0];
  }

  settle(): void {
    this.made = [];
    this.replaced = undefined;
    this.raced = false;
    this.wasRemade = false;
    this.disputed = false;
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
  // What the service called it, its present name last.
  readonly links: string[];
  readonly units: Map<string, Unit>;
  changed: number;
  // No run that read it has ended well.
  fresh: boolean;
  // Changed in Marfa while it was.
  early: boolean;
  // The row that Marfa last held of it.
  row: string | undefined;
  open: boolean;
  // Its last trash or purge isn't sent, as the service refused it or the kit
  // can't vouch for its link, and a run said so.
  kept: boolean;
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
  // How a restore reaches the service: `onChange` reopens it, or `remake` does,
  // or it was deleted for good and `remake` makes it again.
  private readonly restores: "reopened" | "taken out" | "made again";
  // Takes the note from a few words, as a status does.
  private readonly repeats: boolean;
  private since = 0;
  private read = 0;
  // Handed over with a field left out, so read again whatever changed.
  private again = new Set<string>();
  private left = new Set<string>();
  private made = 0;
  private added = 0;
  private failing:
    "before" | "after" | "killed" | "limited" | "refused" | undefined;
  private missed = false;
  // Sent as the service limited requests, which a run cut off may not have kept.
  private limited: [Unit, Value][] = [];
  private down = false;
  private faulty = false;
  // What a run sent and got no answer to, or had yet to send as it was limited.
  private untaken: { id: string; name: string; value: Value }[] = [];
  private words = new Set<string>();

  private constructor(
    private readonly harness: Harness,
    seed: number,
  ) {
    this.random = randomFrom(seed);
    this.timed = this.chance(0.6);
    this.answers = this.chance(0.7) ? "whole" : "none";
    this.delta = this.chance(0.5);
    this.repeats = this.chance(0.5);
    this.held.journaled = this.chance(0.5);
    // One made again is journaled, as a lost answer leaves its name unknown.
    this.restores = this.pick([
      "reopened",
      "taken out",
      this.held.journaled ? "made again" : "taken out",
    ]);
    this.held.tagKind = { tags: true, favorite: true };
    this.held.duringChange = () => {
      if (this.chance(0.15)) this.edit(this.pick(["marfa", "service"]));
    };
    const compares = this.chance(0.5);
    if (compares)
      this.held.now = ({ item, changed }) => {
        const one = this.named(item);
        return one && changed.size > 0 ? this.entry(one, changed) : undefined;
      };
    this.held.answer = (change) => this.take(change);
    this.held.remaking = (change) => {
      this.remake(change);
    };
    this.held.twoWayRead = async (context) => {
      this.read = this.now();
      this.left = new Set();
      await context.upsert(
        testType.id,
        [...this.things.values()]
          .filter(
            (one) =>
              (!this.delta ||
                one.changed > this.since ||
                this.again.has(one.id)) &&
              this.isShown(one),
          )
          .map((one) => this.entry(one)),
      );
    };
    this.steps.push(
      `seed ${String(seed)}: ${this.timed ? "timed" : "untimed"}, answers ${this.answers}, ${this.held.journaled ? "journaled" : "direct"}${this.delta ? ", reads what changed" : ""}${this.repeats ? ", repeats words" : ""}${compares ? ", compared before each write" : ""}, ${this.restores} on a restore`,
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
    const kept = keeps ? [this.pick(fields)] : [];
    if (keeps) this.left.add(one.id);
    const value = (name: string) => {
      const unit = one.units.get(name);
      return compared === undefined || compared.has(name)
        ? unit?.stated(at)
        : unit?.value("service");
    };
    return {
      source_id: linkOf(one),
      properties: {
        ...Object.fromEntries(
          fields
            .filter((name) => !kept.includes(name))
            .map((name) => [name, value(name)]),
        ),
        vendor_id: linkOf(one),
      },
      ...(kept.length > 0 && { keep: kept }),
      tags: tagNames.filter((name) => value(name) === true),
      favorite: value(favorite) === true,
      ...(this.timed && { changed_at: new Date(one.changed).toISOString() }),
    };
  }

  private row(one: Thing) {
    const { rows } = this.harness.server;
    return (
      rows.find(({ id }) => id === one.row) ??
      rows.find(({ properties }) => properties["vendor_id"] === linkOf(one))
    );
  }

  private named(item: Change["item"]): Thing | undefined {
    const link = String(item.properties["vendor_id"]);
    return [...this.things.values()].find(({ links }) => links.includes(link));
  }

  // One made again with no answer is not handed over until its row has its name.
  private isShown(one: Thing): boolean {
    if (this.restores !== "made again") return true;
    const row = this.row(one);
    return (
      one.open &&
      (row === undefined || row.properties["vendor_id"] === linkOf(one))
    );
  }

  // What `remake` finds gone at the service, and the name it gives each again.
  private gone(): Map<string, string> {
    return new Map(
      [...this.things.values()].flatMap((one): [string, string][] => {
        const row = this.row(one);
        if (row === undefined || this.restores !== "made again") return [];
        if (!one.open)
          return [[row.id, `${one.id}+${String(one.links.length)}`]];
        return this.isShown(one) ? [] : [[row.id, linkOf(one)]];
      }),
    );
  }

  private remake(change: Change): void {
    const one = this.named(change.item);
    if (one === undefined || one.open || this.restores === "reopened") return;
    this.look();
    const { failing } = this;
    this.failing = undefined;
    this.steps.push(
      `  asked to restore ${one.id}${failing === undefined ? "" : `, fails ${failing}`}`,
    );
    if (failing === "refused") {
      one.kept = true;
      throw new Refused("not allowed");
    }
    if (failing === "limited") throw this.busy();
    if (failing === "before") throw new Unreachable("not sent");
    one.open = true;
    one.changed = this.now();
    if (this.restores === "made again") {
      one.links.push(this.held.gone?.get(change.item.id) ?? one.id);
      for (const [name, unit] of one.units)
        unit.remade(
          isField(name)
            ? String(change.item.properties[name])
            : name === favorite
              ? change.favorite === true
              : change.tags?.added.includes(name) === true,
        );
    }
    if (failing === "killed") this.down = true;
    if (failing === "after") throw new Unreachable("no answer");
  }

  private busy(): Unreachable {
    return new Unreachable("limited", {
      requestNotApplied: true,
      retryAt: new Date(
        this.harness.clock.now().getTime() + 1000,
      ).toISOString(),
    });
  }

  // What the connector wrote in Marfa since this last looked.
  private look(): void {
    for (const one of this.things.values()) {
      const row = this.row(one);
      if (row === undefined) continue;
      if (row.id !== one.row) {
        // Made anew, as the service changed what a purge was yet to delete.
        if (one.row !== undefined)
          Object.assign(one, { fresh: true, early: false, kept: false });
        one.row = row.id;
        for (const unit of one.units.values()) unit.settle();
      }
      const tags = this.harness.server.tags.get(row.id) ?? [];
      for (const [name, unit] of one.units)
        unit.carried(
          "marfa",
          isField(name) ? String(row.properties[name]) : tags.includes(name),
        );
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
    const row = one && this.row(one);
    if (one === undefined || row === undefined) return;
    if (side === "marfa" ? row.state !== "active" : !one.open) return;
    this.look();
    const name =
      named?.name ?? this.pick([...fields, ...fields, ...tagNames, favorite]);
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
            : name === "note" && this.repeats
              ? this.pick(words.filter((word) => word !== now))
              : `${side} ${String(this.made)}`);
    unit.set(side, value, this.now());
    one.early ||= side === "marfa" && one.fresh;
    if (side === "service") one.changed = this.now();
    else if (isField(name)) this.harness.server.edit(row.id, { [name]: value });
    else {
      const tags = this.harness.server.tags.get(row.id) ?? [];
      this.harness.server.setTags(
        row.id,
        value === true ? [...tags, name] : tags.filter((tag) => tag !== name),
      );
    }
    this.steps.push(`${side} sets ${name} of ${one.id} to ${String(value)}`);
  }

  // Trashes an item in Marfa, restores one or purges one, with an edit beside it
  // on either side. Nobody changes at the service what a trash closed there.
  private move(): void {
    const one = this.pick([...this.things.values()]);
    const row = this.row(one);
    if (row === undefined) return;
    this.look();
    const { server } = this.harness;
    const beside = (): void => {
      if (this.chance(0.3))
        this.edit(this.pick(["marfa", "service"]), {
          id: one.id,
          name: this.pick([...one.units.keys()]),
        });
    };
    beside();
    this.now();
    const trash = row.state === "active";
    if (trash) server.trash(row.id);
    else server.restore(row.id);
    one.kept = false;
    one.early ||= one.fresh;
    this.steps.push(`marfa ${trash ? "trashes" : "restores"} ${one.id}`);
    // One that no run has agreed has no link to purge it by.
    if (trash && !one.fresh && this.things.size > 2 && this.chance(0.2)) {
      server.purgeById(row.id);
      this.steps.push(`marfa purges ${one.id}`);
    }
    beside();
  }

  private take(change: Change): Entry | undefined {
    const one = this.named(change.item);
    if (one === undefined) return undefined;
    this.look();
    const deletes = change.kind === "trashed" || change.kind === "purged";
    if (this.restores === "made again" && !one.open && !deletes)
      throw new Refused("gone");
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
    if (failing === "refused" && deletes) {
      one.kept = true;
      throw new Refused("not allowed");
    }
    if (failing === "limited")
      this.limited = sent.map(([name, value]) => [unitOf(one, name), value]);
    if (failing === "limited") throw this.busy();
    if (failing !== undefined && failing !== "refused")
      for (const [name, value] of sent)
        unitOf(one, name).unheard(value, this.now());
    if (failing === "before") throw new Unreachable("not sent");
    for (const [name, value] of sent) {
      const unit = unitOf(one, name);
      // Over a write that raced it, the service gets its own value back.
      if (
        !unit.wasSet("marfa", value) &&
        !(unit.wasRemade && unit.wasSet("service", value)) &&
        !(unit.raced && unit.last("service")?.value === value)
      )
        this.find(
          one,
          isField(name)
            ? "a value sent that no one typed"
            : "a tag or favorite sent that no one changed",
          `${name}: ${String(value)}`,
        );
      unit.sent(value, failing === undefined || failing === "refused");
    }
    if (sent.length > 0 || change.kind !== "updated") one.changed = this.now();
    if (deletes || change.kind === "restored") one.open = !deletes;
    if (change.kind === "purged") this.things.delete(one.id);
    if (failing !== undefined && failing !== "refused")
      this.untaken.push(
        ...sent.map(([name, value]) => ({ id: one.id, name, value })),
      );
    if (failing === "killed") this.down = true;
    if (failing === "after") throw new Unreachable("no answer");
    return this.answers === "whole" ? this.entry(one) : undefined;
  }

  private async sync(faulty: boolean): Promise<void> {
    const { server } = this.harness;
    this.look();
    this.held.gone = this.gone();
    this.faulty = faulty;
    let left = Infinity;
    if (faulty && this.chance(0.5)) left = Math.floor(this.random() * 24);
    if (faulty && this.chance(0.4))
      this.failing = this.pick([
        "before",
        "after",
        "killed",
        "limited",
        "refused",
      ]);
    this.steps.push(
      `run${left === Infinity ? "" : `, cut off after ${String(left)} requests`}`,
    );
    this.down = false;
    server.beforeAnswer = ({ method, path }) => {
      // A hold not let go keeps the next run from starting.
      if (path.endsWith("/hold")) return;
      if (left === 0) this.down = true;
      left -= 1;
      if (this.down)
        server.refuseWhere(`${method} ${path}`, () => true, 503, "unavailable");
      else if (faulty && this.chance(0.01)) this.edit("marfa");
    };
    const code = await this.harness.twoWay(this.held);
    server.beforeAnswer = undefined;
    server.stopRefusing();
    this.failing = undefined;
    this.look();
    if (this.missed)
      for (const { id, units } of this.things.values())
        for (const [name, unit] of units)
          if (unit.value("marfa") !== unit.value("service"))
            this.untaken.push({ id, name, value: unit.value("marfa") });
    this.missed = false;
    if (code !== 0)
      for (const [unit, value] of this.limited) unit.unheard(value, this.now());
    this.limited = [];
    this.harness.clock.advance(60_000);
    if (code === 0) {
      const waiting = JSON.stringify(this.harness.kept()["outbound"] ?? []);
      for (const one of this.things.values()) {
        one.fresh = false;
        const waits = waiting.includes(JSON.stringify(one.id));
        const inBin = this.row(one)?.state === "trashed";
        for (const unit of one.units.values())
          unit.ended(waits ? undefined : this.read, inBin);
      }
      this.since = this.read;
      this.again = this.left;
    } else for (const id of this.left) this.again.add(id);
    if (!faulty && code !== 0)
      this.found.push([
        "a run with no fault that fails",
        this.harness.lines.slice(-3).join("; "),
      ]);
    this.said();
  }

  private find(one: Thing, fault: Fault, what: string): void {
    this.found.push([
      one.early ? "a change lost on an item whose create was cut off" : fault,
      `${one.id} ${what}`,
    ]);
  }

  private said(): void {
    for (const [key, message] of Object.entries(this.harness.problems())) {
      const [name, id] = key.split(":");
      const one = [...this.things.values()].find(({ row }) => row === id);
      if (name === undefined || one === undefined) continue;
      one.kept ||= name === "purge-unvouched";
      if (!/^(conflict-|put-back)/.test(name)) continue;
      this.steps.push(`  says ${name} of ${one.id}: ${message}`);
      for (const field of fields) {
        if (!new RegExp(`\\b${field}\\b`).test(message.split(" on ")[0] ?? ""))
          continue;
        this.words.add(`${one.id} ${field}`);
        const unit = one.units.get(field);
        if (
          unit !== undefined &&
          !unit.raced &&
          !unit.disputed &&
          !unit.contested()
        )
          this.find(
            one,
            "a condition that names an edit no one made",
            `${name} of ${field}`,
          );
      }
    }
  }

  // What each side holds once three runs met no fault.
  private settled(): void {
    for (const one of this.things.values()) {
      const row = this.row(one);
      const wantsOpen = row?.state === "active";
      if (one.open !== wantsOpen && !one.kept)
        this.find(
          one,
          wantsOpen
            ? "an item closed at the service though its row is active"
            : "an item open at the service though its row is in the bin or purged",
          row?.state ?? "purged",
        );
      if (!wantsOpen || !one.open) continue;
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
          const lost = wanted.filter(({ value }) => value !== there);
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
      one.early = false;
    }
    this.words = new Set();
  }

  private add(): void {
    this.added += 1;
    const id = `v${String(this.added)}`;
    this.things.set(id, {
      id,
      links: [id],
      units: new Map(
        Object.entries({
          title: `${id} title`,
          note: `${id} note`,
          link: `https://a.example/${id}`,
          a: true,
          b: false,
          c: true,
          [favorite]: false,
        }).map(([name, value]) => [name, new Unit(name, value)]),
      ),
      changed: this.now(),
      fresh: true,
      early: false,
      row: undefined,
      open: true,
      kept: false,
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
        if (this.chance(0.3)) this.move();
        await this.sync(this.chance(0.7));
      }
      const during = this.held.duringChange;
      this.held.duringChange = undefined;
      for (let runs = 0; runs < 3; runs += 1) await this.sync(false);
      this.held.duringChange = during;
      this.settled();
    }
  }
}

const linkOf = ({ id, links }: Thing): string => links.at(-1) ?? id;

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
