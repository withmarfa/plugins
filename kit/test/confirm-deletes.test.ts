import { afterEach, beforeEach, expect, it } from "vitest";
import {
  defineConnector,
  type Change,
  type ConnectionDefinition,
  type PreflightContext,
  type SettingsDeclaration,
  type WatchContext,
} from "../src/define.js";
import { Refused, Unreachable } from "../src/rows.js";
import { start } from "./installed.js";
import { Harness, linkedType, noteType } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.grants = {
    type_permissions: { [linkedType.id]: "write", [noteType.id]: "write" },
    edge_permissions: { [inList.id]: "write" },
  };
});
afterEach(() => harness.close());

const confirm = "test_confirm_deletes";
const settings = [
  { name: confirm, label: "Confirm deletes", kind: "text" },
] as const satisfies SettingsDeclaration;
type Settings = typeof settings;

const inList: ConnectionDefinition = {
  id: "test.in-list",
  cardinality: "many-to-one",
  from_type_constraints: [noteType.id],
  to_type_constraints: [linkedType.id],
};

type Preflight = (
  trashes: readonly Change[],
  context: PreflightContext<Settings>,
  ask: () => void,
) => void;

// A vendor of lists that hold tasks, where deleting a list deletes every task
// in it, hidden ones included. Lists are asked about by name, tasks by size.
function fixture(
  options: {
    journal?: boolean;
    declared?: boolean;
    preflight?: Preflight;
  } = {},
) {
  const lists = new Map([
    ["work", "Work"],
    ["home", "Home"],
  ]);
  const tasks = new Map([
    ["t1", { title: "One", list: "work" }],
    ["t2", { title: "Two", list: "work" }],
    ["t3", { title: "Three", list: "home" }],
  ]);
  const calls: string[] = [];
  const seen: string[] = [];
  const down = new Set<string>();
  const refused = new Set<string>();
  const lost = new Set<string>();
  let reading: (() => void) | undefined;
  let reads = 0;
  const within = (list: string) =>
    [...tasks].filter(([, task]) => task.list === list).map(([id]) => id);
  const linkOf = (
    { item }: Change,
    context: Pick<WatchContext<Settings>, "outbound">,
  ): string => {
    const pending = context.outbound.get(item.id)?.request as
      { create?: string } | undefined;
    return (
      pending?.create ??
      (item.properties["vendor_id"] as string | undefined) ??
      ""
    );
  };
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings: options.declared === false ? [] : settings,
    connections: [inList],
    types: [
      { type: linkedType, fields: ["title", "vendor_id"] },
      { type: noteType, fields: ["title", "vendor_id"] },
    ],
    async run(context) {
      reads += 1;
      reading?.();
      await context.upsert(
        linkedType.id,
        [...lists].map(([id, title]) => ({
          source_id: id,
          properties: { title, vendor_id: id },
        })),
      );
      await context.upsert(
        noteType.id,
        [...tasks].map(([id, { title, list }]) => ({
          source_id: id,
          properties: { title, vendor_id: id },
          connections: { [inList.id]: [{ type: linkedType.id, id: list }] },
        })),
      );
    },
    preflight({ trashes, purges }, context) {
      // One the vendor no longer has takes nothing, so nobody is asked.
      const asked = [...trashes, ...purges].filter(
        (change) =>
          change.item.type === linkedType.id &&
          lists.has(linkOf(change, context)),
      );
      const ask = () => {
        context.confirmDeletes({
          vendor: "Test Tasks",
          deletes: asked.map((change) => {
            const id = linkOf(change, context);
            const takes = within(id);
            return {
              item: change.item.id,
              what: `the list "${String(change.item.properties["title"])}" and its ${String(takes.length)} tasks`,
              id,
              takes,
              type: noteType.id,
            };
          }),
        });
      };
      seen.push(
        ...purges.map(({ item }) => `purged ${String(item.source_id)}`),
      );
      if (options.preflight === undefined) ask();
      else options.preflight(trashes, context, ask);
      return Promise.resolve();
    },
    async remake({ item }, context) {
      const link = String(item.properties["vendor_id"]);
      if (down.has(link)) throw new Unreachable(`${link} got no answer`);
      if (item.type !== linkedType.id || lists.has(link)) return false;
      const made = `again-${link}`;
      lists.set(made, String(item.properties["title"]));
      calls.push(`remake list ${link}`);
      await context.setLink(item, made, "id");
      return true;
    },
    async onChange(change, context) {
      const { item, kind } = change;
      const link = linkOf(change, context);
      const list = item.type === linkedType.id;
      const name = list ? `list ${link}` : link;
      const intent =
        options.journal === true
          ? (context.outbound.get(item.id) ??
            (await context.outbound.save(change, {
              request: {
                create: kind === "created" ? `made-${item.id}` : link,
              },
              baseline: null,
            })))
          : undefined;
      if (down.has(link)) throw new Unreachable(`${link} got no answer`);
      if (refused.has(link)) throw new Refused(`${link} may not change`);
      if (kind === "created") {
        const made = `made-${item.id}`;
        calls.push(`create ${String(item.properties["title"])}`);
        if (list) lists.set(made, item.properties["title"] as string);
        if (lost.delete("create")) throw new Unreachable("the answer was lost");
        await context.setLink(item, made, "id");
        if (!list) {
          const [to] = change.connections?.[inList.id]?.added ?? [];
          tasks.set(made, {
            title: item.properties["title"] as string,
            list: (to?.properties["vendor_id"] as string | undefined) ?? "home",
          });
        }
      } else if (kind === "trashed" || kind === "purged") {
        calls.push(`${kind === "trashed" ? "delete" : "purge"} ${name}`);
        if (list) {
          for (const id of within(link)) tasks.delete(id);
          lists.delete(link);
        } else tasks.delete(link);
        if (lost.delete("delete")) throw new Unreachable("the answer was lost");
      } else {
        const task = tasks.get(link);
        const [to] = change.connections?.[inList.id]?.added ?? [];
        if (task !== undefined) {
          task.title = item.properties["title"] as string;
          if (to !== undefined)
            task.list = to.properties["vendor_id"] as string;
        } else lists.set(link, item.properties["title"] as string);
        calls.push(
          kind === "restored"
            ? `restore ${name}`
            : to === undefined
              ? `update ${name}`
              : `move ${name}`,
        );
        if (lost.delete("change")) throw new Unreachable("the answer was lost");
      }
      if (intent !== undefined)
        await context.outbound.acknowledge(item.id, intent.token);
      return undefined;
    },
  });
  return {
    lists,
    tasks,
    seen,
    down,
    refused,
    lost,
    reads: () => reads,
    reading: (next: (() => void) | undefined) => {
      reading = next;
    },
    calls: () => calls.splice(0),
    once: (value?: string) =>
      start(connector, harness.runtime(["--once"], { [confirm]: value })),
  };
}

