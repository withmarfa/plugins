import { expect, it } from "vitest";
import type { Change, Entry } from "../src/define.js";
import { Unreachable } from "../src/rows.js";
import { Harness, testType, vendor, type Vendor } from "./harness.js";

// `RANDOM_SEQUENCES` is how many to run, and `RANDOM_SEED` where to begin.
const count = Number(process.env["RANDOM_SEQUENCES"] ?? 0);
const first = Number(process.env["RANDOM_SEED"] ?? Date.now() % 1_000_000);

const fields = ["title", "note", "link"] as const;
type Field = (typeof fields)[number];
type Side = "marfa" | "service";

function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

interface Held {
  readonly id: string;
  readonly values: Record<Field, string>;
  changed: number;
}

// The last value each side gave a field since both held the same.
type Since = Partial<Record<Side, { value: string; at: number }>>;

class Sequence {
  readonly steps: string[] = [];
  readonly lost: string[] = [];
  private readonly random: () => number;
  private readonly items = new Map<string, Held>();
  private readonly since = new Map<string, Since>();
  // What the service took from Marfa where the answer was lost or the run was
  // cut off. It reads as the service's change, which can win over a later edit.
  private readonly unanswered = new Map<string, string>();
  // Fields whose journaled write may be sent again before the service is read:
  // whether that replaces what the service took since is the connector's to say.
  private readonly journaled = new Set<string>();
  private readonly replaceable = new Set<string>();
  private readonly held: Vendor = vendor();
  private readonly timed: boolean;
  private readonly answers: "whole" | "none";
  private made = 0;
  private failing: "before" | "after" | undefined;
  private readonly taken = new Map<string, string>();
  private answerLost = false;

