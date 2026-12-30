import { expect, it } from "vitest";
import type { Change, Entry, Item } from "../src/define.js";
import { Harness, linkedType, vendor, type Vendor } from "./harness.js";
import { randomFrom } from "./random.js";

// `RANDOM_SEQUENCES` is how many to run, and `RANDOM_SEED` where to begin.
const count = Number(process.env["RANDOM_SEQUENCES"] ?? 12);
const first = Number(process.env["RANDOM_SEED"] ?? 1);

const own = linkedType.id;
const other = "my.entry";
const near = "test.near";
// What goes to the bin with the item above it.
const childOf = "child-of";
const parentOf = "parent-of";
const second = 1000;
const hour = 3_600_000;
const names = ["a", "b", "c", "d"];
const ends = ["x", "y"];

// How far each clock is off: that of the Marfa that the backup came from, and that
// of this one until just after its restore.
interface Clocks {
  readonly there: number;
  readonly here: number;
}
const linkOf = ({ properties }: Pick<Item, "properties">): string =>
  String(properties["vendor_id"]);

// What the service then says of the item.
function taken(held: Vendor, change: Change): void {
  const { item, kind, changed, tags, favorite, connections } = change;
  const { added = [], removed = [] } = connections?.[near] ?? {};
  const gone = new Set(removed.map(linkOf));
  held.entries = held.entries.flatMap((entry) => {
    if (linkOf(entry) !== linkOf(item)) return [entry];
    if (kind === "trashed" || kind === "purged") return [];
    return [
      {
        ...entry,
        properties: {
          ...entry.properties,
          ...Object.fromEntries(
            [...changed].map((field) => [field, item.properties[field]]),
          ),
        },
        tags: [
          ...(entry.tags ?? []).filter((tag) => !tags?.removed.includes(tag)),
          ...(tags?.added ?? []),
        ],
        ...(favorite !== undefined && { favorite }),
        connections: {
          [near]: [
            ...(entry.connections?.[near] ?? []).filter(
              ({ id }) => !gone.has(id),
            ),
            ...added.map((one) => ({ type: own, id: linkOf(one) })),
          ],
        },
      },
    ];
  });
}

interface Restore {
  // Whether the log is cut past the restore before the first run.
  readonly isCut?: boolean;
  // Into the Marfa that made the backup, whose state somebody cleared.
  readonly isOwn?: boolean;
}

const right: Clocks = { there: 0, here: 0 };
const wrong: Clocks[] = [
  { there: hour, here: 0 },
  { there: -hour, here: 0 },
  { there: 0, here: hour },
  { there: 0, here: -hour },
  { there: hour, here: hour },
];

const entryOf = (name: string): Entry => ({
  source_id: name,
  properties: { title: `Thing ${name}`, vendor_id: `v-${name}` },
  tags: ["t"],
  favorite: false,
  connections: {
    [near]: ends.includes(name) ? [] : [{ type: own, id: "v-x" }],
  },
});

// Made in Marfa. One that waited to be made at the service is made once anything
// of it changes.
const isMade = (name = ""): boolean => name.startsWith("m");

interface Played {
  readonly steps: string[];
  readonly sent: string[][];
  readonly said: string[];
  readonly rows: unknown[];
  // By item and what of it: what was changed after the restore, and of those what
  // the item still holds, where the service has not changed the same.
  readonly here: ReadonlySet<string>;
  readonly stands: readonly string[];
  // What can be sent with it.
  readonly along: ReadonlySet<string>;
}