const row = (name: string) => harness.server.row(name);
const trash = (...names: string[]): void => {
  for (const name of names) harness.server.trash(row(name).id);
};
const move = (task: string, list: string): void => {
  const edge = harness.server.edges.find(
    (one) => one.from_id === row(task).id && one.edge_type === inList.id,
  );
  // The kit draws no connection to a row in the bin, so the move is a new one.
  if (edge === undefined)
    harness.server.drawEdge(row(task).id, row(list).id, inList.id);
  else harness.server.updateEdge(edge.id, { to_id: row(list).id });
};
const waits = (): string | undefined => harness.problems()["deletes-waiting"];
const value = (): string => {
  const match = /^(?:Set )?test_confirm_deletes=(\S+) /.exec(waits() ?? "");
  if (match?.[1] === undefined)
    throw new Error(`no value in ${String(waits())}`);
  return match[1];
};
const output = (): string => harness.lines.join("\n");

async function seeded(...given: Parameters<typeof fixture>) {
  const f = fixture(...given);
  expect(await f.once(), output()).toBe(0);
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  return f;
}

it("holds the named delete alone, whatever its size, and carries and reads everything else", async () => {
  const f = await seeded();
  trash("work", "t3");
  harness.server.edit(row("home").id, { title: "House" });
  f.tasks.set("t4", { title: "Four", list: "home" });
  const reads = f.reads();

  expect(await f.once(), output()).toBe(0);
  expect(f.calls().sort()).toEqual(["delete t3", "update list home"]);
  expect(f.reads()).toBe(reads + 1);
  expect(row("t4").state).toBe("active");
  expect(harness.lastRun().outcome).toBe("succeeded");
  expect(Object.keys(harness.problems())).toEqual(["deletes-waiting"]);
  expect(waits()).toMatch(
    /^Set test_confirm_deletes=3:[0-9a-f]{12} until this condition clears to delete the list "Work" and its 2 tasks from Test Tasks\./,
  );
  const first = value();

  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(value()).toBe(first);

  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual(["delete list work"]);
  expect([...f.tasks.keys()]).toEqual(["t4"]);
  expect(waits()).toBeUndefined();

  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual([]);
});

