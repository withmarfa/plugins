import { appendFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { Change, Entry, TypeDefinition } from "../src/define.js";
import { Declined, Refused, Unreachable } from "../src/rows.js";
import {
  Harness,
  linkedType,
  noteType,
  testFields,
  testType,
  vendor,
  type Vendor,
} from "./harness.js";
import { randomFrom } from "./random.js";
import type { Row } from "./scripted-server.js";

// `RANDOM_SEQUENCES` is how many to run, and `RANDOM_SEED` where to begin.
const count = Number(process.env["RANDOM_SEQUENCES"] ?? 0);
const first = Number(process.env["RANDOM_SEED"] ?? Date.now() % 1_000_000);
// A file that `scripts/compare-kits.ts` reads each sequence's history from.
const histories = process.env["RANDOM_HISTORIES"];

const faults = [
  "a value sent that no one typed",
  "a status cleared that a person cleared where the service isn't told of it",
  "a person's edit lost to an older value",
  "the service's change lost to an older value",
  "a condition that names an edit no one made",
  "two sides that never agree",
  "a tag or favorite sent that no one changed",
  "a person's tag or favorite lost",
  "the service's tag or favorite lost",
  "tags or a favorite that never agree",
  "a connection sent that nobody drew",
  "a person's connection lost or brought back",
  "the service's connection lost",
  "connections that never agree",
  "a run with no fault that fails",
  "an edit not sent that nothing names",
  "an edit never sent that was replaced with no word",
  "a change lost with no word on an item whose create got no answer",
  "an item closed at the service though its row is active",
  "an item open at the service though its row is in the bin or purged",
  "an item of the service's that is two in Marfa",
  "an item deleted at the service that nobody deleted",
  "a finer value that its row lost",
  "an item in Marfa that took another's link",
  "a purge not sent of what the service holds, with nothing said",
  "a move lost to another with no word",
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
// Ends an item too, and lands as "done" where the other type lacks it.
const dropped = "dropped";
const tagNames = ["a", "b", "c"] as const;
const favorite = "favorite";
// An item is in one list or none, and near any of the places.
const inList = "test.in-list";
const nearTo = "test.near";
const list = "list";
const lists = ["L1", "L2", "L3"];
const none = "none";
const places = ["P1", "P2"];
// One that the service names and Marfa never holds.
const unheld = "L9";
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
const droppingType: TypeDefinition = {
  ...kindType,
  fields: {
    ...kindType.fields,
    status: statusOf(
      ["open", "not_started"],
      ["started", "in_progress"],
      ["done", "completed"],
      [dropped, "completed"],
    ) as never,
  },
};
// The other type's word where the kind says "started".
const doing = "doing";
const noStatus = "no status";
// A word that the service holds, and so states, as another.
const finer = "urgent";
const coarser = "high";
const inService = (value: Value): Value => (value === finer ? coarser : value);
// An emptied text is no value.
const areAlike = (...values: [Value, Value]): boolean => {
  const [one, other] = values.map((value) =>
    value === noStatus ? "" : inService(value),
  );
  return one === other;
};

const lostAs = (name: string, side: Side): Fault => {
  if (isField(name))
    return side === "marfa"
      ? "a person's edit lost to an older value"
      : "the service's change lost to an older value";
  if (isConnection(name))
    return side === "marfa"
      ? "a person's connection lost or brought back"
      : "the service's connection lost";
  return side === "marfa"
    ? "a person's tag or favorite lost"
    : "the service's tag or favorite lost";
};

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
  private told = 0;
  // The service's change that the run read, which it may have made another since.
  private readFrom: Made | undefined;
  private answered = true;
  // The service's change that a run last sent something else over, with none in
  // Marfa to send.
  private replaced: Made | undefined;
  // Set on both sides as a run read it, though one was undone since.
  disputed = false;
  // What a person set that no run is to send, until one side changes it.
  aside: Value | undefined;
  // What the two sides hold where they were agreed to differ.
  apart: string | undefined;
  // Each of those, since setting one again over an unsent edit changes nothing.
  readonly asides = new Set<Value>();
  // Set back to what the service last said while the kind was off, so no change, or
  // set during its first run on again, which may have agreed the row as it stood.
  unmade: Value | undefined;
  // Each value ever sent with no answer, or by a run that was cut off.
  readonly lost = new Set<Value>();
  // As the service last stated it, or none since it was sent with no answer.
  private heard: Value | undefined;
  // As it stood when the last run that ended well heard it.
  private known: Value;
  // As a run last heard it while the item's row was in the bin.
  private knownInBin: Value | undefined;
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
    this.heard = this.known = value;
    this.here = {
      marfa: { value, from: undefined },
      service: { value, from: undefined },
    };
  }

  // An entry or an answer states it. One to a delete is no reading before it.
  stated(at: number, isDeleted: boolean): Value {
    this.read = at;
    if (!isDeleted) this.told = at;
    this.answered = true;
    this.disputed ||= this.contested();
    this.unwritten.add(this.here.service.value);
    const { value, from } = this.here.service;
    this.readFrom = from;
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
    const alike = areAlike(value, noStatus) ? ["", noStatus] : [value];
    return alike.some((one) => this.typed.has(`${side} ${String(one)}`));
  }
  private readonly typed = new Set<string>();

  // A person made the item with it.
  typedAs(value: Value): void {
    this.typed.add(`marfa ${String(value)}`);
  }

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
    this.raced ||= [
      ...(side === "service" ? this.unanswered.keys() : this.unwritten),
    ].some((one) => areAlike(one, value));
    this.typed.add(`${side} ${String(value)}`);
    if (side === "marfa") this.setAt = at;
    else {
      this.isStarted = value === this.started;
      this.isRestarted = false;
    }
    this.made.push(one);
    this.here[side] = { value, from: one };
  }

  // The service gives it this, as nothing was asked for. One that a person cleared
  // before then changed nothing.
  starts(value: Value): void {
    if (areAlike(this.here.marfa.value, noStatus)) {
      this.settle();
      this.aside = undefined;
    }
    this.here.service = { value, from: undefined };
    this.isStarted = value !== noStatus;
    this.started = this.isStarted ? value : undefined;
  }
  // As `starts`, whatever a person made the item with, which is then to be sent.
  startsApart(value: Value): void {
    this.starts(value);
    const { marfa } = this.here;
    if (
      marfa.from !== undefined ||
      areAlike(marfa.value, noStatus) ||
      areAlike(marfa.value, value)
    )
      return;
    marfa.from = {
      side: "marfa",
      value: marfa.value,
      at: 0,
      over: undefined,
      beneath: undefined,
      before: value,
      reached: true,
      known: true,
    };
    this.made.push(marfa.from);
    // What the service's user sets is over the item as it was made.
    this.here.service.from = marfa.from;
  }

  // Holds what the service gave it, unless its user has set another since.
  isStarted = false;
  private started: Value | undefined;
  // The same, of an item that it made again.
  isRestarted = false;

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

  sent(value: Value, answered: boolean, unread = false): void {
    this.answered = answered;
    this.heard = answered ? value : undefined;
    if (isField(this.name) && this.aside === value) this.aside = undefined;
    const theirs = this.last("service");
    // One that the service's user set to the very value is taken for this.
    if (
      theirs !== undefined &&
      (unread || theirs.at > this.read || areAlike(theirs.value, value))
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
  // then, unless a change to the item still waits in the journal. It settles
  // nothing of an item in the bin.
  ended(read: number | undefined, inBin: boolean, begins: boolean): void {
    // News since the kind was turned on is carried whatever was agreed before,
    // but to an item in the bin only as it stands once restored.
    const { heard = this.known } = this;
    // It leaves an item in the list that a person put it in before.
    if (
      !inBin &&
      !isField(this.name) &&
      this.name !== list &&
      !begins &&
      heard !== this.known
    ) {
      this.aside = undefined;
      this.asides.clear();
    }
    if (inBin) this.knownInBin = heard;
    else this.known = heard;
    this.unwritten.clear();
    for (const [value, at] of this.unanswered)
      if (read !== undefined && at < read) this.unanswered.delete(value);
    const { marfa, service } = this.here;
    if (service.from?.side === "marfa" && this.answered)
      service.from.known = true;
    if (
      read !== undefined &&
      !inBin &&
      marfa.from !== undefined &&
      this.readFrom?.value === marfa.value &&
      this.readFrom !== service.from
    ) {
      this.readFrom.reached = marfa.from.reached = true;
      marfa.from = this.readFrom;
    }
    // Set alike on both sides, it is agreed, and what follows is over both.
    const alike = this.changes().findLast((one) =>
      [marfa.from, service.from].includes(one),
    );
    if (
      read !== undefined &&
      !inBin &&
      areAlike(marfa.value, service.value) &&
      alike !== undefined
    ) {
      for (const { from } of [marfa, service])
        if (from !== undefined) from.reached = true;
      marfa.from = service.from = alike;
    }
  }

  // From what a run had heard, though it may only have put back what was agreed.
  wasSetSinceBin(): boolean {
    const before = this.before("service");
    return before !== undefined && before === this.knownInBin;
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

  // Whether a person cleared it last, and where, by the item's type then.
  clearedOn: string | undefined;

  // Set by a person, and no run is known to have carried it.
  waits(): boolean {
    const last = this.made.findLast(({ side }) => side === "marfa");
    return last?.value === this.here.marfa.value && !last.reached;
  }

  // What a person set and no run has carried is agreed as it stands.
  setAside(isUnmade = false): void {
    const { value } = this.here.marfa;
    if (!isUnmade && !this.waits()) return;
    if (!isUnmade && value === this.heard) {
      this.unmade = value;
      return;
    }
    this.aside = value;
    this.asides.add(value);
  }

  // The service's user changed it last, or alone, and this isn't what they set. A
  // connector that reads nothing before a delete can't tell what they set since.
  losesTheirs(value: Value, rereads: boolean): boolean {
    const wanted = this.wanted();
    return (
      (rereads || (wanted[0]?.at ?? 0) <= this.told) &&
      !this.raced &&
      !this.disputed &&
      this.asides.size === 0 &&
      wanted.length === 1 &&
      wanted[0]?.side === "service" &&
      wanted[0].value === this.here.service.value &&
      !areAlike(wanted[0].value, value)
    );
  }

  // The service made the item again with this, whatever it held before. Where it
  // gave no answer, it may as well not have taken a connection.
  remade(value: Value, answered: boolean): void {
    const { marfa } = this.here;
    const since = marfa.from?.side === "marfa" ? marfa.from : undefined;
    // The run that made it may be yet to say what it settled.
    const disputed = this.disputed || this.contested();
    this.settle();
    this.disputed = disputed;
    this.wasRemade = true;
    this.here.service = { value, from: undefined };
    const doubted = !answered && isConnection(this.name);
    if (marfa.value === value ? !doubted : since === undefined) return;
    const one: Made = {
      side: "marfa",
      value: marfa.value,
      at: since?.at ?? 0,
      over: undefined,
      beneath: undefined,
      before: value,
      reached: marfa.value === value,
      known: false,
    };
    this.made = [one];
    marfa.from = one;
    if (!one.reached) return;
    this.here.service.from = one;
    this.answered = false;
  }

  settle(): void {
    this.made = [];
    this.replaced = undefined;
    this.raced = false;
    this.wasRemade = false;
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
  // What the service called it, its present name last.
  readonly links: string[];
  readonly units: Map<string, Unit>;
  changed: number;
  // When the service says that it last did.
  dated: number;
  // No run that read it has ended well.
  fresh: boolean;
  // Changed in Marfa while it was, or tagged on either side.
  early: boolean;
  // The row that Marfa last held of it.
  row: string | undefined;
  open: boolean;
  // Its last trash or purge isn't sent, as the service refused it or the kit
  // can't vouch for its link, and a run said so.
  kept: boolean;
  // The service declined its trash, and no run that ended well has seen it back.
  isDeclined?: boolean;
  // A rewrite left it on the other type, where none of its values is carried,
  // since both sides were last checked.
  waited: boolean;
  // Made by a person in Marfa, and not known to be made at the service, which may
  // hold it all the same.
  unmade?: { asked?: Readonly<Record<string, Value>> };
  // Made by a person in Marfa.
  readonly isOwners?: true;
  // A try of its create ended with no answer, after which nothing tells what the
  // service made it with from a change there.
  isDoubted?: boolean;
  // What stood in the note's field before the mapping filled it from the note.
  standing?: unknown;
}

// An item made in Marfa: whether the service has it, may have more of it than it
// answered, and whether it went with an app's data.
interface Mine {
  readonly thing: string;
  atService: boolean;
  unanswered: boolean;
  removed: boolean;
  // The service's user made the like of it, as the create never landed.
  isTheirs?: boolean;
}

function unitOf({ id, units }: Thing, name: string): Unit {
  const unit = units.get(name);
  if (unit === undefined) throw new Error(`${id} holds no ${name}`);
  return unit;
}

class Sequence {
  readonly steps: string[] = [];
  readonly found: [Fault, string][] = [];
  // Set only for a comparison, which goes on to the next seed.
  threw: string | undefined;
  private readonly random: () => number;
  private readonly things = new Map<string, Thing>();
  // By each link, the items that went with an app's data, which nobody deleted.
  private readonly removed = new Map<string, Thing>();
  private readonly held: Vendor = vendor();
  private readonly timed: boolean;
  private readonly answers: "whole" | "none";
  // Hands over only what changed since the last run that ended well.
  private readonly delta: boolean;
  // How a restore reaches the service: `onChange` reopens it, or `remake` does,
  // or it was deleted for good and `remake` makes it again.
  private readonly restores: "reopened" | "taken out" | "made again";
  // Reads an item again just before it deletes it for good.
  private readonly rereads: boolean;
  // A person bins what items are connected to, and the service connects them to
  // what Marfa doesn't hold.
  private readonly parts: boolean;
  // Made again apart from what the service last connected it to, by key.
  private apart = new Map<string, readonly [Thing, string]>();
  // Takes the note from a few words, as a status does.
  private readonly repeats: boolean;
  // Changes what an item is connected to more often than anything else.
  private readonly connects: boolean;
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
  private saidLast: Readonly<Record<string, string>> = {};
  // What a run may have saved as sent, since it saves all that it is to send.
  private saved: { readonly unit: Unit; readonly value: Value }[] = [];
  private began = 0;
  // When a run last did, since what both sides hold was last checked.
  private stoppedAt = 0;
  // What the last run named as not sent, and what runs said was replaced.
  private naming = new Set<string>();
  private replaced = new Set<string>();
  // How many lines the runs before logged.
  private logged = 0;
  // Turns the kind off and on, maps it onto another type and back, and moves the
  // field that keeps the note there.
  private readonly remaps: boolean;
  // Keeps the status there in a field of text.
  private readonly asText: boolean;
  // Maps the kind back and forth, and sets the status, more often than anything
  // else.
  private readonly returns: boolean;
  // A person makes items in Marfa, on the kind's own type or one mapped from the
  // start.
  private readonly makes: boolean;
  // Those whose create this run has sent.
  private readonly making = new Set<Thing>();
  // The last one a person made.
  private newest: string | undefined;
  // When the last create found what an earlier try had made last changed.
  private foundAt: number | undefined;
  // What the create under way found, where it keeps no request.
  private finds: Thing | undefined;
  // Answers such a create with the item as it is by then.
  private readonly states: boolean;
  // Gives an item that is made without a note one of its own.
  private readonly fills: boolean;
  // Makes each item open, and takes its status by a second request.
  private readonly separates: boolean;
  // Starts an item that is made again without a status as it starts a new one.
  private readonly restarts: boolean;
  // Makes items in Marfa whose create the service answers with one it holds, each
  // by its row. They are chosen apart, so the rest of a sequence stays as it is.
  private readonly twins = new Map<string, Thing>();
  private readonly twinned: boolean;
  private readonly twinDraw: () => number;
  // Items made in Marfa, each by its row, which the service makes once it is told
  // of them and never lists. They are drawn apart too.
  private readonly mine = new Map<string, Mine>();
  private readonly mineDraw: () => number;
  private readonly listDraw: () => number;
  // Purges that no run is to send, by the link that the service knows the item by,
  // until a run says so. They are drawn apart too.
  private readonly unsaid = new Map<
    string,
    { readonly one: Pick<Thing, "id" | "open">; readonly row: string }
  >();
  private readonly purgeDraw: () => number;
  // What a person made on a type that the kind left, by its row.
  private readonly forgotten = new Map<string, Thing>();
  // The owner's items sync only once the kind was off and on, with one there
  // from before.
  private readonly choosesLate: boolean;
  private choosesOwners = true;
  // Both sides often move an item between two runs.
  private readonly movesBoth: boolean;
  private readonly moveDraw: () => number;
  // The time that the service gives an item changes where it only moves.
  private readonly timesMoves: boolean;
  // A list that a person made and the service doesn't take, by its row.
  private own: string | undefined;
  // Leaves an edit that is sent again after no answer, for a later read to settle.
  private readonly leaves: boolean;
  // Declines or refuses most trashes, and its user goes on changing what it kept,
  // until a person restores that. Drawn apart too.
  private readonly keeps: boolean;
  private readonly keptDraw: () => number;
  private readonly unanswered = new Set<string>();
  private on = true;
  // In the runs that meet no fault, when nobody edits during a change.
  private settling = false;
  // Restored since the last run that ended well: a restore made as the kind is
  // turned off isn't sent, so the service has nothing to state the item for.
  private restored = false;
  // The run under way is the first with the kind on again: an edit that it finds
  // as it settles the rows stays unsent, and one made later is sent.
  private begins = false;
  // Marfa holds one of the note's words more finely.
  private readonly refines: boolean;
  // The type allows an item several lists, and the service keeps it in one.
  private readonly allowsMore: boolean;
  // Either side can empty the note, which Marfa holds as "" or as no value.
  private readonly empties: boolean;
  // The service has a second word that ends an item.
  private readonly drops: boolean;
  // The word that a trash gives an item at a service that ends what is trashed,
  // until a restore. Drawn apart too.
  private readonly ending: string | undefined;
  private onto: string = testType.id;
  private notePlace = "note";
  // Where the last run that ended well keeps the note of a row on that type.
  private noteAt = "note";
  // Edits of the note that the mapping left where they were made.
  private readonly strays = new Map<
    Thing,
    { readonly place: string; readonly value: Value }
  >();
  // Those whose note no run has yet looked for in its new place, which is empty.
  private readonly emptied = new Set<Thing>();
  // Those that the service leaves out of what it lists, or lists without saying
  // what their note is, until the runs that settle.
  private readonly unlisted = new Set<string>();
  private readonly unnoted = new Set<string>();
  // What the kit wrote of the kind in the last run that ended well, and in this.
  private written = "";
  private writes = "";

  private constructor(
    private readonly harness: Harness,
    seed: number,
  ) {
    this.random = randomFrom(seed);
    this.twinDraw = randomFrom(~seed);
    this.mineDraw = randomFrom(seed ^ 0x5bd1e995);
    this.listDraw = randomFrom(seed ^ 0x3c6ef372);
    this.purgeDraw = randomFrom(seed ^ 0x2545f491);
    this.moveDraw = randomFrom(seed ^ 0x6c62272e);
    this.movesBoth = this.moveDraw() < 0.3;
    this.timesMoves = this.moveDraw() < 0.5;
    if (this.timesMoves) this.held.timedMoves = [inList];
    this.timed = this.chance(0.6);
    this.answers = this.chance(0.7) ? "whole" : "none";
    this.delta = this.chance(0.5);
    this.repeats = this.chance(0.5);
    this.remaps = this.chance(0.5);
    this.connects = this.chance(0.5);
    this.makes = this.chance(0.6);
    this.asText = (this.remaps || this.makes) && this.chance(0.3);
    this.returns = this.remaps && this.chance(0.5);
    const apart = randomFrom(~seed);
    this.refines = !this.remaps && apart() < 0.5;
    const again = randomFrom(seed ^ 0x2545f491);
    this.empties = this.remaps ? this.returns && again() < 0.5 : apart() < 0.5;
    this.drops = this.returns && !this.asText && again() < 0.5;
    this.fills = !this.remaps && apart() < 0.7;
    this.states = apart() < 0.7;
    this.leaves = apart() < 0.5;
    this.restarts = apart() < 0.5;
    this.allowsMore = apart() < 0.5;
    if (this.allowsMore) this.held.onePlace = [inList];
    this.keeps = apart() < 0.5;
    const separates = apart() < 0.5;
    this.keptDraw = randomFrom(seed ^ 0x2545f491);
    if (this.refines)
      this.held.finer = (row, entry) =>
        row["note"] === finer && entry["note"] === coarser ? ["note"] : [];
    if (this.chance(0.5)) this.held.revive = "delivered";
    if (this.hasStatus) {
      const type = this.drops ? droppingType : kindType;
      this.held.kindType = type;
      this.held.kindFields = [...testFields, "status"];
      harness.server.types.set(testType.id, { ...type });
      harness.server.installType({
        id: other,
        fields: {
          title: { type: "string" },
          note: { type: "string" },
          summary: { type: "string" },
          link: { type: "url" },
          ...(this.asText
            ? { progress: { type: "string" } }
            : {
                status: statusOf(
                  ["open", "not_started"],
                  [doing, "in_progress"],
                  ["done", "completed"],
                ),
              }),
        },
      });
    }
    const ends = randomFrom(seed ^ 0x6a09e667);
    if (this.hasStatus && this.held.revive !== undefined && ends() < 0.5)
      this.ending = this.drops ? dropped : ends() < 0.5 ? "done" : "started";
    if (this.makes) this.held.direction = "both";
    if (this.makes && (this.asText || this.chance(0.5))) {
      this.onto = other;
      this.mapOnto();
      harness.server.saveMapping();
    }
    this.choosesLate = this.onto === other && this.purgeDraw() < 0.5;
    this.held.journaled = this.chance(0.5);
    this.separates = separates && !this.held.journaled;
    // One made again is journaled, as a lost answer leaves its name unknown.
    this.restores = this.pick([
      "reopened",
      "taken out",
      this.held.journaled ? "made again" : "taken out",
    ]);
    // Of a kind that revives, the kit keeps nothing that a run read.
    this.rereads = this.chance(0.5) || this.held.revive !== undefined;
    this.parts = !this.remaps && this.chance(0.5);
    this.held.tagKind = { tags: true, favorite: true };
    this.held.notes = [];
    this.held.connections = [
      [inList, this.allowsMore ? "many-to-many" : "many-to-one"] as const,
      [nearTo, "many-to-many"] as const,
    ].map(([id, cardinality]) => {
      const ends = {
        id,
        cardinality,
        from_type_constraints: [testType.id],
        to_type_constraints: [noteType.id],
      };
      // Wider than the connector's, so an item mapped anew keeps them.
      harness.server.installConnection({
        ...ends,
        from_type_constraints: ["*"],
      });
      return ends;
    });
    harness.server.types.set(noteType.id, { ...noteType });
    harness.server.grants = {
      type_permissions: { [testType.id]: "write", [noteType.id]: "write" },
      edge_permissions: { [inList]: "write", [nearTo]: "write" },
    };
    if (this.allowsMore && this.moveDraw() < 0.5)
      this.own = harness.server.insert(
        undefined,
        { title: "Own" },
        noteType.id,
      ).id;
    this.held.duringChange = (change) => {
      this.record("vendor takes", change);
      if (!this.settling && this.chance(0.15))
        this.edit(this.pick(["marfa", "service"]));
    };
    const compares = this.chance(0.5);
    if (compares)
      this.held.now = ({ item, changed }) => {
        const one = this.named(item);
        return one && changed.size > 0 ? this.entry(one, changed) : undefined;
      };
    this.twinned = this.twinDraw() < 0.4;
    this.held.vendorIdFor = (change) => {
      if (change.item.id === this.own) throw new Declined("takes no lists");
      const mine = this.mine.get(change.item.id);
      if (mine !== undefined) return this.takeMine(change, mine);
      if (change.kind !== "created") return undefined;
      const twin = this.twins.get(change.item.id);
      return twin === undefined ? this.create(change) : linkOf(twin);
    };
    this.held.foundBy = ({ item }) =>
      this.mine.get(item.id)?.isTheirs === true ? "likeness" : "id";
    this.held.found = ({ kind }) => {
      const { finds } = this;
      this.finds = undefined;
      return kind !== "created" || finds === undefined
        ? undefined
        : {
            now: this.entry(finds, new Set(this.fields)),
            ...(this.separates && { starts: { status: "open" } }),
          };
    };
    this.held.last = ({ item }) => {
      const one =
        this.rereads && this.restores === "made again" && this.named(item);
      return one && one.open ? this.entry(one, new Set()) : undefined;
    };
    this.held.answer = (change) => this.take(change);
    this.held.remaking = (change) => {
      this.record("vendor makes again", change);
      this.remake(change);
    };
    this.held.twoWayRead = async (context) => {
      this.record("vendor reads");
      this.look();
      this.read = this.now();
      this.left = new Set(this.unlisted);
      this.writes = JSON.stringify(context.written(testType.id));
      const whole = !this.delta || this.writes !== this.written;
      await context.upsert(
        noteType.id,
        [...lists, ...places].map((id) => ({
          source_id: id,
          properties: { title: id, vendor_id: id },
        })),
      );
      await context.upsert(
        testType.id,
        [...this.things.values()]
          .filter(
            (one) =>
              (whole || one.changed > this.since || this.again.has(one.id)) &&
              this.isShown(one) &&
              !this.unlisted.has(one.id),
          )
          .map((one) => this.entry(one)),
      );
    };
    this.steps.push(
      `seed ${String(seed)}: ${this.timed ? "timed" : "untimed"}, answers ${this.answers}, ${this.held.journaled ? "journaled" : "direct"}${this.delta ? ", reads what changed" : ""}${this.repeats ? ", repeats words" : ""}${compares ? ", compared before each write" : ""}${this.remaps ? ", mapped anew" : ""}${this.asText ? " with its status as text" : ""}${this.returns ? ", over and over" : ""}${this.connects ? ", mostly connections" : ""}${this.refines ? ", a finer word" : ""}${this.empties ? ", empties the note" : ""}${this.drops ? ", drops items" : ""}${this.ending === undefined ? "" : `, ends what is trashed as ${this.ending}`}${this.leaves && this.held.journaled ? ", leaves an edit sent again" : ""}${this.fills ? ", fills in a note" : ""}${this.separates ? ", takes a status apart" : ""}${this.states ? ", states what a create finds" : ""}${this.restarts ? ", starts a status again" : ""}${this.allowsMore ? ", of one list by a type that allows more" : ""}${this.movesBoth ? ", moved on both sides" : ""}${this.timesMoves ? "" : ", moves untimed"}${this.own === undefined ? "" : ", a list of Marfa's own"}${this.parts ? ", with parts missing" : ""}${this.keeps ? ", keeps what is trashed" : ""}${this.makes ? `, made in Marfa on ${this.onto}${this.asText ? " with the status as text" : ""}` : ""}${this.held.revive === undefined ? "" : ", revives"}, ${this.restores} on a restore${this.rereads ? "" : " from what a run read"}`,
    );
  }

  static async run(seed: number): Promise<Sequence> {
    const harness = await Harness.create();
    // One clock, so what a create says of when it was sent can be compared.
    harness.clock.now = () => new Date(harness.server.time);
    const one = new Sequence(harness, seed);
    try {
      await one.play();
    } catch (error) {
      one.record(`threw ${String(error)}`);
      // Marfa can refuse to hold what a fault made of a value.
      if (one.found.length === 0) {
        if (histories === undefined) throw error;
        one.threw = String(error);
      }
    } finally {
      await harness.close();
    }
    return one;
  }

  // What only a comparison of two histories reads.
  private record(what: string, of?: unknown): void {
    if (histories === undefined) return;
    this.steps.push(
      `  ${what}${of === undefined ? "" : ` ${JSON.stringify(of, ordered)}`}`,
    );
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

  private madeNow(): Pick<Thing, "changed" | "dated"> {
    const at = this.now();
    return { changed: at, dated: at };
  }

  private touch(one: Thing, names: readonly string[] = []): void {
    one.changed = this.now();
    const isMove = names.length > 0 && names.every((name) => name === list);
    if (!isMove || this.timesMoves) one.dated = one.changed;
  }

  // The whole item, or all but a field that could not be read this time, which
  // the row then holds from an earlier one. Of one read to compare some fields,
  // the kit takes nothing else.
  private entry(
    one: Thing,
    compared?: ReadonlySet<string>,
    isDeleted = false,
  ): Entry {
    const at = this.now();
    // The answer to a trash is whole, since what it leaves out would read as changed
    // by the first read after it.
    const keeps =
      compared === undefined &&
      ((this.chance(0.15) && this.faulty) || this.unnoted.has(one.id)) &&
      !one.fresh &&
      (one.open || this.held.revive === undefined);
    const kept = !keeps
      ? []
      : this.unnoted.has(one.id)
        ? ["note"]
        : [this.pick(this.fields)];
    if (keeps) this.left.add(one.id);
    const value = (name: string) => {
      const unit = one.units.get(name);
      return this.on && (compared === undefined || compared.has(name))
        ? unit?.stated(at, isDeleted)
        : unit?.value("service");
    };
    const given = (name: string) => {
      const held = value(name);
      if (held === "" && this.chance(0.5)) return "";
      return held === noStatus || held === ""
        ? null
        : held === undefined
          ? held
          : inService(held);
    };
    const note = this.on && !kept.includes("note") && value("note");
    if (note !== false && this.strays.get(one)?.value === note)
      this.strays.delete(one);
    return {
      source_id: linkOf(one),
      properties: {
        ...Object.fromEntries(
          this.fields
            .filter((name) => !kept.includes(name))
            .map((name) => [name, given(name)]),
        ),
        ...(this.ending !== undefined &&
          !one.open &&
          !kept.includes("status") && { status: this.ending }),
        vendor_id: linkOf(one),
      },
      ...(kept.length > 0 && { keep: kept }),
      connections: this.connected(one, value, compared !== undefined),
      tags: tagNames.filter((name) => value(name) === true),
      favorite: value(favorite) === true,
      ...(this.timed && { changed_at: new Date(one.dated).toISOString() }),
    };
  }

  // Every connection of each type, but for a type that could not be read now.
  private connected(
    one: Thing,
    value: (name: string) => Value | undefined,
    compared: boolean,
  ): Entry["connections"] {
    const skipped =
      !compared && this.faulty && !one.fresh && this.chance(0.1)
        ? this.pick([inList, nearTo])
        : undefined;
    if (skipped !== undefined) this.left.add(one.id);
    const to = (id: string) => ({ type: noteType.id, id });
    return {
      ...(skipped !== inList && {
        [inList]: [value(list)].flatMap((at) =>
          typeof at === "string" && at !== none ? [to(at)] : [],
        ),
      }),
      ...(skipped !== nearTo && {
        [nearTo]: places.filter((at) => value(at) === true).map(to),
      }),
    };
  }

  // No run has yet to take up a change of the mapping.
  private get isSettled(): boolean {
    return (
      this.on &&
      !this.begins &&
      this.noteAt === this.notePlace &&
      this.harness.server.mapping.rewrites.length === 0
    );
  }

  private get hasStatus(): boolean {
    return this.remaps || this.makes;
  }

  private get fields(): (typeof fields)[number][] {
    return fields.filter((name) => this.hasStatus || name !== "status");
  }

  private mapOnto(): void {
    this.harness.server.mapping.kinds["entry"] = {
      enabled: this.on,
      target_type: this.onto,
      ...(this.makes && { owner_items: this.choosesOwners }),
      ...(this.onto === other && {
        fields: {
          title: { from: "title" },
          [this.notePlace]: { from: "note" },
          link: { from: "link" },
          [this.asText ? "progress" : "status"]: { from: "status" },
        },
      }),
    };
    this.harness.server.mapping.version += 1;
  }

  private placeOn(row: Row, name: string): string {
    if (row.type !== other) return name;
    if (name === "status" && this.asText) return "progress";
    return name === "note" ? this.noteAt : name;
  }

  // The service isn't told of it as a status of the other type.
  private isInexact(status: Value): boolean {
    return status === noStatus || (status === "started" && !this.asText);
  }

  private isLeft(row: Row | undefined): boolean {
    return row?.type === other && this.onto !== other;
  }

  private rewriteNames(row: Row): boolean {
    return Object.entries(this.harness.problems()).some(
      ([key, message]) =>
        key.startsWith("rewrite:") &&
        (message.includes(row.id) || / and \d+ more\b/.test(message)),
    );
  }

  // As the kind reads it, or none until a run fills its new place.
  private shown(row: Row, name: string): Value | undefined {
    const value = row.properties[this.placeOn(row, name)];
    return value === doing
      ? "started"
      : typeof value === "string"
        ? value
        : name === "status"
          ? noStatus
          : name === "note" && (this.empties || this.fills)
            ? ""
            : undefined;
  }

  // On the other type, "done" stands for either word that ends an item.
  private readAs(row: Row, name: string, unit: Unit): Value | undefined {
    const value = this.shown(row, name);
    if (!this.drops || name !== "status" || value !== "done") return value;
    if (row.type !== other) return value;
    return [unit.value("service"), unit.value("marfa")].find(isEnd) ?? value;
  }

  private areEnds(status: Unit): boolean {
    return isEnd(status.value("marfa")) && isEnd(status.value("service"));
  }

  private idOf(row: string | undefined): string {
    return [...this.things.values()].find((one) => one.row === row)?.id ?? "";
  }

  private row(one: Thing) {
    const { rows } = this.harness.server;
    return (
      rows.find(({ id }) => id === one.row) ??
      rows.find(
        ({ id, properties }) =>
          properties["vendor_id"] === linkOf(one) && !this.twins.has(id),
      )
    );
  }

  // Makes an item that the service takes for one it holds, or edits, trashes or
  // purges the last one made.
  private twin(): void {
    const { server } = this.harness;
    if (!this.twinned || !this.on || this.twinDraw() < 0.5) return;
    const [id, twin] = [...this.twins].at(-1) ?? [];
    if (id !== undefined && twin !== undefined && this.twinDraw() < 0.7) {
      const way = this.twinDraw();
      const { state } = server.byId(id);
      if (way < 0.2) this.dropTwin(id);
      else if (state === "trashed") server.restore(id);
      else if (way < 0.5) server.trash(id);
      else server.edit(id, { title: `twin ${String((this.made += 1))}` });
      this.steps.push(`marfa changes the twin of ${twin.id}`);
      return;
    }
    const all = [...this.things.values()].filter((one) => {
      const row = this.row(one);
      // Where two of the owner's items hold a link, neither syncs.
      return (
        one.open &&
        !one.fresh &&
        one.isOwners !== true &&
        row?.state === "active" &&
        row.id === one.row
      );
    });
    const left = all.filter((one) => this.isLeft(this.row(one)));
    const from = left.length > 0 ? left : all;
    const one = from[Math.floor(this.twinDraw() * from.length)];
    const row = one && this.row(one);
    if (one === undefined || row === undefined) return;
    // Marfa copies the link too where the type holds it as a plain property.
    const { id: made } =
      this.onto === other && row.type === other
        ? server.conflictedCopy(row.id, { title: "twin" })
        : server.insert(undefined, { title: "twin" }, testType.id, "person");
    server.setTags(made, []);
    this.twins.set(made, one);
    this.steps.push(`marfa makes a twin of ${one.id}`);
  }

  // Makes an item in Marfa, puts one in the bin or takes it out, deletes one for
  // good, or removes one with the data of its app.
  private changeMine(): void {
    if (!this.on) return;
    const { server } = this.harness;
    if (this.mineDraw() < 0.2) {
      const thing = `made in marfa ${String(this.mine.size + 1)}`;
      const { id } = server.insert(
        undefined,
        { title: thing },
        this.onto,
        "person",
      );
      this.mine.set(id, {
        thing,
        atService: false,
        unanswered: false,
        removed: false,
      });
      this.steps.push(`marfa makes ${thing}`);
    }
    for (const [id, one] of this.mine) {
      const row = server.rows.find((each) => each.id === id);
      const way = this.mineDraw();
      if (row === undefined || (way > 0.5 && !one.unanswered)) continue;
      this.now();
      if (one.unanswered && way > 0.5) {
        if (row.state === "trashed") server.restore(id);
        server.removeWithApp(id);
        one.removed = true;
        this.steps.push(`marfa removes ${one.thing} with an app's data`);
      } else if (row.state === "trashed") {
        if (way < 0.3) server.restore(id);
        else {
          server.purgeById(id);
          if (
            one.isTheirs === true &&
            typeof row.properties["vendor_id"] === "string"
          )
            this.unsaid.set(one.thing, {
              one: { id: one.thing, open: true },
              row: id,
            });
        }
        this.steps.push(
          `marfa ${way < 0.3 ? "restores" : "purges"} ${one.thing}`,
        );
      } else if (way < 0.2) {
        server.trash(id);
        this.steps.push(`marfa trashes ${one.thing}`);
      } else if (way < 0.35) {
        server.removeWithApp(id);
        one.removed = true;
        this.steps.push(`marfa removes ${one.thing} with an app's data`);
      }
    }
  }

  // Purges what no run is to send: an item of a kind that is off, or one that a
  // person made on a type that its kind has left.
  private purgeUnsent(): void {
    const { server } = this.harness;
    if (this.purgeDraw() > 0.3) return;
    for (const [id, one] of this.forgotten) {
      this.forgotten.delete(id);
      if (server.rows.some((row) => row.id === id))
        this.purgeInSilence(id, one);
    }
    if (this.on) return;
    const one = [...this.things.values()].find(
      (each) =>
        !each.fresh &&
        each.open &&
        each.unmade === undefined &&
        this.row(each)?.state === "active",
    );
    const row = one && this.row(one);
    if (one === undefined || row === undefined) return;
    one.kept = true;
    this.purgeInSilence(row.id, one);
  }

  private purgeInSilence(row: string, one: Thing): void {
    const { server } = this.harness;
    this.now();
    server.trash(row);
    server.purgeById(row);
    this.unsaid.set(linkOf(one), { one, row });
    this.steps.push(`marfa purges ${one.id}, which isn't to be sent`);
  }

  private takeMine({ kind, item }: Change, one: Mine): string | undefined {
    const failing =
      this.faulty && this.mineDraw() < 0.4
        ? this.mineDraw() < 0.5
          ? "after"
          : "killed"
        : undefined;
    this.steps.push(
      `  sent ${kind} ${one.thing}${failing === undefined ? "" : `, fails ${failing}`}`,
    );
    // With no link, a connector finds only the like of it, and leaves that.
    const deletes =
      (kind === "trashed" || kind === "purged") &&
      (one.isTheirs !== true ||
        typeof item.properties["vendor_id"] === "string");
    if (deletes && one.atService && (one.removed || one.isTheirs === true))
      this.found.push([
        "an item deleted at the service that nobody deleted",
        `${one.thing}: ${kind}`,
      ]);
    if (kind === "created" && !one.atService && failing !== undefined)
      one.isTheirs = this.mineDraw() < 0.3;
    if (kind === "created" || kind === "restored") one.atService = true;
    if (deletes) one.atService = false;
    one.unanswered = failing !== undefined;
    if (failing === "killed") this.down = true;
    if (failing === "after") throw new Unreachable("no answer");
    return kind === "created" ? one.thing : undefined;
  }

  private dropTwin(id: string): void {
    this.harness.server.purgeById(id);
    this.twins.delete(id);
  }

  private named(item: Change["item"]): Thing | undefined {
    const link = String(item.properties["vendor_id"]);
    const made = [...this.things.values()].find((one) => one.row === item.id);
    if (made?.unmade !== undefined) return made;
    return [...this.things.values()].find(({ links }) => links.includes(link));
  }

  // One made again with no answer is not handed over until its row has its name.
  private isShown(one: Thing): boolean {
    if (one.unmade !== undefined) return false;
    if (this.restores !== "made again") return true;
    const row = this.row(one);
    return (
      one.open &&
      (row === undefined || row.properties["vendor_id"] === linkOf(one))
    );
  }

  private unlist(): void {
    const read = [...this.things.values()].filter(({ fresh }) => !fresh);
    const one = read[Math.floor(this.listDraw() * read.length)];
    if (one === undefined) return;
    const isListed = this.listDraw() < 0.5;
    (isListed ? this.unnoted : this.unlisted).add(one.id);
    this.steps.push(
      `the service stops listing ${isListed ? "the note of " : ""}${one.id}`,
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
    if (one === undefined || this.restores === "reopened") return;
    this.look();
    if (one.open) {
      // Made by a try whose answer was lost. The kit hands it the status that a
      // person has set since, and any other edit goes after it.
      const { status } = change.item.properties;
      if (
        this.restores === "made again" &&
        change.statusAsAgreed !== true &&
        typeof status === "string"
      )
        unitOf(one, "status").sent(status, true);
      return;
    }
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
    this.touch(one);
    if (this.restores === "made again") {
      one.links.push(this.held.gone?.get(change.item.id) ?? one.id);
      for (const [name, unit] of one.units) {
        const given = change.item.properties[name];
        // A status with no exact pair isn't among them, so the service gives what
        // it kept of the item before its trash, unless a person cleared it.
        const isEmptied = name === "note" && this.empties;
        const kept = isField(name) && typeof given !== "string" && !isEmptied;
        const isRestarted =
          this.restarts &&
          kept &&
          name === "status" &&
          !change.changed.has(name);
        const value = kept
          ? name === "status" && change.changed.has(name)
            ? noStatus
            : isRestarted
              ? "open"
              : unit.value("service")
          : isConnection(name)
            ? connectedIn(change, name)
            : isField(name)
              ? typeof given === "string"
                ? given
                : ""
              : name === favorite
                ? change.favorite === true
                : change.tags?.added.includes(name) === true;
        // A connector keeps the word of an item whose service needs one.
        if (
          !one.waited &&
          !isRestarted &&
          unit.losesTheirs(value, this.rereads)
        ) {
          const theirs = unit.value("service");
          const target = name === list ? String(theirs) : name;
          const said = `${name}: made again as ${String(value)}, not ${String(theirs)}`;
          if (isConnection(name) && theirs !== false && this.isBinned(target))
            this.apart.set(
              `restored-apart:${change.item.id}:${name === list ? inList : nearTo}`,
              [one, said],
            );
          else if (theirs !== unheld)
            this.find(one, lostAs(name, "service"), said);
        }
        unit.remade(value, failing === undefined);
        unit.isRestarted = isRestarted;
      }
    }
    if (failing === "killed") this.down = true;
    if (failing === "after") throw new Unreachable("no answer");
  }

  // Finds what an earlier try made, by the request it kept or by the item's mark.
  private create(change: Change): string {
    const one = this.named(change.item);
    if (one === undefined) {
      // Asked again by the request it kept, once the row has its link, or for one
      // that the kind left, and came back to.
      const made = [...this.things.values()].find(
        ({ row }) => row === change.item.id,
      );
      return made === undefined ? `v-${change.item.id}` : linkOf(made);
    }
    if (one.unmade === undefined)
      throw new Error(`${change.item.id} is made twice`);
    this.look();
    const isStarting =
      this.separates ||
      (this.fills && areAlike(unitOf(one, "note").value("marfa"), noStatus));
    const failing =
      this.failing === "refused"
        ? undefined
        : (this.failing ??
          (isStarting && this.faulty && !one.open && this.chance(0.7)
            ? "after"
            : undefined));
    this.failing = undefined;
    const asks = Object.fromEntries(
      this.fields.map((name): [string, Value] => {
        const value = change.item.properties[name];
        return [name, typeof value === "string" ? value : noStatus];
      }),
    );
    // Asked for one that the kit knows no try of, a connector looks for none, and
    // its service brings what it holds up to date.
    const isKnown =
      this.held.journaled === true || change.attempted !== undefined;
    const isKept = isKnown && (this.held.journaled === true || one.open);
    const asked = (isKept ? one.unmade.asked : undefined) ?? asks;
    this.steps.push(
      `  asked to make ${one.id}: ${Object.entries(asked)
        .map(([name, value]) => `${name}=${String(value)}`)
        .join(", ")}${failing === undefined ? "" : `, fails ${failing}`}`,
    );
    one.unmade.asked = asked;
    this.foundAt = one.open ? one.dated : undefined;
    this.making.add(one);
    if (failing === "limited") throw this.busy();
    if (failing === "before") throw new Unreachable("not sent");
    const isNew = !one.open;
    this.finds = !isNew && !this.held.journaled && isKnown ? one : undefined;
    if (isNew || !isKnown) {
      one.open = true;
      this.touch(one);
      for (const [name, value] of Object.entries(asked)) {
        const unit = unitOf(one, name);
        if (name === "status" && this.separates && isNew) {
          unit.startsApart("open");
          if (areAlike(value, noStatus)) continue;
          // The second request goes only once the row is linked.
          if (failing === undefined) unit.sent(value, true, true);
          continue;
        }
        // It starts an item with no status as open.
        if (areAlike(value, noStatus))
          unit.starts(
            name === "status"
              ? "open"
              : name === "note" && this.fills
                ? `${one.id} filled in`
                : noStatus,
          );
        else if (unit.value("service") !== value || unit.waits())
          unit.sent(value, true, true);
      }
    }
    // No read has handed it over, however long ago it was made.
    this.again.add(one.id);
    if (failing === "killed") this.down = true;
    if (failing !== undefined) one.isDoubted = true;
    if (failing === "after") throw new Unreachable("no answer");
    return one.id;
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
      if (row.properties["vendor_id"] === one.id) delete one.unmade;
      if (row.id !== one.row) {
        // Made anew, as the service changed what a purge was yet to delete.
        if (one.row !== undefined)
          Object.assign(one, { fresh: true, early: false, kept: false });
        one.row = row.id;
        for (const unit of one.units.values()) unit.settle();
      }
      const tags = this.harness.server.tags.get(row.id) ?? [];
      for (const [name, unit] of one.units) {
        if (name === "note" && this.emptied.has(one)) continue;
        const value = isField(name)
          ? this.readAs(row, name, unit)
          : isConnection(name)
            ? this.drawn(row, name)
            : tags.includes(name);
        if (value !== undefined) unit.carried("marfa", value);
      }
    }
  }

  private isBinned(target: string): boolean {
    const { rows } = this.harness.server;
    return rows.find(({ source_id: id }) => id === target)?.state === "trashed";
  }

  private binPart(): void {
    const target = this.pick([...lists, ...places]);
    const { server } = this.harness;
    const { id } = server.row(target);
    if (this.isBinned(target)) server.restore(id);
    else server.trash(id);
    this.steps.push(
      `marfa ${this.isBinned(target) ? "trashes" : "restores"} ${target}`,
    );
  }

  // Marfa can hold all that the service names again, but for an item in the bin.
  private mendParts(): void {
    for (const target of [...lists, ...places])
      if (this.isBinned(target)) {
        this.harness.server.restore(this.harness.server.row(target).id);
        this.steps.push(`marfa restores ${target}`);
      }
    for (const one of this.things.values())
      if (
        this.row(one)?.state === "active" &&
        unitOf(one, list).value("service") === unheld
      )
        this.edit("service", { id: one.id, name: list }, "L1");
  }

  private targets(row: Row, type: string): string[] {
    const { server } = this.harness;
    return server
      .targetsOf(row.id, type)
      .filter((id) => id !== this.own)
      .map((id) => String(server.byId(id).properties["vendor_id"]));
  }

  private drawn(row: Row, name: string): Value {
    return name === list
      ? this.targets(row, inList).join(" and ") || none
      : this.targets(row, nearTo).includes(name);
  }

  // As a person does: one connection moved, or each removed and drawn.
  private draw(row: Row, name: string, value: Value): void {
    const { server } = this.harness;
    const [type, target] =
      name === list ? [inList, String(value)] : [nearTo, name];
    const held = server.edges.find(
      (edge) =>
        edge.from_id === row.id &&
        edge.edge_type === type &&
        edge.to_id !== this.own &&
        (name === list || edge.to_id === server.row(name).id),
    );
    const draws = value !== none && value !== false;
    const isMoved = held !== undefined && draws && this.chance(0.5);
    if (isMoved && !(name === list && this.allowsMore)) {
      server.updateEdge(held.id, { to_id: server.row(target).id });
      return;
    }
    if (held !== undefined) server.removeEdge(held.id);
    if (draws) server.drawEdge(row.id, server.row(target).id, type);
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
    if (one.unmade !== undefined && named !== undefined && !isField(named.name))
      return;
    this.look();
    const name =
      named?.name ??
      this.pick(
        one.unmade !== undefined
          ? this.fields
          : this.returns && this.chance(0.5)
            ? ["status"]
            : (this.refines || this.empties) && this.chance(0.5)
              ? ["note"]
              : this.connects && this.chance(0.7)
                ? [list, ...places]
                : [
                    ...this.fields,
                    ...this.fields,
                    ...tagNames,
                    favorite,
                    list,
                    ...places,
                  ],
      );
    if (side === "marfa" && name === "note" && this.noteAt !== this.notePlace)
      return;
    // Nobody draws a connection to what is in the bin.
    if (side === "marfa" && this.isBinned(name)) return;
    const unit = unitOf(one, name);
    const now = unit.value(side);
    const before = unit.before(side);
    const undo = before !== undefined && before !== now && this.chance(0.3);
    this.made += 1;
    if (given === now) return;
    const special = [
      ...(this.refines && side === "marfa" ? [finer] : []),
      ...(this.empties ? [""] : []),
    ].filter((one) => name === "note" && one !== now);
    const picked =
      given ??
      (special.length > 0 && !undo && this.chance(0.5)
        ? this.pick(special)
        : name === list
          ? undo
            ? before
            : this.pick(
                [
                  ...lists.filter(
                    (at) => side === "service" || !this.isBinned(at),
                  ),
                  none,
                  ...(side === "service" && this.parts ? [unheld] : []),
                ].filter((at) => at !== now),
              )
          : !isField(name)
            ? now !== true
            : undo
              ? before
              : name === "link"
                ? `https://${side}.example/${String(this.made)}`
                : name === "status" || (name === "note" && this.repeats)
                  ? this.pick([
                      ...words.filter((word) => word !== now),
                      ...(this.drops &&
                      name === "status" &&
                      side === "service" &&
                      now !== dropped
                        ? [dropped]
                        : []),
                      ...(name === "status" && side === "marfa"
                        ? [noStatus]
                        : []),
                    ])
                  : `${side} ${String(this.made)}`);
    const value = side === "service" ? inService(picked) : picked;
    if (side === "service" && areAlike(value, now)) return;
    if (side === "marfa" && name === list && this.isBinned(String(value)))
      return;
    // The two words that end an item are one under the other mapping, so neither
    // side's own over the other's is a change.
    if (
      this.drops &&
      name === "status" &&
      ((side === "marfa" && value === dropped) ||
        ((this.onto === other || row.type === other) &&
          isEnd(value) &&
          isEnd(unit.value(side === "marfa" ? "service" : "marfa")) &&
          unit.value("marfa") !== unit.value("service")) ||
        (side === "marfa" && value === "done" && now === dropped))
    )
      return;
    // A service that starts an item at a status has no way to clear it, and no run
    // can tell a note cleared before it was ever read from none.
    if (side === "service" && value === noStatus) return;
    if (side === "service" && value === "" && one.unmade !== undefined) return;
    unit.set(side, value, this.now());
    if (side === "marfa") {
      unit.aside = undefined;
      const inexact =
        name === "status" &&
        this.isInexact(value) &&
        (this.onto === other || row.type === other);
      if (name === "status")
        unit.clearedOn = value === noStatus ? row.type : undefined;
      if (!this.on || inexact) unit.setAside();
      if (this.begins) unit.asides.add((unit.unmade = value));
      if ((this.begins || !this.on) && !isField(name))
        unit.asides.add((unit.aside = value));
      // Set where no run had filled the place, beside the service's own.
      if (name === "note" && this.shown(row, name) === undefined)
        unit.disputed = true;
    }
    one.early ||= one.fresh && (side === "marfa" || !isField(name));
    if (side === "service") this.touch(one, [name]);
    else if (isConnection(name)) this.draw(row, name, value);
    else if (isField(name))
      this.harness.server.edit(row.id, {
        [this.placeOn(row, name)]:
          value === noStatus || (value === "" && this.chance(0.5))
            ? null
            : name === "status" &&
                value === "started" &&
                row.type === other &&
                !this.asText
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

  private moveOnBoth(): void {
    if (!this.movesBoth || this.moveDraw() < 0.4) return;
    const all = [...this.things.values()];
    const one = all[Math.floor(this.moveDraw() * all.length)];
    if (one === undefined) return;
    const sides: Side[] = ["marfa", "service"];
    if (this.moveDraw() < 0.5) sides.reverse();
    for (const side of sides) this.edit(side, { id: one.id, name: list });
  }

  // A person puts an item in the list that the service doesn't take, beside the
  // one it is in or out of that, or takes it out again.
  private useOwn(): void {
    if (this.own === undefined || this.moveDraw() < 0.5) return;
    const { server } = this.harness;
    const all = [...this.things.values()];
    const one = all[Math.floor(this.moveDraw() * all.length)];
    const row = one && this.row(one);
    if (one === undefined || row?.state !== "active") return;
    const held = server.edges.find(
      ({ from_id: from, to_id: to }) => from === row.id && to === this.own,
    );
    this.now();
    if (held === undefined) server.drawEdge(row.id, this.own, inList);
    else server.removeEdge(held.id);
    this.steps.push(
      `marfa ${held === undefined ? "puts" : "takes"} ${one.id} ${held === undefined ? "in" : "out of"} its own list`,
    );
    if (held === undefined && this.moveDraw() < 0.5)
      this.edit("marfa", { id: one.id, name: list }, none);
  }

  // Turns the kind off or on, or maps it anew, but for a mapping that leaves rows
  // on a type it no longer names, where nothing of theirs is carried. A note that
  // is emptied and one that its new field has yet to take read alike.
  private remap(): void {
    const { mapping } = this.harness.server;
    if (this.on && this.noteAt !== this.notePlace) return;
    const waiting = this.on && mapping.rewrites.length > 0;
    // One that a run has yet to look at.
    if (waiting && ![...this.things.values()].some(({ waited }) => waited))
      return;
    const active = [...this.things.values()].every(
      (one) => (this.row(one)?.state ?? "active") === "active",
    );
    const ways = [
      ...(active && !this.restored && !this.returns ? ["off"] : []),
      ...(this.onto === other
        ? active && this.returns
          ? ["back"]
          : [
              ...(this.empties ? [] : ["to another field"]),
              ...(active ? ["back"] : []),
            ]
        : active && this.returns
          ? ["with its rows"]
          : ["onto another type", ...(active ? ["with its rows"] : [])]),
    ];
    if (ways.length === 0) return;
    const way = !this.on ? "on" : waiting ? "with its rows" : this.pick(ways);
    if (waiting && this.onto === other) return;
    if (this.listDraw() < 0.5) this.unlist();
    for (const id of this.twins.keys()) this.dropTwin(id);
    this.look();
    if (way === "back") this.forgetOwners();
    for (const one of this.things.values()) {
      const row = this.row(one);
      const note = unitOf(one, "note");
      // A move that waits as its kind is turned off isn't sent once it is on.
      if (way === "off" && one.row !== undefined)
        one.kept ||= one.open !== (row?.state === "active");
      for (const unit of one.units.values()) {
        unit.mapped();
        if (way === "off") unit.turnedOff();
      }
      if (way === "off")
        for (const [name, unit] of one.units)
          if (isField(name)) unit.setAside();
          else if (
            unit.value("marfa") !== unit.value("service") ||
            unit.waits()
          )
            unit.asides.add((unit.aside = unit.value("marfa")));
      if (way === "back" || way === "with its rows") this.strays.delete(one);
      if (way.endsWith("type") || way.endsWith("rows")) {
        const status = unitOf(one, "status");
        if (this.isInexact(status.value("marfa")))
          status.setAside(one.unmade !== undefined);
        if (this.drops && this.areEnds(status)) {
          const disputed = status.disputed || status.contested();
          status.settle();
          status.disputed = disputed;
        }
      }
      if (way !== "to another field" || row?.type !== other) continue;
      if (one.unmade !== undefined) {
        this.moveUnmade(one, note, row);
        continue;
      }
      note.setAside();
      // An edit over what stood there before the mapping filled it isn't named.
      if (note.aside !== undefined && one.standing === undefined)
        this.strays.set(one, { place: this.noteAt, value: note.aside });
      note.aside = undefined;
      // A run that stopped may leave it to the next to say so.
      const disputed = note.disputed || note.contested();
      note.settle();
      note.disputed = disputed;
      if (note.value("service") === noStatus) this.empty(one, note, row);
    }
    if (way === "on" || way === "off") this.on = this.begins = way === "on";
    else if (way === "to another field") this.notePlace = this.otherPlace;
    else this.onto = way === "back" ? testType.id : other;
    if (this.onto !== other) this.notePlace = "note";
    this.mapOnto();
    if (way === "back" || way === "with its rows")
      mapping.rewrites.push({
        number: mapping.version,
        version: mapping.version,
        kinds: ["entry"],
        requested_at: new Date(this.now()).toISOString(),
      });
    this.harness.server.saveMapping();
    this.steps.push(`the owner maps the kind ${way}`);
  }

  // What a person made on the type that the kind leaves is theirs, and stays there
  // with nothing carried either way, a purge included.
  private forgetOwners(): void {
    for (const one of [...this.things.values()]) {
      const { type } = this.row(one) ?? { type: other };
      if (one.isOwners !== true || type !== other) continue;
      this.things.delete(one.id);
      this.strays.delete(one);
      if (one.row !== undefined && one.unmade === undefined && one.open)
        this.forgotten.set(one.row, one);
    }
  }

  // The note stays in the field that the mapping leaves. A create that was kept
  // before it holds the note, and so does an item that was made with no answer. Any
  // other is sent without one.
  private moveUnmade(one: Thing, note: Unit, row: Row): void {
    const held = row.properties[this.noteAt];
    const value = typeof held === "string" ? held : noStatus;
    const { asked } = one.unmade ?? {};
    // One that stood there before the mapping filled the field isn't named.
    if (
      asked !== undefined &&
      value !== asked["note"] &&
      value !== one.standing
    )
      this.strays.set(one, { place: this.noteAt, value });
    note.settle();
    this.empty(one, note, row);
  }

  // The service holds no note to fill the new field with, so what a person has
  // there stands until one side changes it.
  private empty(one: Thing, note: Unit, row: Row): void {
    one.standing = row.properties[this.otherPlace];
    if (this.strays.get(one)?.place === this.otherPlace)
      this.strays.delete(one);
    note.carried("marfa", noStatus);
    this.emptied.add(one);
  }

  private get otherPlace(): string {
    return this.notePlace === "note" ? "summary" : "note";
  }

  // Trashes an item in Marfa, restores one or purges one, with an edit beside it
  // on either side. Nobody changes at the service what a trash closed there.
  private move(): void {
    const all = [...this.things.values()].filter(
      ({ unmade }) => unmade === undefined,
    );
    // Whatever is in the bin keeps the kind from being mapped back.
    const first = all.filter((one) => {
      const row = this.row(one);
      return this.isLeft(row) || (this.returns && row?.state === "trashed");
    });
    if (all.length === 0) return;
    const one = this.pick(first.length > 0 && this.chance(0.7) ? first : all);
    const row = this.row(one);
    const { server } = this.harness;
    if (row === undefined || !this.on) return;
    this.look();
    const purge = (): void => {
      server.purgeById(row.id);
      this.steps.push(`marfa purges ${one.id}`);
    };
    if (row.state === "active" && this.things.size > 2 && this.chance(0.05)) {
      server.removeWithApp(row.id);
      for (const link of [one.id, ...one.links]) this.removed.set(link, one);
      this.things.delete(one.id);
      this.steps.push(`marfa removes ${one.id} with an app's data`);
      return;
    }
    if (this.isLeft(row) && row.state === "trashed" && this.chance(0.4)) {
      purge();
      return;
    }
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
    if (trash && this.chance(0.3))
      this.edit("service", {
        id: one.id,
        name: this.pick([...tagNames, favorite, list, ...places]),
      });
    if (trash) server.trash(row.id);
    else server.restore(row.id);
    // Binned again before a run has seen it back.
    const again = !trash && this.held.revive !== undefined && this.chance(0.4);
    if (again) {
      this.now();
      server.trash(row.id);
    }
    this.restored ||= !trash;
    // The first run with the kind on again may agree the row as it stands.
    one.kept = this.begins;
    one.early ||= one.fresh;
    this.steps.push(
      `marfa ${trash ? "trashes" : "restores"} ${one.id}${again ? " and trashes it again" : ""}`,
    );
    // One that no run has agreed has no link to purge it by.
    if (trash && !one.fresh && this.things.size > 2 && this.chance(0.2))
      purge();
    beside();
  }

  private changeKept(): void {
    if (!this.keeps || !this.on) return;
    for (const one of this.things.values()) {
      const row = this.row(one);
      if (row === undefined || !one.open || one.fresh) continue;
      if (row.state === "active" && !this.restored && this.keptDraw() < 0.2) {
        this.now();
        this.harness.server.trash(row.id);
        one.kept = this.begins;
        this.steps.push(`marfa trashes ${one.id}, which the service may keep`);
      }
      if (!(one.kept || one.isDeclined) || row.state !== "trashed") continue;
      // A run is to read the change before the restore.
      if (this.keptDraw() < 0.6) {
        const names = [...one.units.keys()];
        const name = names[Math.floor(this.keptDraw() * names.length)];
        if (name !== undefined) this.edit("service", { id: one.id, name });
        continue;
      }
      if (this.isLeft(row) || this.keptDraw() < 0.2) continue;
      this.now();
      this.harness.server.restore(row.id);
      this.restored = true;
      one.kept = this.begins;
      this.steps.push(`marfa restores ${one.id}, which the service kept`);
    }
  }

  private take(change: Change): Entry | undefined {
    const deletes = change.kind === "trashed" || change.kind === "purged";
    const link = String(change.item.properties["vendor_id"]);
    if (deletes) this.unsaid.delete(link);
    const removed = this.removed.get(link);
    if (deletes && removed !== undefined)
      this.found.push([
        "an item deleted at the service that nobody deleted",
        `${removed.id} ${change.kind}`,
      ]);
    const one = this.named(change.item);
    if (one === undefined) return undefined;
    if (change.kind === "created") {
      const { foundAt } = this;
      if (this.answers === "none" || (foundAt !== undefined && !this.states))
        return undefined;
      if (foundAt === undefined) return this.entry(one);
      // What it sent as it was sent, so that the next read takes a change of it.
      const { asked = {} } = one.unmade ?? {};
      const isSent = (name: string): boolean =>
        !areAlike(asked[name] ?? noStatus, noStatus);
      const entry = this.entry(
        one,
        new Set([...one.units.keys()].filter((name) => !isSent(name))),
      );
      return {
        ...entry,
        properties: {
          ...entry.properties,
          ...Object.fromEntries(
            Object.entries(asked)
              .filter(([name]) => isSent(name))
              .map(([name, value]) => [name, inService(value)]),
          ),
        },
        ...(this.timed && { changed_at: new Date(foundAt).toISOString() }),
      };
    }
    this.look();
    const { id } = change.item;
    if (this.unanswered.delete(id) && change.kind === "updated") {
      this.steps.push(`  leaves what is sent again of ${one.id}`);
      throw new Declined("sent again", { leave: true });
    }
    if (this.restores === "made again" && !one.open && !deletes)
      throw new Refused("gone");
    const { failing } = this;
    this.failing = undefined;
    this.missed = failing === "before" || failing === "limited";
    if (
      this.leaves &&
      this.held.journaled === true &&
      change.kind === "updated" &&
      ["before", "after", "killed"].includes(failing ?? "")
    )
      this.unanswered.add(id);
    const sent: [string, Value][] = [
      ...[...change.changed].map((name): [string, Value] => [
        name,
        String(
          (change.item.properties[name] as Value | null | undefined) ??
            (name === "note" ? "" : noStatus),
        ),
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
      ...sentConnections(change),
    ];
    this.steps.push(
      `  sent ${change.kind} ${one.id}: ${sent.map(([name, value]) => `${name}=${String(value)}`).join(", ")}${failing === undefined ? "" : `, fails ${failing}`}`,
    );
    if (failing === "refused" && deletes) {
      one.kept = true;
      throw new Refused("not allowed");
    }
    if (this.keeps && change.kind === "trashed" && this.keptDraw() < 0.7) {
      one.kept = true;
      const isDeclined = this.keptDraw() < 0.7;
      one.isDeclined ||= isDeclined;
      this.steps.push(`  ${isDeclined ? "declines" : "refuses"} it`);
      if (isDeclined) throw new Declined("not allowed");
      throw new Refused("not allowed");
    }
    for (const [name, value] of sent)
      this.saved.push({ unit: unitOf(one, name), value });
    for (const { units } of this.things.values())
      for (const unit of units.values())
        if (unit.value("marfa") !== unit.value("service"))
          this.saved.push({ unit, value: unit.value("marfa") });
    if (failing === "limited")
      this.limited = sent.map(([name, value]) => [unitOf(one, name), value]);
    if (failing === "limited") throw this.busy();
    if (failing !== undefined && failing !== "refused")
      for (const [name, value] of sent)
        unitOf(one, name).unheard(value, this.now());
    if (failing === "before") throw new Unreachable("not sent");
    for (const [name, value] of sent) {
      const unit = unitOf(one, name);
      if (value === noStatus && unit.clearedOn !== testType.id)
        this.find(one, faults[1], `last cleared on ${String(unit.clearedOn)}`);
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
            : isConnection(name)
              ? "a connection sent that nobody drew"
              : "a tag or favorite sent that no one changed",
          `${name}: ${String(value)}`,
        );
      unit.sent(value, failing === undefined || failing === "refused");
    }
    // A restore of what the service kept changes nothing there.
    const isMoved = change.kind === "restored" ? !one.open : deletes;
    if (sent.length > 0 || isMoved)
      this.touch(
        one,
        change.kind === "updated" ? sent.map(([name]) => name) : [],
      );
    if (deletes || change.kind === "restored") one.open = !deletes;
    if (change.kind === "purged") this.things.delete(one.id);
    if (failing !== undefined && failing !== "refused")
      this.untaken.push(
        ...sent.map(([name, value]) => ({ id: one.id, name, value })),
      );
    if (failing === "killed") this.down = true;
    if (failing === "after") throw new Unreachable("no answer");
    // On a kind that revives, only this answer brings what the status is by now.
    const mustAnswer =
      this.keeps &&
      this.held.revive !== undefined &&
      change.kind === "restored";
    return this.answers === "whole" || mustAnswer
      ? this.entry(one, undefined, deletes)
      : undefined;
  }

  private async sync(faulty: boolean): Promise<void> {
    const { server } = this.harness;
    this.look();
    // The link of an item that a person purged is free for its twin to take.
    for (const [id, one] of this.twins)
      if (this.row(one) === undefined) this.dropTwin(id);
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
    const unreached = faulty && this.chance(0.15);
    this.held.preflight = unreached
      ? (inventory) => {
          this.record("vendor is asked before deletes", inventory);
          throw new Unreachable("the service is down");
        }
      : undefined;
    this.steps.push(
      `run${left === Infinity ? "" : `, cut off after ${String(left)} requests`}${unreached ? ", which can't reach the service" : ""}`,
    );
    this.down = false;
    this.began = this.now();
    this.saved = [];
    server.beforeAnswer = ({ method, path, query, body }) => {
      // A hold not let go keeps the next run from starting.
      if (path.endsWith("/hold")) return;
      if (method !== "GET" && !postedReads.test(path))
        this.record(`marfa ${method} ${path}?${query.toString()}`, body);
      if (left === 0) this.down = true;
      left -= 1;
      if (this.down)
        server.refuseWhere(`${method} ${path}`, () => true, 503, "unavailable");
      else if (faulty && this.chance(0.01)) this.edit("marfa");
    };
    this.apart = new Map();
    this.begins &&= this.on;
    const { begins } = this;
    this.making.clear();
    this.logged = this.harness.lines.length;
    const code = await this.harness.twoWay(this.held);
    this.record(
      `run ended ${String(code)}, conditions`,
      this.harness.problems(),
    );
    if (code !== 0) this.stoppedAt = this.now();
    // Linked, and stopped before anything was agreed: it goes as the row stands.
    if (code !== 0 && this.held.journaled !== true)
      for (const one of this.making)
        one.early ||= this.row(one)?.properties["vendor_id"] === one.id;
    if (code === 0) this.begins = this.restored = false;
    else
      for (const { unit, value } of this.saved) unit.unheard(value, this.now());
    server.beforeAnswer = undefined;
    server.stopRefusing();
    this.failing = undefined;
    if (code === 0 && this.on && server.mapping.rewrites.length === 0) {
      this.noteAt = this.notePlace;
      this.emptied.clear();
      // Filled by now, so what a person writes there next is an edit of it.
      for (const one of this.things.values())
        if (
          this.row(one)?.properties[this.notePlace] ===
          one.units.get("note")?.value("service")
        )
          delete one.standing;
    }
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
    server.advance(60_000);
    if (code === 0) {
      const waiting = JSON.stringify(this.harness.kept()["outbound"] ?? []);
      for (const one of this.things.values()) {
        one.fresh &&= !this.on;
        const waits = waiting.includes(JSON.stringify(one.id));
        const row = this.row(one);
        if (row?.state === "active") one.isDeclined = false;
        const isLeft = this.isLeft(row);
        one.waited ||= isLeft;
        for (const unit of one.units.values())
          unit.ended(
            waits || isLeft ? undefined : this.read,
            row?.state === "trashed",
            begins,
          );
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
    for (const [key, [one, said]] of this.apart)
      if (this.harness.problems()[key] === undefined || code !== 0)
        this.find(
          one,
          code === 0
            ? "the service's connection lost"
            : "the service's change lost in a conflict with no word",
          `${said}, with no word`,
        );
    this.said(code === 0);
    for (const [id, one] of this.twins)
      if (one.links.includes(String(this.harness.agreement(id)?.["link"])))
        this.found.push([
          "an item in Marfa that took another's link",
          `${one.id} is ${id} too`,
        ]);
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
      const [, isChange, id] =
        /the vendor's (change to )?status on (\S+) replaces/.exec(line) ?? [];
      if (id === undefined) continue;
      this.replaced.add(`${this.idOf(id)} status`);
      this.steps.push(`  logs ${line}`);
      const one = this.things.get(this.idOf(id));
      const status = one?.units.get("status");
      if (one === undefined || status === undefined) continue;
      if (isChange !== undefined) {
        if (status.isRestarted)
          this.find(
            one,
            "a person's edit lost to an older value",
            "status: replaced by where the service started it again",
          );
        continue;
      }
      // The rewrite gave the row the service's word, whatever was set before.
      status.aside = undefined;
      status.settle();
    }
    for (const [key, message] of Object.entries(this.harness.problems())) {
      this.steps.push(`  says ${key}: ${message}`);
      // It names three and counts the rest.
      if (key.startsWith("mapping-status-back:") && message.endsWith(" more"))
        for (const { id } of this.things.values())
          this.naming.add(`${id} status`);
      for (const one of this.things.values()) {
        const id = this.row(one)?.id;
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
              !one.waited &&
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
    for (const [key, message] of Object.entries(this.harness.problems()))
      if (/^(purges?-|declined:)/.test(key))
        for (const [link, { row }] of this.unsaid)
          if (
            key === "purges-let-go" ||
            [link, row].some((name) => message.includes(name)) ||
            / and \d+ more\b/.test(message)
          )
            this.unsaid.delete(link);
    for (const [key, message] of Object.entries(this.harness.problems())) {
      const [name, id] = key.split(":");
      const one = [...this.things.values()].find(({ row }) => row === id);
      if (name === undefined || one === undefined) continue;
      one.kept ||= name === "purge-unvouched";
      if (one.waited) continue;
      if (name.startsWith("move-"))
        this.saidMoved(one, `${key} ${message}`, ended);
      if (!/^(conflict-|put-back)/.test(name)) continue;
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
        // The other type's own word, which no service is told of.
        if (
          ended &&
          name !== "put-back" &&
          field === "status" &&
          !this.asText &&
          this.onto === other &&
          unit?.aside !== undefined &&
          this.isInexact(unit.aside)
        )
          this.find(
            one,
            "a condition that names an edit no one made",
            `${name} of ${field}, a word with no exact pair`,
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
        if (
          unit !== undefined &&
          !unit.raced &&
          !unit.disputed &&
          !unit.contested() &&
          !(one.isDoubted === true && unit.isStarted)
        )
          this.find(
            one,
            "a condition that names an edit no one made",
            `${name} of ${field}`,
          );
      }
    }
    this.saidLast = this.harness.problems();
  }

  private saidMoved(one: Thing, said: string, ended: boolean): void {
    this.words.add(`${one.id} ${list}`);
    const unit = unitOf(one, list);
    if (
      ended &&
      unit.setAt <= this.began &&
      unit.asides.size === 0 &&
      !unit.raced &&
      !unit.disputed &&
      !unit.contested() &&
      !unit.wasSetSinceBin() &&
      // A run hears of a move there, though Marfa can't show it.
      !unit.wasSet("service", unheld)
    )
      this.find(one, "a condition that names an edit no one made", said);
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
        this.stoppedAt > 0
          ? "a person's edit lost in a conflict with no word"
          : "an edit never sent that was replaced with no word",
        `${name}: ${String(aside)}, now ${String(held)}`,
      );
  }

  // What each side holds once three runs met no fault.
  private settled(): void {
    // Until then, the condition says that nothing there syncs.
    const waits = Object.keys(this.harness.problems()).some((key) =>
      /^(rewrite|mapping-former):/.test(key),
    );
    for (const [link, { one }] of waits ? [] : this.unsaid) {
      this.unsaid.delete(link);
      if (one.open)
        this.found.push([
          "a purge not sent of what the service holds, with nothing said",
          one.id,
        ]);
    }
    // Of an item in the bin, what was said of it stands until it is out again.
    const binned = new Set<string>();
    for (const [one, { place, value }] of this.strays) {
      const row = this.row(one);
      if (row?.state !== "active") continue;
      this.unsent(one, "note", value, row.properties[place]);
      if (row.properties[place] !== value) this.strays.delete(one);
    }
    for (const one of this.things.values()) {
      const row = this.row(one);
      const wantsOpen = row?.state === "active";
      const { rows } = this.harness.server;
      const links = rows
        .filter(
          ({ id, type }) =>
            (type === testType.id || type === other) && !this.twins.has(id),
        )
        .filter(({ properties }) =>
          one.links.includes(String(properties["vendor_id"])),
        );
      if (links.length > 1)
        this.find(
          one,
          "an item of the service's that is two in Marfa",
          links.map(({ type, state }) => `${type} ${state}`).join(", "),
        );
      if (row !== undefined && this.isLeft(row)) {
        this.checkLeft(one, row);
        continue;
      }
      // Any new one may be what a create with no answer made, so none comes in.
      const isHeld =
        row === undefined &&
        Object.keys(this.harness.problems()).some((key) =>
          key.startsWith("outbound-pending:"),
        );
      if (
        one.open !== wantsOpen &&
        !one.kept &&
        one.isDeclined !== true &&
        !isHeld
      )
        this.find(
          one,
          wantsOpen
            ? "an item closed at the service though its row is active"
            : "an item open at the service though its row is in the bin or purged",
          row?.state ?? "purged",
        );
      if (!wantsOpen || !one.open) {
        // Said in this round, which the next no longer knows.
        for (const [name, unit] of one.units)
          if (this.replaced.has(`${one.id} ${name}`)) unit.aside = undefined;
        binned.add(one.id);
        continue;
      }
      for (const [name, unit] of one.units) {
        const key = `${one.id} ${name}`;
        const [here, there] = [unit.value("marfa"), unit.value("service")];
        const field = isField(name);
        if (one.waited && here === there) unit.settle();
        // Restored since the service's user could move it.
        if (there === unheld) {
          unit.settle();
          continue;
        }
        const lose = (side: Side): void => {
          this.find(
            one,
            // The time of an item is of all its fields, so a change to another
            // makes what the service started this one with the later.
            one.isDoubted === true && this.words.has(key)
              ? "a change lost on an item whose create was cut off"
              : lostAs(name, side),
            `${name}: ${String(there)}, not ${String(unit.last(side)?.value)}`,
          );
        };
        const wanted = unit.wanted();
        if ((!field || this.naming.has(key)) && unit.asides.has(here))
          unit.aside ??= here;
        if (name === "note" && here !== there && one.standing === here) {
          unit.settle();
          continue;
        }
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
        // hold, as if they had set it, and it stands so in later rounds.
        const pair = `${String(here)}, ${String(there)}`;
        if (field && this.words.has(key) && unit.asides.size > 0)
          unit.apart = pair;
        if (unit.apart === pair) {
          unit.settle();
          continue;
        }
        if (!areAlike(here, there))
          this.find(
            one,
            isConnection(name)
              ? "connections that never agree"
              : !field
                ? "tags or a favorite that never agree"
                : this.delta && this.words.has(key)
                  ? "two sides that differ since a conflict was undone before it was sent"
                  : "two sides that never agree",
            `${name}: ${String(here)} here, ${String(there)} there`,
          );
        else if (!unit.raced) {
          const lost = wanted.filter(
            ({ value }) =>
              !areAlike(value, there) && !(field && value === unit.unmade),
          );
          if (
            here === coarser &&
            wanted.length > 0 &&
            wanted.every(({ value }) => value === finer)
          )
            this.find(
              one,
              "a finer value that its row lost",
              `${name}: ${coarser}, not ${finer}`,
            );
          if (unit.lostToNothing()) lose("service");
          else if (
            wanted.length > 0 &&
            lost.length === wanted.length &&
            // Set before a run had filled its field, and said to be replaced, or
            // undone as a run settled it, and said to be kept.
            !(unit.disputed && (this.replaced.has(key) || this.words.has(key)))
          )
            for (const { side } of lost) lose(side);
          else if (
            // Taken out of its list, it is out by the other's move too, and one
            // that both sides moved it to is no longer either's alone.
            (field ||
              (name === list &&
                lost.some(
                  ({ value, reached }) => value !== none && !reached,
                ))) &&
            lost.length > 0 &&
            !this.words.has(key) &&
            // Set alike on both sides before any run could agree it.
            !(
              one.isDoubted === true &&
              lost.every(
                ({ side, value }) =>
                  side === "service" && unit.wasSet("marfa", value),
              )
            ) &&
            !wanted.some((one) =>
              lost.some((other) => follows(one, other, "beneath")),
            )
          )
            this.find(
              one,
              !field && this.stoppedAt === 0
                ? "a move lost to another with no word"
                : one.isDoubted === true &&
                    wanted.some(({ at }) => at > this.stoppedAt)
                  ? "a change lost with no word on an item whose create got no answer"
                  : lost[0]?.side === "marfa"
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
      one.waited = false;
      one.isDoubted = false;
    }
    this.words = new Set(
      [...this.words].filter((key) => binned.has(key.split(" ")[0] ?? "")),
    );
    this.replaced = new Set();
    this.stoppedAt = 0;
  }

  // What a rewrite left where it was, once three runs met no fault.
  private checkLeft(one: Thing, row: Row): void {
    // Says that none of the rows there sync, and how to have them moved.
    if ("mapping-former:entry" in this.harness.problems()) return;
    const status = unitOf(one, "status");
    const [here, there] = [status.value("marfa"), status.value("service")];
    const said = `${row.state}, ${String(here)} here, ${String(there)} there`;
    const wantsOpen = row.state === "active";
    if (one.open !== wantsOpen && !one.kept && one.isDeclined !== true)
      this.find(
        one,
        wantsOpen
          ? "an item closed at the service though its row is active"
          : "an item open at the service though its row is in the bin or purged",
        said,
      );
    if (wantsOpen && !this.rewriteNames(row))
      this.find(one, "an edit not sent that nothing names", said);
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
          ...(this.hasStatus && { status: "open" }),
          a: true,
          b: false,
          c: true,
          [favorite]: false,
          [list]: "L1",
          P1: true,
          P2: false,
        }).map(([name, value]) => [name, new Unit(name, value)]),
      ),
      ...this.madeNow(),
      fresh: true,
      early: false,
      row: undefined,
      open: true,
      kept: false,
      waited: false,
    });
    this.steps.push(`the service adds ${id}`);
  }

  private make(): void {
    this.added += 1;
    const id = `m${String(this.added)}`;
    const values = {
      title: `${id} title`,
      note: this.fills && this.chance(0.8) ? "" : `${id} note`,
      link: `https://m.example/${id}`,
      status: this.chance(0.7) ? this.pick(["open", "started"]) : noStatus,
    };
    if (this.onto === other && this.isInexact(values.status))
      values.status = "open";
    const row = this.harness.server.insert(
      undefined,
      Object.fromEntries(
        Object.entries(values).flatMap(([name, value]) => {
          const place =
            this.onto !== other
              ? name
              : name === "note"
                ? this.notePlace
                : name === "status" && this.asText
                  ? "progress"
                  : name;
          return areAlike(value, noStatus) ? [] : [[place, value]];
        }),
      ),
      this.onto,
      "person",
    );
    this.things.set(id, {
      id,
      links: [id],
      units: new Map(
        Object.entries({
          ...values,
          a: false,
          b: false,
          c: false,
          [favorite]: false,
          [list]: none,
          P1: false,
          P2: false,
        }).map(([name, value]) => [name, new Unit(name, value)]),
      ),
      ...this.madeNow(),
      fresh: false,
      early: false,
      row: row.id,
      open: false,
      kept: false,
      waited: false,
      unmade: {},
      isOwners: true,
    });
    for (const [name, value] of Object.entries(values))
      if (value !== "") this.things.get(id)?.units.get(name)?.typedAs(value);
    this.newest = id;
    this.steps.push(`a person makes ${id}, ${values.status}`);
  }

  private async chooseLate(): Promise<void> {
    for (const [on, owners] of [
      [true, false],
      [false, false],
      [true, false],
      [true, true],
    ] as const) {
      this.on = on;
      this.choosesOwners = owners;
      this.mapOnto();
      this.harness.server.saveMapping();
      this.steps.push(
        `the kind is ${on ? "on" : "off"}, ${owners ? "with" : "without"} the owner's items`,
      );
      if (owners) return;
      if (this.newest === undefined) this.make();
      await this.sync(false);
    }
  }

  private async play(): Promise<void> {
    this.add();
    this.add();
    if (this.choosesLate) await this.chooseLate();
    await this.sync(false);
    for (const one of this.things.values())
      for (const unit of one.units.values()) unit.settle();
    for (let round = 0; round < 3; round += 1) {
      if (this.chance(0.3)) this.add();
      for (let step = 0; step < 3; step += 1) {
        // Its status is often set before a run has read it back.
        const last = this.newest;
        if (this.makes && this.isSettled && this.chance(0.5)) this.make();
        if (last !== undefined && this.chance(0.4))
          this.edit(this.pick(["marfa", "marfa", "service"]), {
            id: last,
            name: "status",
          });
        // What the service filled in is often set, on one side or both, before a
        // later try finds the item.
        for (const { id, open, unmade, units } of [...this.things.values()])
          for (const name of this.separates ? ["note", "status"] : ["note"])
            if (
              open &&
              unmade?.asked !== undefined &&
              units.get(name)?.isStarted === true
            )
              for (const side of this.pick<Side[]>([
                ["marfa", "service"],
                ["service", "marfa"],
                [name === "note" ? "marfa" : "service"],
                [],
              ]))
                this.edit(side, { id, name });
        // Undone or edited again, set by the service's user as well, or both.
        this.untaken = this.untaken.filter((named) => {
          const held = this.things.get(named.id)?.units.get(named.name);
          const undone =
            !isConnection(named.name) && this.chance(0.6)
              ? held?.value("service")
              : undefined;
          const next = this.random();
          if (next < 0.5) this.edit("marfa", named, undone);
          if (next > 0.3 && next < 0.6)
            this.edit("service", named, named.value);
          return next < 0.3 || next > 0.8;
        });
        const edits = Math.floor(this.random() * 4);
        for (let at = 0; at < edits; at += 1)
          this.edit(this.pick(["marfa", "service"]));
        // A row in the bin keeps the kind from being mapped back.
        const stays = this.returns && (this.empties || this.drops);
        if (this.chance(stays ? 0.1 : this.returns ? 0.5 : 0.3)) this.move();
        this.changeKept();
        if (this.parts && this.chance(0.3)) this.binPart();
        if (this.remaps && this.chance(this.returns ? 0.6 : 0.3)) this.remap();
        this.twin();
        this.changeMine();
        this.purgeUnsent();
        this.moveOnBoth();
        this.useOwn();
        await this.sync(this.chance(0.7));
      }
      if (!this.on) this.remap();
      this.mendParts();
      this.unlisted.clear();
      this.unnoted.clear();
      this.settling = true;
      for (let runs = 0; runs < 3; runs += 1) await this.sync(false);
      this.settling = false;
      this.settled();
    }
    this.recordEnd();
  }

  private recordEnd(): void {
    const { rows, tags, edges } = this.harness.server;
    for (const row of rows)
      this.record("marfa ends with", { ...row, tags: tags.get(row.id) });
    for (const edge of edges) this.record("marfa ends with", edge);
    for (const { id, links, open, units } of this.things.values())
      this.record("service ends with", {
        id,
        links,
        open,
        values: Object.fromEntries(
          [...units].map(([name, unit]) => [name, unit.value("service")]),
        ),
      });
    for (const one of this.mine.values()) this.record("service ends with", one);
  }
}

const linkOf = ({ id, links }: Thing): string => links.at(-1) ?? id;

const isEnd = (word: Value): boolean => word === "done" || word === dropped;

// POSTs to Marfa that write nothing.
const postedReads = /\/(lookup|tombstones|bulk-get|normalize)$/;

// Sets as lists and keys in order, so that neither reads as a difference.
const ordered = (_: string, value: unknown): unknown =>
  value instanceof Set
    ? [...value].sort()
    : value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          // A field is named `toString`, which sorting whole entries would call.
          Object.entries(value).sort(([one], [other]) =>
            one.localeCompare(other),
          ),
        )
      : value;

const isConnection = (name: string): boolean =>
  name === list || places.includes(name);

// What the item is in or near once the service takes the change, where it says.
function sentConnections({ connections }: Change): [string, Value][] {
  const names = (rows: readonly { readonly properties: object }[] = []) =>
    rows.map((row) => String(Reflect.get(row.properties, "vendor_id")));
  const { added = [], removed = [] } = connections?.[inList] ?? {};
  const near = connections?.[nearTo];
  return [
    ...(added.length + removed.length > 0
      ? [[list, names(added)[0] ?? none] as [string, Value]]
      : []),
    ...names(near?.added).map((name): [string, Value] => [name, true]),
    ...names(near?.removed).map((name): [string, Value] => [name, false]),
  ];
}

const connectedIn = (change: Change, name: string): Value =>
  sentConnections(change).find(([one]) => one === name)?.[1] ??
  (name === list ? none : false);

function isField(name: string): name is (typeof fields)[number] {
  return (fields as readonly string[]).includes(name);
}

it(
  `loses no value in ${String(count)} random sequences from seed ${String(first)}`,
  async () => {
    const tally = new Map<Fault, number>(faults.map((fault) => [fault, 0]));
    const shown = new Map<Fault, string[]>(faults.map((fault) => [fault, []]));
    for (let seed = first; seed < first + count; seed += 1) {
      const { steps, found, threw } = await Sequence.run(seed);
      if (histories !== undefined) {
        const counted =
          threw === undefined ? found : [["a sequence that threw", threw]];
        appendFileSync(
          histories,
          `${JSON.stringify({ seed, steps, found: counted })}\n`,
        );
        continue;
      }
      for (const [fault, said] of found) {
        tally.set(fault, (tally.get(fault) ?? 0) + 1);
        const seen = shown.get(fault) ?? [];
        if (seen.length < Number(process.env["RANDOM_SHOW"] ?? 0))
          seen.push([...steps, `${fault}: ${said}`].join("\n"));
      }
    }
    if (histories !== undefined) return;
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
