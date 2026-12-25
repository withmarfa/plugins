import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Agreement } from "../src/agreement.js";
import type {
  Change,
  ConnectionDefinition,
  Entry,
  Target,
} from "../src/define.js";
import { Declined, Refused, Unreachable } from "../src/rows.js";
import { Harness, testType, vendor, type Vendor } from "./harness.js";
import type { Request, Row } from "./scripted-server.js";

const between = (
  id: string,
  cardinality: ConnectionDefinition["cardinality"],
): ConnectionDefinition => ({
  id,
  cardinality,
  from_type_constraints: [testType.id],
  to_type_constraints: [testType.id],
});
const inList = between("test.in-list", "many-to-one");
const blocks = between("test.blocks", "many-to-many");
const holds = between("test.holds", "one-to-many");
const inCollection = between("in-collection", "many-to-many");
const childOf: ConnectionDefinition = {
  ...between("child-of", "many-to-one"),
  cascade_on_delete: "cascade",
};

type Named = Record<string, readonly (string | [string, number])[]>;
type Failing = "unsent" | "unanswered" | Error;

const agreements = "POST /connectors/connector-1/agreements";
const saves = ({ method, path }: Request): boolean =>
  `${method} ${path}` === agreements;
const draws = ({ method, path }: Request): boolean =>
  path.startsWith("/edges") && method !== "GET";
// From the request after one for which `on` answers.
const after = (on: (request: Request) => boolean, times = 1) => {
  let seen = 0;
  return (request: Request): boolean => {
    const past = seen >= times;
    if (on(request)) seen += 1;
    return past;
  };
};
const savesMarks = (request: Request): boolean =>
  saves(request) && JSON.stringify(request.body).includes('"writing"');

let harness: Harness;
let held: Vendor;
// What the service holds of each item's connections.
let service: Map<string, Record<string, Map<string, number | undefined>>>;
let failing: Failing | undefined;
// Hands over only what changed since the last run that ended well.
let changed: Set<string> | undefined;

beforeEach(async () => {
  harness = await Harness.create();
  service = new Map();
  failing = undefined;
  changed = undefined;
  const all = [inList, blocks, holds, inCollection];
  harness.server.grants = {
    type_permissions: { [testType.id]: "write" },
    edge_permissions: Object.fromEntries([
      ...all.map(({ id }) => [id, "write"]),
      ["parent-of", "write"],
    ]),
  };
  // The test's type holds no container role, which the instance's own
  // constraint asks of the target.
  const served = harness.server.edgeTypes.get("in-collection");
  if (served !== undefined) served["to_type_constraints"] = ["*"];
  held = vendor();
  held.connections = [...all, childOf];
  held.answer = take;
  held.twoWayRead = async (context) => {
    await context.upsert(
      testType.id,
      [...service.keys()]
        .filter((id) => changed === undefined || changed.has(id))
        .map(entry),
    );
  };
});
afterEach(() => harness.close());

function entry(id: string): Entry {
  return {
    source_id: id,
    properties: { title: id, vendor_id: id },
    connections: Object.fromEntries(
      Object.entries(service.get(id) ?? {}).map(([type, targets]) => [
        type,
        [...targets].map(([target, position]): Target => ({
          type: testType.id,
          id: target,
          ...(position !== undefined && { position }),
        })),
      ]),
    ),
  };
}

function put(id: string, named: Named = {}): void {
  service.set(id, {
    ...service.get(id),
    ...Object.fromEntries(
      Object.entries(named).map(([type, targets]) => [
        type,
        new Map(
          targets.map((one) =>
            typeof one === "string" ? [one, undefined] : one,
          ),
        ),
      ]),
    ),
  });
  changed?.add(id);
}

const linkOf = ({ properties }: Pick<Row, "properties">): string =>
  String(properties["vendor_id"] ?? properties["title"]);