it("saves nothing for deletes that wait, and one request for all once they are confirmed", async () => {
  const f = await seeded();
  // How many rows each save says may be gone at the vendor.
  const doubted = async (value?: string): Promise<number[]> => {
    const before = harness.server.requests.length;
    expect(await f.once(value), output()).toBe(0);
    return harness.server.requests
      .slice(before)
      .filter(({ path }) => path.endsWith("/agreements"))
      .map(({ body }) => JSON.stringify(body ?? {}).split('"doubted"').length)
      .flatMap((parts) => (parts > 1 ? [parts - 1] : []));
  };
  trash("work", "home");
  expect([await doubted(), await doubted()]).toEqual([[], []]);
  expect(await doubted(value())).toEqual([2]);
  expect([...f.lists]).toEqual([]);
});

it("sends a confirmed delete after every other change, creates and purges included", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  harness.server.insert(undefined, { title: "New" }, linkedType.id, "person");
  move("t1", "home");
  trash("t3");
  harness.server.purge("t3");
  harness.server.edit(row("home").id, { title: "House" });
  harness.server.drawEdge(
    harness.server.insert(undefined, { title: "Later" }, noteType.id, "person")
      .id,
    row("home").id,
    inList.id,
  );

  expect(await f.once(value()), output()).toBe(0);
  const calls = f.calls();
  expect(calls.slice().sort()).toEqual([
    "create Later",
    "create New",
    "delete list work",
    "move t1",
    "purge t3",
    "update list home",
  ]);
  expect(calls.at(-1)).toBe("delete list work");
  expect(f.tasks.get("t1")?.list).toBe("home");
  expect(waits()).toBeUndefined();
});

it.each(["unreachable", "refused"] as const)(
  "keeps a confirmed delete waiting while a task moved out of the list is %s",
  async (how) => {
    const f = await seeded();
    trash("work");
    expect(await f.once(), output()).toBe(0);
    const first = value();
    move("t1", "home");
    const stopped = how === "refused" ? f.refused : f.down;
    stopped.add("t1");

    for (let run = 0; run < 2; run += 1) {
      expect(await f.once(first), output()).toBe(0);
      expect(f.calls()).toEqual([]);
      expect(waits()).toContain(
        `test_confirm_deletes=${first} confirms deleting the list "Work"`,
      );
      expect(waits()).toContain(row("t1").id);
      expect(waits()).not.toContain(row("t2").id);
      expect(value()).toBe(first);
    }

    stopped.clear();
    // A refused change is sent again once the row changes again.
    harness.server.edit(row("t1").id, { title: "One again" });
    expect(await f.once(first), output()).toBe(0);
    expect(f.calls()).toEqual(["move t1", "delete list work"]);
    expect(f.tasks.get("t1")?.list).toBe("home");
  },
);

it("keeps a confirmed delete waiting while a task moves to a list the vendor does not have yet", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  const first = value();
  const fresh = harness.server.insert(
    "fresh",
    { title: "Fresh" },
    linkedType.id,
  );
  move("t1", "fresh");
  f.down.add("");

  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).not.toContain("delete list work");
  expect(waits()).toContain(row("t1").id);

  f.down.clear();
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls().at(-1)).toBe("delete list work");
  expect(f.tasks.get("t1")?.list).toBe(`made-${fresh.id}`);
});

it("keeps a confirmed delete waiting for a task a person moved out while the run was reading", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  const first = value();
  f.reading(() => {
    move("t1", "home");
  });
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(waits()).toContain(row("t1").id);

  f.reading(undefined);
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual(["move t1", "delete list work"]);
});

it("keeps a confirmed delete waiting while an edit to a task in the list is unreachable", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  harness.server.edit(row("t1").id, { title: "One again" });
  f.down.add("t1");
  expect(await f.once(value()), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(waits()).toContain(row("t1").id);
});