  private constructor(
    private readonly harness: Harness,
    seed: number,
  ) {
    this.random = randomFrom(seed);
    this.timed = this.chance(0.6);
    this.answers = this.chance(0.7) ? "whole" : "none";
    this.held.journaled = this.chance(0.6);
    this.held.duringChange = () => {
      if (this.chance(0.15)) this.edit(this.pick(["marfa", "service"]), true);
    };
    this.held.answer = (change) => this.take(change);
    this.held.twoWayRead = async (context) => {
      await context.upsert(
        testType.id,
        [...this.items.values()].map((one) => this.entry(one)),
      );
    };
    this.steps.push(
      `seed ${String(seed)}: ${this.timed ? "timed" : "untimed"}, answers ${this.answers}, ${this.held.journaled ? "journaled" : "direct"}`,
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

  private entry(one: Held): Entry {
    return {
      source_id: one.id,
      properties: { ...one.values, vendor_id: one.id },
      ...(this.timed && { changed_at: new Date(one.changed).toISOString() }),
    };
  }

  private row(id: string) {
    return this.harness.server.rows.find(({ source_id }) => source_id === id);
  }

  private noted(side: Side, id: string, field: Field, value: string): void {
    const key = `${id} ${field}`;
    this.since.set(key, {
      ...this.since.get(key),
      [side]: { value, at: this.harness.server.time },
    });
  }

  private edit(side: Side, sending = false): void {
    if (this.items.size === 0) return;
    const one = this.pick([...this.items.values()]);
    const field = this.pick(fields);
    const row = this.row(one.id);
    if (row?.state !== "active") return;
    // A send replaces what the service took of the same field since the read.
    if (
      sending &&
      side === "service" &&
      this.since.get(`${one.id} ${field}`)?.marfa !== undefined
    )
      return;
    this.made += 1;
    const value =
      field === "link"
        ? `https://${side}.example/${String(this.made)}`
        : `${side} ${String(this.made)}`;
    if (side === "marfa") this.harness.server.edit(row.id, { [field]: value });
    else {
      one.values[field] = value;
      one.changed = this.now();
      if (this.journaled.has(`${one.id} ${field}`))
        this.replaceable.add(`${one.id} ${field}`);
    }
    this.noted(side, one.id, field, value);
    this.steps.push(`${side} sets ${field} of ${one.id} to ${value}`);
  }

  private take(change: Change): Entry | undefined {
    const one = this.items.get(String(change.item.properties["vendor_id"]));
    if (one === undefined) return undefined;
    const failing = this.failing;
    this.failing = undefined;
    if (this.held.journaled === true)
      for (const field of change.changed)
        this.journaled.add(`${one.id} ${field}`);
    if (failing === "before") throw new Unreachable("not sent");
    if (change.kind === "trashed") this.items.delete(one.id);
    for (const field of fields)
      if (change.changed.has(field))
        one.values[field] = String(change.item.properties[field]);
    if (change.changed.size > 0) one.changed = this.now();
    this.steps.push(
      `  sent ${change.kind} ${one.id}: ${[...change.changed].map((field) => `${field}=${String(change.item.properties[field])}`).join(", ")}`,
    );
    for (const field of change.changed)
      this.taken.set(`${one.id} ${field}`, one.values[field as Field]);
    if (failing === "after") {
      this.answerLost = true;
      throw new Unreachable("no answer");
    }
    return this.answers === "whole" ? this.entry(one) : undefined;
  }

  private async sync(faults: boolean): Promise<void> {
    const { server } = this.harness;
    let left = Infinity;
    if (faults && this.chance(0.45)) left = Math.floor(this.random() * 8);
    if (faults && this.chance(0.35))
      this.failing = this.pick(["before", "after"]);
    this.steps.push(
      `run${left === Infinity ? "" : `, cut off after ${String(left)} writes`}${this.failing === undefined ? "" : `, a send fails ${this.failing}`}`,
    );
    let stopped = false;
    server.beforeAnswer = ({ method, path }) => {
      // A hold not let go keeps the next run from starting.
      if (path.endsWith("/hold")) return;
      const writes = method !== "GET" && !/lookup|bulk-get|\/runs/.test(path);
      if (writes && left === 0) stopped = true;
      if (writes) left -= 1;
      if (stopped)
        server.refuseWhere(`${method} ${path}`, () => true, 503, "unavailable");
    };
    const code = await this.harness.twoWay(this.held);
    server.beforeAnswer = undefined;
    server.stopRefusing();
    if (code !== 0 || this.answerLost)
      for (const [key, value] of this.taken) this.unanswered.set(key, value);
    this.taken.clear();
    this.answerLost = false;
    this.failing = undefined;
    if (!faults && code !== 0)
      this.lost.push(
        `a run with no fault failed: ${this.harness.lines.slice(-3).join("; ")}`,
      );
    this.said();
  }

  // No condition names a conflict where only one side changed anything.
  private said(): void {
    for (const key of Object.keys(this.harness.problems())) {
      const [name, id] = key.split(":");
      if (name === undefined || !/^(conflict-|put-back)/.test(name)) continue;
      const source = this.harness.server.byId(id ?? "").source_id ?? "";
      this.steps.push(`  says ${name} of ${source}`);
      const both = fields.some((field) => {
        const key = `${source} ${field}`;
        const since = this.since.get(key);
        return (
          since?.marfa !== undefined &&
          (since.service !== undefined || this.unanswered.has(key))
        );
      });
      if (!both) this.lost.push(`${name} of ${source}, which no one contested`);
    }
  }

  // What each side holds once two runs met no fault.
  private settled(): void {
    for (const one of this.items.values()) {
      const row = this.row(one.id);
      if (row?.state !== "active") continue;
      for (const field of fields) {
        const key = `${one.id} ${field}`;
        const { marfa, service } = this.since.get(key) ?? {};
        this.since.delete(key);
        this.journaled.delete(key);
        const replaced = this.replaceable.delete(key);
        const [here, there] = [row.properties[field], one.values[field]];
        if (here !== there)
          this.lost.push(`${key}: ${String(here)} here, ${there} there`);
        const wanted =
          marfa === undefined || service === undefined
            ? [marfa ?? service]
            : [marfa, service];
        if (
          wanted[0] !== undefined &&
          !wanted.some((one) => one?.value === there) &&
          this.unanswered.get(key) !== there
        )
          this.lost.push(
            `${key}: ${there}, not ${wanted.map((one) => one?.value).join(" or ")}`,
          );
        this.unanswered.delete(key);
        // The service gives one time for a whole item, which only its latest
        // change moves, so a value of its own can win a later edit in Marfa.
        if (
          this.timed &&
          !replaced &&
          marfa !== undefined &&
          service !== undefined &&
          service.at > marfa.at &&
          there !== service.value
        )
          this.lost.push(`${key}: ${there}, though ${service.value} is later`);
      }
    }
  }

  private async play(): Promise<void> {
    for (let at = 1; at <= 3; at += 1) {
      const id = `v${String(at)}`;
      this.items.set(id, {
        id,
        values: {
          title: `${id} title`,
          note: `${id} note`,
          link: `https://a.example/${id}`,
        },
        changed: this.now(),
      });
    }
    await this.sync(false);
    for (let round = 0; round < 3; round += 1) {
      for (let step = 0; step < 3; step += 1) {
        const edits = Math.floor(this.random() * 4);
        for (let at = 0; at < edits; at += 1)
          this.edit(this.pick(["marfa", "service", "service"]));
        if (this.items.size > 1 && this.chance(0.05)) {
          const row = this.row(this.pick([...this.items.keys()]));
          if (row?.state === "active") {
            this.steps.push(`trash ${String(row.source_id)}`);
            this.harness.server.trash(row.id);
          }
        }
        await this.sync(true);
      }
      const during = this.held.duringChange;
      this.held.duringChange = undefined;
      for (let runs = 0; runs < 3; runs += 1) await this.sync(false);
      this.held.duringChange = during;
      this.settled();
    }
  }
}

it(
  `loses no value in ${String(count)} random sequences from seed ${String(first)}`,
  async () => {
    const losing: string[] = [];
    let values = 0;
    for (let seed = first; seed < first + count; seed += 1) {
      const { steps, lost } = await Sequence.run(seed);
      values += lost.length;
      if (lost.length > 0) losing.push([...steps, ...lost].join("\n"));
    }
    console.log(
      `${String(count)} sequences from seed ${String(first)}: ${String(losing.length)} lost ${String(values)} values`,
    );
    expect(losing.slice(0, 3).join("\n\n")).toBe("");
  },
  count * 5_000,
);