function take(change: Change): Entry | undefined {
  const { failing: how } = { failing };
  failing = undefined;
  if (how === "unsent") throw new Unreachable("not sent");
  if (how instanceof Error) throw how;
  const id = linkOf(change.item);
  if (change.kind === "trashed" || change.kind === "purged") service.delete(id);
  else {
    const held = service.get(id) ?? {};
    service.set(id, held);
    for (const [type, { added, removed, moved }] of Object.entries(
      change.connections ?? {},
    )) {
      const one = [inList.id, childOf.id].includes(type);
      const targets = (held[type] ??= new Map());
      for (const row of removed) targets.delete(linkOf(row));
      if (one && added.length > 0) targets.clear();
      for (const row of added)
        targets.set(linkOf(row), row.position ?? undefined);
      for (const { item, position } of moved)
        targets.set(linkOf(item), position ?? undefined);
    }
  }
  if (how === "unanswered") throw new Unreachable("no answer");
  return undefined;
}

const row = (id: string) => harness.server.row(id);
const targetsOf = (id: string, type: string): string[] =>
  harness.server
    .targetsOf(row(id).id, type)
    .map((target) => linkOf(harness.server.byId(target)))
    .sort();
const edgeOf = (id: string, type: string, target?: string) => {
  const edge = harness.server.edges.find(
    (one) =>
      one.from_id === row(id).id &&
      one.edge_type === type &&
      (target === undefined || one.to_id === row(target).id),
  );
  if (edge === undefined) throw new Error(`no ${type} from ${id}`);
  return edge;
};
const atService = (id: string, type: string): string[] =>
  [...(service.get(id)?.[type]?.keys() ?? [])].sort();
const agreement = (id: string) =>
  harness.agreement(row(id).id) as Agreement | undefined;

// As a person draws, removes or moves one in Marfa.
const draw = (id: string, type: string, target: string, position?: number) =>
  harness.server.drawEdge(
    row(id).id,
    row(target).id,
    type,
    position === undefined ? {} : { position },
  );
const erase = (id: string, type: string, target?: string) => {
  harness.server.removeEdge(edgeOf(id, type, target).id);
};
const move = (id: string, type: string, target: string) =>
  harness.server.updateEdge(edgeOf(id, type).id, { to_id: row(target).id });

function sent(): unknown[] {
  return held.changes.map(({ kind, item, connections }) => ({
    [kind === "updated" ? linkOf(item) : `${kind} ${linkOf(item)}`]:
      Object.fromEntries(
        Object.entries(connections ?? {}).map(
          ([type, { added, removed, moved }]) => [
            type,
            [
              ...added.map((row) => `+${linkOf(row)}`),
              ...removed.map((row) => `-${linkOf(row)}`),
              ...moved.map(
                ({ item, position }) => `${linkOf(item)}@${String(position)}`,
              ),
            ],
          ],
        ),
      ),
  }));
}

async function run(): Promise<unknown[]> {
  held.changes = [];
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  changed?.clear();
  return sent();
}

// Every item and what it is connected to, agreed by both sides.
async function agreed(named: Record<string, Named>): Promise<void> {
  for (const [id, of] of Object.entries(named)) put(id, of);
  await run();
  expect(await run()).toEqual([]);
}

const conditions = () =>
  Object.keys(harness.problems()).filter((key) => /^connection/.test(key));

describe("after a run that stopped as it wrote the service's connections", () => {
  const cutOff = async (from: (request: Request) => boolean) => {
    held.changes = [];
    expect(await harness.cutOff(held, from)).not.toBe(0);
  };

  describe.each([
    ["before the first", after(savesMarks)],
    ["after the first", after(draws)],
    ["after the last", after(draws, 2)],
  ])("%s was written", (_, from) => {
    beforeEach(async () => {
      await agreed({
        a: { [inList.id]: ["one"], [blocks.id]: ["x"] },
        one: {},
        two: {},
        x: {},
        y: {},
      });
      changed = new Set();
      put("a", { [inList.id]: ["two"], [blocks.id]: ["y"] });
    });

    it("sends nothing, and holds what the service does", async () => {
      await cutOff(from);
      expect(await run()).toEqual([]);
      expect(targetsOf("a", inList.id)).toEqual(["two"]);
      expect(targetsOf("a", blocks.id)).toEqual(["y"]);
      expect(await run()).toEqual([]);
      expect(conditions()).toEqual([]);
      expect(agreement("a")?.edges).toBeUndefined();
    });
  });
});