// Marfa again holds what the two agreed, so the journal alone says it.
it("keeps a confirmed delete waiting while a task's unanswered change was taken back", async () => {
  const f = await seeded({ journal: true });
  f.lost.add("change");
  harness.server.edit(row("t1").id, { title: "One again" });
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual(["update t1"]);
  harness.server.edit(row("t1").id, { title: "One" });
  trash("work");
  f.down.add("t1");
  expect(await f.once(), output()).toBe(0);
  expect(await f.once(value()), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(waits()).toContain(row("t1").id);
});

it("is not held back by a task in the bin whose own delete waits", async () => {
  const f = await seeded();
  trash("work", "t1");
  f.down.add("t1");
  expect(await f.once(), output()).toBe(0);
  expect(await f.once(value()), output()).toBe(0);
  expect(f.calls()).toEqual(["delete list work"]);
});

it("shows a new value once the batch changed, and the old one releases nothing", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  const first = value();
  f.tasks.set("t4", { title: "Four", list: "work" });

  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(waits()).toContain("its 3 tasks");
  expect(waits()).toContain(
    `test_confirm_deletes is ${first}, which names another batch.`,
  );
  const second = value();
  expect(second).not.toBe(first);

  expect(await f.once(second), output()).toBe(0);
  expect(f.calls()).toEqual(["delete list work"]);
});

it("shows a new value where one task replaced another", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  const first = value();
  f.tasks.delete("t2");
  f.tasks.set("t4", { title: "Four", list: "work" });
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(value()).toMatch(/^3:/);
  expect(value()).not.toBe(first);
});

it("asks for two at once with one value, which restoring one changes", async () => {
  const f = await seeded();
  trash("work", "home");
  expect(await f.once(), output()).toBe(0);
  expect(waits()).toContain(
    'the list "Work" and its 2 tasks and the list "Home" and its 1 tasks',
  );
  const both = value();
  expect(both).toMatch(/^5:/);

  harness.server.restore(row("home").id);
  expect(await f.once(both), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(waits()).not.toContain("Home");
  expect(value()).toMatch(/^3:/);
  expect(await f.once(value()), output()).toBe(0);
  expect(f.calls()).toEqual(["delete list work"]);
});

it("shows the value for what is left where only one of two went", async () => {
  const f = await seeded();
  trash("work", "home");
  expect(await f.once(), output()).toBe(0);
  f.down.add("work");
  expect(await f.once(value()), output()).toBe(0);
  expect(f.calls()).toEqual(["delete list home"]);
  expect(waits()).toMatch(/^Set test_confirm_deletes=3:/);
  expect(waits()).not.toContain("Home");
  const left = value();

  f.down.clear();
  expect(await f.once(left), output()).toBe(0);
  expect(f.calls()).toEqual(["delete list work"]);
  expect(waits()).toBeUndefined();
});

it("keeps the value it shows through a mistyped one", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  const first = value();
  expect(await f.once("3:mistyped"), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(value()).toBe(first);
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual(["delete list work"]);
});

it("ends the wait once the row is restored, and asks anew once it is trashed again", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  const first = value();
  harness.server.restore(row("work").id);
  expect(await f.once(), output()).toBe(0);
  expect(waits()).toBeUndefined();

  trash("work");
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(value()).not.toBe(first);
  expect(f.lists.has("work")).toBe(true);
});

it("deletes nothing where the row is restored in the run that would delete it", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  const first = value();
  f.reading(() => {
    if (row("work").state === "trashed") harness.server.restore(row("work").id);
  });
  expect(await f.once(first), output()).toBe(0);
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(waits()).toBeUndefined();
  expect(f.lists.has("work")).toBe(true);
});

it("deletes nothing where the row is restored and trashed again in the run that would delete it", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  const first = value();
  f.reading(() => {
    harness.server.restore(row("work").id);
    trash("work");
  });
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  f.reading(undefined);
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(value()).not.toBe(first);
});

it("ends the wait in a run that fails once the row is restored", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  harness.server.restore(row("work").id);
  f.reading(() => {
    throw new Error("the vendor broke off");
  });
  expect(await f.once()).toBe(1);
  expect(waits()).toBeUndefined();
});

const kept = (): string | undefined => harness.problems()["purges-unconfirmed"];

