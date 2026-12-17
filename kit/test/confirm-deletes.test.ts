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
      const asked = trashes.filter(({ item }) => item.type === linkedType.id);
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
        await context.setLink(item, made);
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
        calls.push(to === undefined ? `update ${name}` : `move ${name}`);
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

// The vendor holds the task in the list and Marfa no longer does, though the
// two agree on where it was before both moves.
it("keeps a confirmed delete waiting while a task moved into the list and back is unanswered", async () => {
  const f = await seeded({ journal: true });
  f.lost.add("change");
  move("t3", "work");
  expect(await f.once(), output()).toBe(0);
  expect(f.tasks.get("t3")?.list).toBe("work");
  move("t3", "home");
  trash("work");
  f.down.add("t3");
  expect(await f.once(), output()).toBe(0);
  f.calls();
  expect(await f.once(value()), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(waits()).toContain(row("t3").id);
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

it("hands a row purged while it waits to onChange as any purge", async () => {
  const f = await seeded();
  trash("work");
  expect(await f.once(), output()).toBe(0);
  harness.server.purge("work");
  expect(await f.once(), output()).toBe(0);
  expect(f.seen).toEqual(["purged work"]);
  expect(f.calls()).toEqual(["purge list work"]);
  expect(waits()).toBeUndefined();
});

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
  expect(waits()).toContain("the vendor has not taken it");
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
  expect(f.calls()).toEqual(["update list work"]);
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
  expect(f.calls()).toEqual([]);
  expect(f.lists.has("work")).toBe(true);
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(harness.problems()).toEqual({});
});

it("holds a trash that overtakes an unanswered create, and sends it once confirmed", async () => {
  const f = await seeded({ journal: true });
  const made = harness.server.insert("made", { title: "New" }, linkedType.id);
  f.lost.add("create");
  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual(["create New"]);
  harness.server.trash(made.id);

  expect(await f.once(), output()).toBe(0);
  expect(f.calls()).toEqual([]);
  expect(Object.keys(harness.problems())).toEqual(["deletes-waiting"]);
  expect(waits()).toContain('the list "New" and its 0 tasks');
  const first = value();
  expect(first).toMatch(/^1:/);

  expect(await f.once(first), output()).toBe(0);
  expect(f.calls()).toEqual([`delete list made-${made.id}`]);
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(harness.problems()).toEqual({});
});

it("shares the setting with holdDeletes, neither spending the other's value", async () => {
  const f = await seeded({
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
  });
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
    "confirmDeletes names other, which is not among the trashes of this run",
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