// Plays one history. The draws never depend on the clocks.
async function play(
  seed: number,
  clocks: Clocks,
  { isCut = false, isOwn = false }: Restore = {},
): Promise<Played> {
  const draw = randomFrom(seed);
  const pick = <T>(of: readonly T[]): T =>
    of[Math.floor(draw() * of.length)] as T;
  const harness = await Harness.create();
  const { server } = harness;
  const steps: string[] = [];
  const sent: string[][] = [];
  const said = new Set<string>();
  const here = new Set<string>();
  const theirs = new Set<string>();
  // What goes along with it.
  const along = new Set<string>();
  // What the restore brought.
  let restored = new Map<string, unknown>();
  let isHere = false;
  // Of `here`, what was done while the kind was carried. What is done while it's off
  // is never sent.
  const owed = new Set<string>();
  let wasOff = false;
  let hasMoved = false;
  // Went to the bin here. Marfa answers no version of an item there, so what was
  // changed of one before can count as what waited, which a condition then says.
  const binned = new Set<string>();
  const pass = (ms: number): void => {
    harness.clock.advance(ms);
    server.advance(ms);
  };
  try {
    server.grants = {
      type_permissions: { [own]: "write" },
      edge_permissions: { [near]: "write", [parentOf]: "write" },
    };
    server.types.set(other, { ...linkedType, id: other });
    const held: Vendor = vendor([...names, ...ends].map(entryOf));
    held.tagKind = { tags: true, favorite: true };
    held.connections = [
      {
        id: near,
        cardinality: "many-to-many",
        from_type_constraints: [own],
        to_type_constraints: [own],
      },
      {
        id: childOf,
        cardinality: "many-to-one",
        cascade_on_delete: "cascade",
        from_type_constraints: [own],
        to_type_constraints: [own],
      },
    ];
    // The owner lets the type that the kind is mapped onto hold them too.
    server.installConnection({
      ...held.connections[0],
      from_type_constraints: ["*"],
      to_type_constraints: ["*"],
    });
    // Asked once the service has taken the change.
    held.vendorIdFor = (change) => {
      if (change.kind === "created") return `v-${change.item.id}`;
      taken(held, change);
      return undefined;
    };
    held.journaled = draw() < 0.5;
    const asked = (): string[] =>
      held.changes.splice(0).flatMap(({ kind, item, ...change }) => {
        const what = [
          ...(kind === "updated" ? [] : ["state"]),
          ...(kind === "created" ? [] : change.changed),
          ...[change.tags?.added, change.tags?.removed].flatMap((tags = []) =>
            tags.map((tag) => `tag ${tag}`),
          ),
          ...(change.favorite === undefined || kind === "created"
            ? []
            : ["favorite"]),
          ...[
            change.connections?.[near]?.added,
            change.connections?.[near]?.removed,
          ].flatMap((rows = []) =>
            rows.map((row) => `near ${row.source_id ?? ""}`),
          ),
        ];
        return what.map((one) => `${item.source_id ?? ""} ${one}`);
      });
    const run = async (how = "", isLast = false): Promise<void> => {
      const at = how === "cut off" ? 5 + Math.floor(draw() * 40) : Infinity;
      if (how === "unanswered") {
        held.unreachable = new Set(server.rows.map(({ id }) => id));
        held.duringChange = ({ item }) => held.unreachable?.add(item.id);
      }
      // Somebody acts while the run goes on.
      const acts =
        isHere && !isLast && draw() < 0.5 ? 1 + Math.floor(draw() * 40) : 0;
      let requests = 0;
      const code = await harness.cutOff(held, () => {
        requests += 1;
        if (requests === acts) {
          steps.push(`at request ${String(acts)} of the next run`);
          act();
        }
        return requests > at;
      });
      // One that somebody acts in may fail, and the next goes on.
      if (at === Infinity && how === "" && acts === 0 && code !== 0)
        throw new Error(harness.lines.slice(-5).join("\n"));
      held.unreachable = undefined;
      held.duringChange = undefined;
      const now = asked().sort();
      if (isHere) {
        sent.push(now);
        for (const [key, message] of Object.entries(harness.problems()))
          said.add(`${key}: ${message}`);
      }
      steps.push(
        `run${how === "" ? "" : `, ${how}`}${at === Infinity ? "" : ` at ${String(at)}`}: ${now.join(", ")}`,
      );
    };
    const isCarried = (): boolean => {
      const { enabled = true } = server.mapping.kinds["entry"] ?? {};
      const carried = harness.kept()["carried"] as
        Record<string, { on: boolean }> | undefined;
      return enabled && (!wasOff || carried?.[own]?.on === true);
    };
    const doneHere = (what: string): void => {
      here.add(what);
      if (isCarried()) owed.add(what);
      else owed.delete(what);
    };
    let made = 0;
    // Without the log, tags that are written again are sent as they then stand.
    const alongTags = (name: string): void => {
      if (isHere && isCut)
        for (const one of ["tag t", "tag u", "favorite"])
          along.add(`${name} ${one}`);
    };
    const act = (): void => {
      pass((1 + Math.floor(draw() * 50)) * second);
      const mine = server.rows.filter(
        ({ source_id: key = "" }) => names.includes(key) || key.startsWith("m"),
      );
      const row = pick(mine);
      const name = row.source_id ?? "";
      const did = (what: string, ...of: string[]): void => {
        steps.push(`${isHere ? "here" : "there"}: ${what} ${name}`);
        if (isHere) for (const one of of) doneHere(`${name} ${one}`);
      };
      const way = draw();
      const [field, tag, end] = [
        pick(["title", "note"]),
        pick(["t", "u"]),
        pick(ends),
      ];
      const value = pick(["one", "two", "three"]);
      if (way < 0.07) {
        made += 1;
        server.insert(
          `m${String(made)}`,
          { title: `Made ${String(made)}` },
          own,
          "me",
        );
        steps.push(`${isHere ? "here" : "there"}: makes m${String(made)}`);
        if (isHere) doneHere(`m${String(made)} state`);
      } else if (way < 0.35) {
        if (row.state === "trashed" || row.properties[field] === value) return;
        server.edit(row.id, { [field]: value });
        did(`sets ${field} to ${value} on`, field);
      } else if (way < 0.5) {
        if (row.state === "trashed") return;
        const tags = server.tags.get(row.id) ?? [];
        server.setTags(
          row.id,
          tags.includes(tag)
            ? tags.filter((one) => one !== tag)
            : [...tags, tag],
        );
        did(`tags ${tag}`, `tag ${tag}`);
        alongTags(name);
      } else if (way < 0.57) {
        if (row.state === "trashed") return;
        const tags = server.tags.get(row.id) ?? [];
        server.setTags(
          row.id,
          tags.includes("favorite")
            ? tags.filter((one) => one !== "favorite")
            : [...tags, "favorite"],
        );
        did("favors", "favorite");
        alongTags(name);
      } else if (way < 0.72) {
        const target = server.row(end).id;
        const edge = server.edges.find(
          ({ from_id, to_id }) => from_id === row.id && to_id === target,
        );
        if (row.state === "trashed") return;
        const write = (): void => {
          if (edge === undefined) server.drawEdge(row.id, target, near);
          else server.removeEdge(edge.id);
        };
        if (draw() < 0.5) server.patchEdges(row.id, write);
        else write();
        did(
          `${edge === undefined ? "puts" : "takes"} ${end} ${edge === undefined ? "near" : "from"}`,
          `near ${end}`,
        );
      } else if (way < 0.95) {
        // Out of the bin without the one that took it there, it goes to `remake`,
        // which this connector doesn't have.
        const isAlone = row.trashed_by_cascade === true;
        const stood = holds();
        if (row.state === "trashed") server.restore(row.id);
        else if (row.state === "archived" || way < 0.8)
          server.transition(
            row.id,
            row.state === "archived" ? "active" : "archived",
          );
        else server.trash(row.id);
        did(`moves to ${row.state}`, ...(isAlone ? [] : ["state"]));
        if (isHere)
          for (const { source_id: one = "", state } of server.rows)
            if (state === "trashed" && stood.get(`${one} state`) !== state)
              binned.add(one);
        if (isHere) along.add(`${name} state`);
        if (isHere && name === "a")
          for (const one of ["b", "c"]) {
            along.add(`${one} state`);
            here.delete(`${one} state`);
            const now = holds().get(`${one} state`);
            if (now !== stood.get(`${one} state`))
              restored.set(`${one} state`, now);
          }
      } else {
        if (row.state !== "trashed") return;
        server.purge(name);
        held.entries = held.entries.filter(
          ({ source_id: key }) => key !== name,
        );
        // Purged with what it went to the bin with, it goes at the service too.
        if (row.trashed_by_cascade === true) did("purges");
        else did("purges", "state");
      }
    };
    let asks = 0;
    let before = own;
    const map = (): void => {
      const { mapping } = server;
      const { enabled = true, target_type: target = own } =
        mapping.kinds["entry"] ?? {};
      // One mapped onto a type that Marfa doesn't hold only goes back.
      const way = target === "common.gone" ? 0.5 : draw();
      mapping.version += 1;
      if (way < 0.4) {
        mapping.kinds["entry"] = { enabled: !enabled, target_type: target };
        wasOff ||= isHere || enabled;
        if (enabled) owed.clear();
        steps.push(`turned ${enabled ? "off" : "on"}`);
      } else if (way < 0.6) {
        hasMoved = true;
        const next = target === "common.gone" ? before : "common.gone";
        before = target;
        mapping.kinds["entry"] = { enabled, target_type: next };
        steps.push(next === "common.gone" ? "is stopped" : "goes on");
      } else {
        hasMoved = true;
        const next = target === other ? own : other;
        mapping.kinds["entry"] = { enabled, target_type: next };
        asks += 1;
        mapping.rewrites.push({
          number: asks,
          version: mapping.version,
          kinds: ["entry"],
          requested_at: "2026-09-25T09:00:00.000Z",
        });
        steps.push(`mapped onto ${next}`);
      }
      server.saveMapping();
    };
    const change = (): void => {
      const [name, value] = [pick(names), pick(["four", "five"])];
      held.entries = held.entries.map((one) =>
        one.source_id === name
          ? { ...one, properties: { ...one.properties, note: value } }
          : one,
      );
      theirs.add(`${name} note`);
      steps.push(`the service: sets note to ${value} on ${name}`);
    };
    const some = (most: number): void => {
      for (let at = Math.floor(draw() * (most + 1)); at > 0; at -= 1)
        pick([
          ...Array.from({ length: 8 }, () => act),
          change,
          ...(maps ? [map] : []),
        ])();
    };

    const holds = (): Map<string, unknown> =>
      new Map(
        server.rows.flatMap(({ id, source_id: name = "", ...row }) => {
          const tags = server.tags.get(id) ?? [];
          const beside = server.targetsOf(id, near);
          return [
            [`${name} state`, row.state] as const,
            ...["title", "note"].map(
              (field) => [`${name} ${field}`, row.properties[field]] as const,
            ),
            ...["t", "u"].map(
              (tag) => [`${name} tag ${tag}`, tags.includes(tag)] as const,
            ),
            [`${name} favorite`, tags.includes("favorite")] as const,
            ...ends.map(
              (end) =>
                [
                  `${name} near ${end}`,
                  beside.includes(server.row(end).id),
                ] as const,
            ),
          ];
        }),
      );

    await run();
    for (const one of ["b", "c"])
      if (draw() < 0.4) {
        server.drawEdge(server.row("a").id, server.row(one).id, parentOf);
        steps.push(`${one} is under a`);
      }
    await run();
    const maps = draw() < 0.4;
    const agreed = [holds()];
    pass(clocks.there);
    some(5);
    if (draw() < 0.4) {
      await run(pick(["", "unanswered", "cut off"]));
      agreed.push(holds());
    }
    some(4);
    pass(-clocks.there + 60 * second + clocks.here);
    server.restoreElsewhere(isOwn ? { instance: server.instanceId } : {});
    restored = holds();
    const ids = new Map(
      server.rows.map(({ id, source_id }) => [source_id ?? "", id]),
    );
    isHere = true;
    steps.push(isOwn ? "restored into itself" : "restored elsewhere");
    held.changes = [];
    pass(-clocks.here);
    some(5);
    if (isCut) server.retired = server.head;
    if (draw() < 0.4) await run("cut off");
    some(3);
    await run(pick(["", "", "unanswered"]));
    some(4);
    await run();
    some(2);
    const { enabled = true, target_type: target = own } =
      server.mapping.kinds["entry"] ?? {};
    if (!enabled || target === "common.gone") {
      server.mapping.version += 1;
      server.mapping.kinds["entry"] = {
        enabled: true,
        target_type: target === "common.gone" ? before : target,
      };
      server.saveMapping();
      steps.push("on in the end");
    }
    await run("", true);
    await run("", true);
    const rows = server.rows
      .map(({ source_id, state, properties, id }) => ({
        source_id,
        state,
        properties,
        tags: [...(server.tags.get(id) ?? [])].sort(),
        near: server
          .targetsOf(id, near)
          .map((one) => server.rows.find((row) => row.id === one)?.source_id)
          .sort(),
      }))
      .sort((one, other) =>
        (one.source_id ?? "") < (other.source_id ?? "") ? -1 : 1,
      );
    const after = holds();
    const stands = [...here].filter((one) => {
      const [name = ""] = one.split(" ");
      const state = after.get(`${name} state`);
      // As the service was last told, though it waited there as something else.
      // Without the log, nothing shows such an undo of a field either.
      const isBack =
        (isCut || / (tag|favorite)/.test(one)) &&
        agreed.some((then) => then.get(one) === after.get(one));
      return (
        !theirs.has(one) &&
        !isBack &&
        owed.has(one) &&
        !(hasMoved && isMade(name)) &&
        after.get(one) !== restored.get(one) &&
        (state === "active" || (one.endsWith(" state") && !isMade(name)))
      );
    });
    const isNamed = (name: string): boolean =>
      [...said].some((one) =>
        [ids.get(name) ?? `v-${name}`, `v-${name}`].some((id) =>
          one.includes(id),
        ),
      );
    return {
      steps,
      sent,
      said: [...said],
      rows,
      here,
      along,
      // With the log, a word is enough only for these, for a purge of what came in
      // the bin, and for an item that waited to be made.
      stands: stands.filter((one) => {
        const [name = ""] = one.split(" ");
        const isLeft =
          isCut || isMade(name) || !after.has(one) || binned.has(name);
        return !isLeft || !isNamed(name);
      }),
    };
  } finally {
    await harness.close();
  }
}