it.each([
  ["no value is set", false],
  ["the value shown is set", true],
] as const)(
  "never sends the purge of a row purged while it waits, where %s",
  async (_, set) => {
    const f = await seeded();
    trash("work");
    expect(await f.once(), output()).toBe(0);
    const first = value();
    harness.server.purge("work");
    trash("t3");
    harness.server.purge("t3");

    expect(await f.once(set ? first : undefined), output()).toBe(0);
    expect(f.seen).toEqual(["purged work", "purged t3"]);
    // An unnamed purge goes by the same path.
    expect(f.calls()).toEqual(["purge t3"]);
    expect(waits()).toBeUndefined();
    expect(kept()).toMatch(
      /^Test Tasks keeps the list "Work" and its 2 tasks, since its row was purged in Marfa before the delete was confirmed and done\./,
    );
    expect(kept()).toContain("delete it there");

    f.seen.length = 0;
    expect(await f.once(set ? first : undefined), output()).toBe(0);
    expect(f.seen).toEqual([]);
    expect(f.calls()).toEqual([]);
    expect(kept()).toBeUndefined();
    expect([...f.tasks.keys()]).toEqual(["t1", "t2"]);
  },
);

it("never sends the purges of rows binned and purged between two runs, and names each", async () => {
  const f = await seeded();
  trash("work", "home");
  harness.server.purge("work");
  harness.server.purge("home");
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(kept()).toContain('the list "Work" and its 2 tasks');
  expect(kept()).toContain('the list "Home" and its 1 tasks');
  expect(kept()).toContain("delete them there");
  expect([...f.lists.keys()]).toEqual(["work", "home"]);
});

it("never sends a purge that overtakes an unanswered create", async () => {
  const f = await seeded({ journal: true });
  const made = harness.server.insert("made", { title: "New" }, linkedType.id);
  f.lost.add("create");
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual(["create New"]);
  harness.server.trash(made.id);
  harness.server.purge("made");
  expect(await f.once(), output()).toBe(0);
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(f.lists.has(`made-${made.id}`)).toBe(true);
  expect(harness.kept()["outbound"]).toBeUndefined();
});

it("never sends again a journaled purge that got no answer", async () => {
  let asking = false;
  const f = await seeded({
    journal: true,
    preflight: (_, _context, ask) => {
      if (asking) ask();
    },
  });
  trash("work");
  harness.server.purge("work");
  f.down.add("work");
  expect(await f.once(), output()).toBe(0);
  expect(harness.kept()["outbound"]).toHaveLength(1);
  f.down.clear();
  asking = true;
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(kept()).toContain('the list "Work"');
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(f.lists.has("work")).toBe(true);
});

it("lets go of a journaled delete that got no answer once its row is purged", async () => {
  const f = await seeded({ journal: true });
  trash("work");
  expect(await f.once(), output()).toBe(0);
  const first = value();
  f.down.add("work");
  expect(await f.once(first), output()).toBe(0);
  f.down.clear();
  harness.server.purge("work");
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(kept()).toContain('the list "Work"');
  expect(Object.keys(harness.problems())).not.toContain("deletes-waiting");
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual([]);
});

it("sends no purge where the run that names it fails, and names it on the next", async () => {
  const f = await seeded();
  trash("work");
  harness.server.purge("work");
  f.reading(() => {
    throw new Error("the vendor broke off");
  });
  expect(await f.once()).toBe(1);
  expect(kept()).toContain('the list "Work"');
  f.reading(undefined);
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(f.lists.has("work")).toBe(true);
});

it.each([false, true])(
  "settles a delete that landed without an answer, and asks nothing (journal %s)",
  async (journal) => {
    const f = await seeded({ journal });
    trash("work");
    expect(await f.once(), output()).toBe(0);
    const first = value();
    f.lost.add("delete");
    expect(await f.once(first), output()).toBe(0);
    expect(f.calls()).toEqual(["delete list work"]);
    expect(waits()).toContain("The vendor has not taken it");

    expect(await f.once(), output()).toBe(0);
    expect(f.calls()).toEqual(["delete list work"]);
    expect(harness.problems()).toEqual({});
    expect(harness.kept()["outbound"]).toBeUndefined();
    expect(await f.once(), output()).toBe(0);
    expect(f.calls()).toEqual([]);
  },
);

it("sends a confirmed delete on the next run where the run stopped before it", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  const first = value();
  f.reading(() => {
    throw new Error("the vendor broke off");
  });
  expect(await f.once(first)).toBe(1);
  expect(f.calls()).toEqual([]);
  expect(waits()).toContain(`test_confirm_deletes=${first} confirms deleting`);
  expect(value()).toBe(first);

  f.reading(undefined);
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual(["delete list work"]);
  expect(waits()).toBeUndefined();
});

it("keeps a confirmation the vendor did not answer, and sends it again", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  const first = value();
  f.down.add("work");
  expect(await f.once(first), output()).toBe(0);
  expect(waits()).toContain("The vendor has not taken it");
  expect(value()).toBe(first);
  f.down.clear();
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual(["delete list work"]);
});

it("drops the wait for a delete the vendor refused", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  f.refused.add("work");
  expect(await f.once(value()), output()).toBe(0);
  expect(waits()).toBeUndefined();
  expect(JSON.stringify(harness.problems())).toContain("work may not change");
});

// A journaled trash is replayed before the vendor is read, where an unnamed one
// goes at once.
it("holds a journaled delete on its replay, and says only that it waits", async () => {
  const f = await seeded({ journal: true });
  trash("work");
  expect(await f.once(), output()).toBe(0);
  const first = value();
  f.down.add("work");
  expect(await f.once(first), output()).toBe(0);
  expect(harness.kept()["outbound"]).toHaveLength(1);
  f.down.clear();
  harness.server.edit(row("t3").id, { title: "Third" });

  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual(["update t3"]);
  expect(Object.keys(harness.problems())).toEqual(["deletes-waiting"]);
  expect(value()).toBe(first);

  harness.server.edit(row("t3").id, { title: "Thirds" });
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual(["update t3", "delete list work"]);
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(harness.problems()).toEqual({});
});

it("lets a journaled delete go once its row is restored", async () => {
  const f = await seeded({ journal: true });
  trash("work");
  expect(await f.once(), output()).toBe(0);
  f.down.add("work");
  expect(await f.once(value()), output()).toBe(0);
  f.down.clear();
  harness.server.restore(row("work").id);
  harness.server.edit(row("work").id, { title: "Works" });

  expect(await f.once(), output()).toBe(0);
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual(["restore list work"]);
  expect(f.lists.get("work")).toBe("Works");
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(harness.problems()).toEqual({});
});

it("sends no journaled delete whose row is restored in the run that would send it", async () => {
  const f = await seeded({ journal: true });
  trash("work");
  expect(await f.once(), output()).toBe(0);
  const first = value();
  f.down.add("work");
  expect(await f.once(first), output()).toBe(0);
  f.down.clear();
  f.reading(() => {
    if (row("work").state === "trashed") harness.server.restore(row("work").id);
  });
  expect(await f.once(first), output()).toBe(0);
  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual(["restore list work"]);
  expect(f.lists.has("work")).toBe(true);
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(harness.problems()).toEqual({});
});

it.each([
  [
    "offers a restored row to remake where its unanswered delete landed",
    0,
    true,
  ],
  ["makes it again once the vendor answers the remake", 1, true],
  ["offers it to remake where the delete was not journaled", 0, false],
  ["makes it again later where the delete was not journaled", 1, false],
] as const)("%s", async (_, silent, journal) => {
  // The connector names the row though the vendor has lost it, as one that
  // reads the vendor from a cache would.
  const f = await seeded({
    journal,
    preflight: (trashes, context) => {
      context.confirmDeletes({
        vendor: "Test Tasks",
        deletes: trashes.map(({ item }) => ({
          item: item.id,
          what: "the list",
          id: "work",
          takes: [],
          type: noteType.id,
        })),
      });
    },
  });
  trash("work");
  expect(await f.once(), output()).toBe(0);
  f.lost.add("delete");
  expect(await f.once(value()), output()).toBe(0);
  expect(f.calls()).toEqual(["delete list work"]);
  harness.server.restore(row("work").id);

  for (let run = 0; run < silent; run += 1) {
    f.down.add("work");
    expect(await f.once(), output()).toBe(0);
    expect(f.calls()).toEqual([]);
  }
  f.down.clear();
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual(["remake list work"]);
  expect(row("work").state).toBe("active");
  expect(row("work").properties["vendor_id"]).toBe("again-work");
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(waits()).toBeUndefined();
});

it("makes a restored row again where its unanswered delete landed and preflight leaves it out", async () => {
  const f = await seeded({ journal: true });
  trash("work");
  expect(await f.once(), output()).toBe(0);
  f.lost.add("delete");
  expect(await f.once(value()), output()).toBe(0);
  expect(f.calls()).toEqual(["delete list work"]);
  harness.server.restore(row("work").id);
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual(["remake list work"]);
  expect(row("work").properties["vendor_id"]).toBe("again-work");
  expect([...f.lists.keys()]).toEqual(["home", "again-work"]);
});