function faultsOf({ sent, here, stands, along }: Played): string[] {
  const nameOf = (one: string): string => one.split(" ")[0] ?? "";
  const changed = new Set([...here].map(nameOf));
  const asked = new Set(sent.flat());
  return [
    ...[...asked]
      .filter(
        (one) =>
          !here.has(one) &&
          !along.has(one) &&
          !(isMade(nameOf(one)) && changed.has(nameOf(one))),
      )
      .map((one) => `sent though it waited: ${one}`),
    ...stands
      .filter(
        (one) =>
          !asked.has(one) &&
          !(isMade(nameOf(one)) && asked.has(`${nameOf(one)} state`)),
      )
      .map((one) => `neither sent nor named: ${one}`),
  ];
}

const seeds = Array.from({ length: count }, (_, at) => first + at);

it.each(seeds)(
  "sends what was done here and nothing that waited, whatever the clocks said (seed %i)",
  async (seed) => {
    const [played, ...others] = await Promise.all(
      [right, ...wrong].map((clocks) => play(seed, clocks)),
    );
    if (played === undefined) return;
    const story = played.steps.join("\n");
    expect(faultsOf(played), story).toEqual([]);
    for (const [at, { steps, rows }] of others.entries())
      expect({ clocks: wrong[at], steps, rows }, story).toEqual({
        clocks: wrong[at],
        steps: played.steps,
        rows: played.rows,
      });
  },
);

it.each(
  seeds.flatMap((seed) => [
    { seed, where: "where the log was cut", restore: { isCut: true } },
    { seed, where: "in the Marfa that made it", restore: { isOwn: true } },
  ]),
)(
  "sends or names what was done here $where, and nothing that waited (seed $seed)",
  async ({ seed, restore }) => {
    const played = await play(seed, right, restore);
    const story = [...played.steps, ...played.said].join("\n");
    expect(faultsOf(played), story).toEqual([]);
  },
);