it("asks again for a row trashed anew before the vendor answered its restore", async () => {
  const f = await seeded({ journal: true });
  trash("work");
  expect(await f.once(), output()).toBe(0);
  f.down.add("work");
  expect(await f.once(value()), output()).toBe(0);
  harness.server.restore(row("work").id);
  expect(await f.once(), output()).toBe(0);
  expect(waits()).toBeUndefined();
  f.down.clear();
  trash("work");

  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(waits()).toContain('the list "Work"');
  expect(await f.once(value()), output()).toBe(0);
  expect(f.calls()).toEqual(["delete list work"]);
  expect(harness.agreement(row("work").id)).not.toHaveProperty("doubted");
});

it("still offers the row to remake where it was trashed anew and restored again", async () => {
  const f = await seeded({ journal: true });
  trash("work");
  expect(await f.once(), output()).toBe(0);
  f.down.add("work");
  expect(await f.once(value()), output()).toBe(0);
  harness.server.restore(row("work").id);
  expect(await f.once(), output()).toBe(0);
  trash("work");
  expect(await f.once(), output()).toBe(0);
  expect(waits()).toContain('the list "Work"');

  harness.server.restore(row("work").id);
  f.lists.delete("work");
  f.down.clear();
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual(["remake list work"]);
  expect(harness.agreement(row("work").id)).not.toHaveProperty("doubted");
  expect(waits()).toBeUndefined();
});

it("holds a trash that overtakes an unanswered create, and says its type is not read meanwhile", async () => {
  const f = await seeded({ journal: true });
  const made = harness.server.insert("made", { title: "New" }, linkedType.id);
  f.lost.add("create");
  const unread = `nothing of ${linkedType.id} is read from Test Tasks`;
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual(["create New"]);
  harness.server.trash(made.id);

  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(Object.keys(harness.problems())).toEqual(["deletes-waiting"]);
  expect(waits()).toContain('the list "New" and its 0 tasks');
  expect(waits()).toContain(unread);
  expect(waits()).not.toContain("Nothing else waits");
  const first = value();
  expect(first).toMatch(/^1:/);
  f.lists.set("garden", "Garden");
  expect(await f.once(), output()).toBe(0);
  expect(harness.server.rows.some((one) => one.source_id === "garden")).toBe(
    false,
  );

  f.down.add(`made-${made.id}`);
  expect(await f.once(first), output()).toBe(0);
  expect(waits()).toContain(`test_confirm_deletes=${first} confirms`);
  expect(waits()).toContain(unread);
  f.down.clear();

  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual([`delete list made-${made.id}`]);
  expect(await f.once(), output()).toBe(0);
  expect(row("garden").state).toBe("active");
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(harness.problems()).toEqual({});
});

// Asks for each list, and holds more than one task.
const listsAskedAndTasksHeld: Parameters<typeof fixture>[0] = {
  preflight: (trashes, context, ask) => {
    ask();
    const tasks = trashes.filter(({ item }) => item.type === noteType.id);
    context.holdDeletes({
      vendor: "Test Tasks",
      things: "tasks",
      limit: 1,
      from: [
        {
          where: "in all lists",
          size: 3,
          deletes: tasks.map(({ item }) => ({ id: item.id, trashed: true })),
        },
      ],
    });
  },
};

it("shares the setting with holdDeletes, neither spending the other's value", async () => {
  const f = await seeded(listsAskedAndTasksHeld);
  trash("work");
  expect(await f.once(), output()).toBe(0);
  const list = value();

  trash("t2", "t3");
  expect(await f.once(list)).toBe(1);
  expect(f.calls()).toEqual([]);
  const heldValue = (): string =>
    /=(\S+) for one run/.exec(harness.problems()["deletes-held"] ?? "")?.[1] ??
    "";
  const batch = heldValue();
  expect(batch).toMatch(/^2:/);
  expect(harness.problems()["deletes-held"]).toContain(
    `test_confirm_deletes is ${list}, which names another batch.`,
  );
  expect(await f.once("2:mistyped")).toBe(1);
  expect(heldValue()).toBe(batch);

  expect(await f.once(batch), output()).toBe(0);
  expect(f.calls().sort()).toEqual(["delete t2", "delete t3"]);
  expect(harness.problems()["deletes-held"]).toBeUndefined();

  expect(await f.once(), output()).toBe(0);
  expect(value()).toMatch(/^2:/);
  expect(await f.once(value()), output()).toBe(0);
  expect(f.calls()).toEqual(["delete list work"]);
  expect(waits()).toBeUndefined();
});

it("ends a batch holdDeletes held once its rows are restored, though a named delete still waits", async () => {
  const f = await seeded(listsAskedAndTasksHeld);
  trash("work", "t2", "t3");
  expect(await f.once()).toBe(1);
  for (const name of ["t2", "t3"]) harness.server.restore(row(name).id);
  expect(await f.once(), output()).toBe(0);
  trash("t2");
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toContain("delete t2");
  expect(waits()).toBeDefined();
});

it("keeps every condition within the room one has, value first", async () => {
  const f = await seeded();
  for (let at = 0; at < 12; at += 1)
    f.lists.set(`l${String(at)}`, `${"A long name ".repeat(5)}${String(at)}`);
  expect(await f.once(), output()).toBe(0);
  trash(...Array.from({ length: 12 }, (_, at) => `l${String(at)}`));
  expect(await f.once("12:another"), output()).toBe(0);
  expect(waits()?.length).toBeLessThanOrEqual(500);
  expect(waits()).toMatch(/ and \d+ more from Test Tasks\./);
  expect(waits()).toContain("restore it in Marfa");
  expect(await f.once(value()), output()).toBe(0);
  expect(f.calls()).toHaveLength(12);
});

it("names each delete and three rows in all where two wait for three rows each", async () => {
  const f = await seeded();
  const long = (name: string): string =>
    `${name} ${"of a long name ".repeat(6)}`;
  for (const list of ["a", "b"]) {
    f.lists.set(list, long(`List ${list}`));
    for (const at of [1, 2, 3])
      f.tasks.set(`${list}${String(at)}`, { title: "Task", list });
  }
  expect(await f.once(), output()).toBe(0);
  trash("a", "b");
  expect(await f.once(), output()).toBe(0);
  const first = value();
  const moved = ["a1", "a2", "a3", "b1", "b2", "b3"];
  for (const id of moved) {
    harness.server.edit(row(id).id, { title: "Edited" });
    f.down.add(id);
  }
  expect(await f.once(first), output()).toBe(0);
  const said = waits() ?? "";
  expect(said.length).toBeLessThanOrEqual(500);
  expect(said).toContain(`test_confirm_deletes=${first} confirms deleting`);
  expect(said).toContain('the list "List a of a long name');
  expect(said).toContain("To keep one, restore it in Marfa.");
  expect(said).toMatch(/\.$/);
  expect(moved.filter((id) => said.includes(row(id).id))).toHaveLength(3);
  expect(said).toContain("It waits for 6 rows it would take");
});

it.each([
  [
    "a row that is not among the trashes",
    (_trashes: readonly Change[], context: PreflightContext<Settings>) => {
      context.confirmDeletes({
        vendor: "Test Tasks",
        deletes: [
          { item: "other", what: "it", id: "o", takes: [], type: noteType.id },
        ],
      });
    },
    "confirmDeletes names other, which is not among the trashes or purges of this run",
  ],
  [
    "a row twice",
    (_: readonly Change[], _context: unknown, ask: () => void) => {
      ask();
      ask();
    },
    "twice",
  ],
  [
    "a type with no link",
    (trashes: readonly Change[], context: PreflightContext<Settings>) => {
      context.confirmDeletes({
        vendor: "Test Tasks",
        deletes: trashes.map(({ item }) => ({
          item: item.id,
          what: "it",
          id: "o",
          takes: [],
          type: "test.other",
        })),
      });
    },
    "not test.other",
  ],
] as const)("refuses %s, and sends nothing", async (_, preflight, said) => {
  let on = false;
  const f = await seeded({
    preflight: (trashes, context, ask) => {
      if (on) (preflight as Preflight)(trashes, context, ask);
    },
  });
  on = true;
  trash("work");
  expect(await f.once()).toBe(1);
  expect(f.calls()).toEqual([]);
  expect(output()).toContain(said);
});

it("refuses a connector that does not declare its setting", async () => {
  const f = fixture({ declared: false });
  expect(await f.once()).toBe(1);
  expect(output()).toContain(
    "confirmDeletes needs the setting test_confirm_deletes, which it does not declare",
  );
});
