import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry, TypeDefinition } from "../src/define.js";
import { keyHash, packed } from "../src/holds.js";
import { linkToKeep } from "../src/purged-links.js";
import { Unreachable } from "../src/rows.js";
import {
  Harness,
  linkedType,
  noteType,
  testFields,
  twoWayConnector,
  vendor,
  type Vendor,
} from "./harness.js";
import { start } from "./installed.js";
import type { Request } from "./scripted-server.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const own = linkedType.id;
const entry = (name: string): Entry => ({
  source_id: name,
  properties: { title: name, vendor_id: `v-${name}` },
});
const idOf = (name: string): string => harness.server.row(name).id;

// A service that holds the records of these names, and each delete it was asked
// for. A record deleted once more is answered as gone.
class Service {
  readonly records: Set<string>;
  readonly notes = new Set<string>();
  readonly deletes: string[] = [];
  readonly held: Vendor;
  // What it made, by the ID of the item it made it for, as a request names it.
  private readonly made = new Map<string, string>();

  constructor(...names: string[]) {
    this.records = new Set(names);
    this.held = {
      ...vendor(),
      journaled: true,
      vendorIdFor: (change) => {
        const { type, properties } = change.item;
        if (change.kind === "created") {
          const name = String(properties["title"]);
          this.records.add(name);
          this.made.set(change.item.id, `v-${name}`);
          return `v-${name}`;
        }
        if (change.kind !== "purged") return undefined;
        const held = properties["vendor_id"];
        const link =
          typeof held === "string"
            ? held
            : (this.made.get(change.item.id) ?? "none");
        this.deletes.push(link);
        (type === noteType.id ? this.notes : this.records).delete(
          link.slice("v-".length),
        );
        return undefined;
      },
    };
  }

  // As it stands when the run reads it, after what the run sent first.
  read(): Vendor {
    this.held.twoWayRead ??= async (context) => {
      await context.upsert(own, [...this.records].map(entry));
      if (this.held.notes !== undefined)
        await context.upsert(
          noteType.id,
          [...this.notes].map((name) => ({
            ...entry(name),
            source_id: `note-${name}`,
          })),
        );
    };
    return this.held;
  }

  async run(exit = 0): Promise<void> {
    expect(
      await harness.twoWay(this.read()),
      harness.lines.slice(-6).join("\n"),
    ).toBe(exit);
  }

  // Ends the run at the first request that `from` answers for.
  cutOff(from: (request: Request) => boolean): Promise<number> {
    return harness.cutOff(this.read(), from);
  }
}

// Maps the kind onto a type of the owner's with these fields.
function onto(target: string, fields = ["title", "vendor_id"]): void {
  const { server } = harness;
  if (!server.types.has(target))
    server.installType({
      id: target,
      label: "Probe",
      fields: Object.fromEntries(
        fields.map((field) => [field, { type: "string" }]),
      ),
    });
  server.mapping.version += 1;
  server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    tier: "feed",
    ...(!fields.includes("vendor_id") && {
      fields: Object.fromEntries(
        fields.map((field) => [field, { from: field }]),
      ),
    }),
  };
  server.saveMapping();
}

const writesAgreements = ({ method, path }: Request): boolean =>
  method === "POST" && path.endsWith("/agreements");
const asked = (method: string, end: string): Request[] =>
  harness.server.requests.filter(
    (request) => request.method === method && request.path.endsWith(end),
  );
const links = (): string[] =>
  [...harness.server.purgedLinks.values()].map(({ link }) => link).sort();
// But for the entries that a purge in Marfa keeps out.
const conditions = (): string[] =>
  Object.keys(harness.problems())
    .filter((key) => key !== "remembered")
    .sort();

function withNotes(service: Service, ...names: string[]): void {
  harness.server.grants = {
    type_permissions: { [own]: "write", [noteType.id]: "write" },
    edge_permissions: {},
  };
  service.held.notes = [];
  for (const name of names) service.notes.add(name);
}

function binAndPurge(name: string): string {
  const id = idOf(name);
  harness.server.trash(id);
  harness.server.purgeById(id);
  return id;
}

// As the released kit left it: no agreement holds a link in Marfa, and the state
// keeps hashes of the ones that it agreed since it last read the log.
function asReleased(agreed: readonly string[] = [], unagreed: string[] = []) {
  const { server } = harness;
  for (const held of server.agreements.values())
    Reflect.deleteProperty(held, "link");
  const state = harness.kept();
  Reflect.deleteProperty(state, "linked");
  Object.assign(state, {
    ...(agreed.length > 0 && {
      agreedSince: packed(
        agreed.map((name) => keyHash(`${own} ${idOf(name)}`, `v-${name}`)),
      ),
    }),
    ...(unagreed.length > 0 && {
      unagreed: packed(unagreed.map((name) => keyHash("", idOf(name)))),
    }),
  });
}

describe("the link of an agreement", () => {
  it("goes to Marfa with the kind it is of", async () => {
    const service = new Service("a");
    withNotes(service, "a");
    await service.run();
    expect(
      [...harness.server.agreements.values()].map(({ link }) => link).sort(),
    ).toEqual([`${own} v-a`, `${noteType.id} v-a`]);
  });

  it.each([
    ["holds a NUL", "v\0"],
    ["is longer than Marfa takes with its kind", "v".repeat(16_380)],
  ])(
    "stays out where it %s, since it would refuse a whole batch",
    (_, link) => {
      expect(linkToKeep(own, link)).toBeUndefined();
      expect(linkToKeep(own, "v")).toBe(`${own} v`);
    },
  );
});

describe("a purge", () => {
  it("deletes the record that Marfa's link names, and the link goes after it", async () => {
    const service = new Service("a", "b");
    await service.run();
    const id = binAndPurge("a");
    expect(links()).toEqual([`${own} v-a`]);
    harness.server.requests.length = 0;
    let atDelete: string[] = [];
    let kept: unknown;
    const { vendorIdFor } = service.held;
    service.held.vendorIdFor = (change) => {
      atDelete = links();
      kept = structuredClone(harness.kept());
      return vendorIdFor?.(change);
    };
    await service.run();
    expect(service.deletes).toEqual(["v-a"]);
    expect(atDelete).toEqual([`${own} v-a`]);
    expect(kept).toMatchObject({ outbound: [{ purged: { held: true } }] });
    expect(links()).toEqual([]);
    const clears = asked("POST", "/agreements").filter(({ body }) =>
      (body as { clear: string[] }).clear.includes(id),
    );
    expect(clears).toHaveLength(1);
    // The state says that it's settled by then.
    const order = harness.server.requests.map(({ method, path }) =>
      [method, path.split("/").at(-1)].join(" "),
    );
    expect(order.lastIndexOf("POST agreements")).toBeGreaterThan(
      order.lastIndexOf("PUT state"),
    );
    await service.run();
    expect(service.deletes).toEqual(["v-a"]);
    expect(harness.kept()).not.toHaveProperty("uncleared");
    expect(harness.problems()).toEqual({});
  });

  it("deletes nothing where Marfa holds no link of it, and says so", async () => {
    const service = new Service("a", "b");
    await service.run();
    const id = binAndPurge("a");
    binAndPurge("b");
    harness.server.purgedLinks.delete(id);
    await service.run();
    expect(service.deletes).toEqual(["v-b"]);
    expect(conditions()).toContain(`purge-unvouched:${id}`);
  });

  it("deletes no record of another kind that has the same ID", async () => {
    const service = new Service("a", "b");
    withNotes(service, "a");
    await service.run();
    const [moved] = harness.server.rows.filter(
      ({ type, source_id }) => type === own && source_id === "a",
    );
    const [note] = harness.server.rows.filter(
      ({ type }) => type === noteType.id,
    );
    if (moved === undefined || note === undefined) throw new Error("no rows");
    // The note goes too, so nothing in Marfa stands under the ID.
    for (const { id } of [note, moved]) {
      if (id === moved.id) harness.server.retype(id, noteType.id);
      harness.server.trash(id);
      if (id === moved.id) harness.server.purgeById(id);
    }
    await service.run();
    expect([...service.notes]).toEqual(["a"]);
    expect(service.deletes).toEqual([]);
    expect(conditions()).toContain(`purge-unvouched:${moved.id}`);
  });

  it("isn't sent once its item is back, restored just before the delete", async () => {
    const service = new Service("a", "b");
    await service.run();
    const id = idOf("a");
    const restore = harness.server.backup(id);
    binAndPurge("a");
    binAndPurge("b");
    harness.server.beforeAnswer = ({ path, body }) => {
      if (!path.endsWith("/agreements/lookup") || service.held.runs < 2) return;
      if ((body as { item_ids: string[] }).item_ids.join() !== id) return;
      harness.server.beforeAnswer = undefined;
      restore();
    };
    await service.run();
    expect(service.deletes).toEqual(["v-b"]);
    expect(harness.problems()["purges-let-go:returned"]).toContain(id);
    // The clear of the other's link takes no agreement of the one that is back.
    expect(harness.agreement(id)).toBeDefined();
    await service.run();
    expect(service.deletes).toEqual(["v-b"]);
    expect(harness.server.byId(id).state).toBe("active");
  });

  it("is sent anew for an item restored under its ID and purged again", async () => {
    const service = new Service("a", "b");
    await service.run();
    const id = idOf("a");
    const restore = harness.server.backup(id);
    binAndPurge("a");
    restore();
    await service.run();
    expect(service.deletes).toEqual([]);
    expect(links()).toEqual([]);
    harness.server.trash(id);
    harness.server.purgeById(id);
    await service.run();
    expect(service.deletes).toEqual(["v-a"]);
  });

  it("isn't sent while another item stands for the same record", async () => {
    const service = new Service("a");
    const target = "common.probe";
    onto(target);
    await service.run();
    const second = harness.server.insert(
      "b",
      { title: "a", vendor_id: "v-a" },
      target,
      "test",
    );
    harness.server.agreements.set(second.id, {
      ...structuredClone(harness.server.agreements.get(idOf("a"))),
      waiting: false,
      record: structuredClone(harness.agreement(idOf("a")) ?? {}),
      updated_at: second.updated_at,
    });
    binAndPurge("b");
    expect(links()).toEqual([`${own} v-a`]);
    await service.run();
    expect(service.deletes).toEqual([]);
    expect(links()).toEqual([]);
    binAndPurge("a");
    await service.run();
    expect(service.deletes).toEqual(["v-a"]);
  });

  it("isn't sent for an item that wasn't in the bin, and says what may remain", async () => {
    const service = new Service("a", "b");
    await service.run();
    harness.server.removeWithApp(idOf("a"));
    binAndPurge("b");
    await service.run();
    expect(service.deletes).toEqual(["v-b"]);
    expect(harness.problems()["purges-let-go:removed"]).toContain("v-a");
    expect(links()).toEqual([]);
    await service.run();
    expect(service.deletes).toEqual(["v-b"]);
    expect(conditions()).toEqual([]);
  });

  // Neither names a record that the service never had.
  it("says nothing of an item that the service never had", async () => {
    const service = new Service("a");
    withNotes(service);
    await service.run();
    const turn = (enabled: boolean): void => {
      harness.server.mapping.version += 1;
      harness.server.mapping.kinds["entry"] = { enabled, tier: "feed" };
    };
    const make = (title: string) =>
      harness.server.insert(undefined, { title }, own, "person").id;
    const removed = make("removed before a run read it");
    harness.server.removeWithApp(removed);
    await service.run();
    expect(conditions()).toEqual([]);
    const id = make("the service says that it didn't take it");
    const error = new Unreachable("busy", {
      requestNotApplied: true,
      retryAt: harness.clock.now().toISOString(),
    });
    service.held.pushFail = { id, error };
    await service.run();
    expect(harness.kept()["outbound"]).toHaveLength(1);
    harness.server.removeWithApp(id);
    await service.run();
    expect(conditions()).toEqual([]);
    service.held.changes.length = 0;
    turn(false);
    await service.run();
    const binned = make("in the bin before the kind was on");
    harness.server.trash(binned);
    turn(true);
    await service.run();
    harness.server.purgeById(binned);
    await service.run();
    expect(service.held.changes).toEqual([]);
    expect(conditions()).toEqual([]);
  });

  it("made while a run is under way is sent by the next", async () => {
    const service = new Service("a", "b");
    await service.run();
    const { twoWayRead } = service.held;
    service.held.twoWayRead = async (context) => {
      await twoWayRead?.(context);
      if (service.held.runs === 2) binAndPurge("a");
    };
    harness.server.edit(idOf("a"), { title: "Edited" });
    await service.run();
    expect(service.deletes).toEqual([]);
    expect(links()).toEqual([`${own} v-a`]);
    await service.run();
    expect(service.deletes).toEqual(["v-a"]);
    expect(links()).toEqual([]);
  });

  it.each([
    ["before the answer is journaled", false],
    ["once the answer is journaled", true],
  ])(
    "deletes what the connector made for an item purged %s, before its agreement was kept",
    async (_, acknowledged) => {
      const service = new Service();
      await service.run();
      const { id } = harness.server.insert(
        undefined,
        { title: "a" },
        own,
        "person",
      );
      harness.server.beforeAnswer = (request) => {
        const [record] = (harness.kept()["outbound"] ?? []) as {
          acknowledged: boolean;
        }[];
        if (
          !writesAgreements(request) ||
          !service.records.has("a") ||
          record?.acknowledged !== acknowledged
        )
          return;
        harness.server.beforeAnswer = undefined;
        harness.server.trash(id);
        harness.server.purgeById(id);
        // The journal alone knows the record.
        harness.server.purgedLinks.clear();
      };
      await service.run();
      expect(harness.server.beforeAnswer).toBeUndefined();
      expect([...service.records]).toEqual(["a"]);
      expect(harness.kept()["outbound"]).toHaveLength(1);
      for (let run = 0; run < 2; run += 1) await service.run();
      expect(service.deletes).toEqual(["v-a"]);
      expect([...service.records]).toEqual([]);
      expect(harness.server.rows).toEqual([]);
      expect(harness.kept()["outbound"]).toBeUndefined();
    },
  );

  it("isn't sent where it was made while the plugin wasn't installed, and says so", async () => {
    const service = new Service("a", "b");
    await service.run();
    harness.server.pluginInstalled = false;
    const id = binAndPurge("a");
    harness.server.pluginInstalled = true;
    binAndPurge("b");
    await service.run();
    expect(service.deletes).toEqual(["v-b"]);
    expect(conditions()).toContain(`purge-unvouched:${id}`);
  });
});

// No run knows whether the service took the write, so the record may be there.
describe("an item removed with an app's data while a write of it has no answer", () => {
  const removeOver = async (
    write: "create" | "trash",
    lost: "answer" | "send",
  ): Promise<{ service: Service; id: string }> => {
    const service = new Service("a", "b");
    await service.run();
    const id =
      write === "trash"
        ? idOf("a")
        : harness.server.insert(undefined, { title: "made" }, own, "app").id;
    if (write === "trash") harness.server.trash(id);
    if (lost === "send") {
      service.held.unreachable = new Set([id]);
      await service.run();
      service.held.unreachable = undefined;
    } else {
      const { vendorIdFor } = service.held;
      let isDown = false;
      service.held.vendorIdFor = (change) => {
        isDown = true;
        return vendorIdFor?.(change);
      };
      await service.cutOff(() => isDown);
      service.held.vendorIdFor = vendorIdFor;
      // Its row took no link, so the service's listing would make another.
      service.held.twoWayRead = async (context) => {
        await context.upsert(own, [entry("b")]);
      };
    }
    expect(harness.kept()["outbound"]).toMatchObject([{ acknowledged: false }]);
    if (write === "trash") harness.server.restore(id);
    return { service, id };
  };

  it.each([
    ["create", "answer"],
    ["create", "send"],
    ["trash", "answer"],
    ["trash", "send"],
  ] as const)(
    "is deleted nowhere, and is named: a %s, whose %s was lost",
    async (write, lost) => {
      const { service, id } = await removeOver(write, lost);
      harness.server.removeWithApp(id);
      await service.run();
      expect(service.deletes).toEqual([]);
      expect(harness.problems()["purges-let-go:removed"]).toContain(
        write === "trash" ? "v-a" : id,
      );
      await service.run();
      expect(service.deletes).toEqual([]);
      expect(harness.kept()["outbound"]).toBeUndefined();
      expect(conditions()).toEqual([]);
    },
  );

  // The same item, deleted by a person.
  it.each([
    ["create", "v-made"],
    ["trash", "v-a"],
  ] as const)(
    "is deleted there once a person deletes it: a %s",
    async (write, link) => {
      const { service, id } = await removeOver(write, "answer");
      harness.server.purgeById(id);
      await service.run();
      expect(service.deletes).toEqual([link]);
    },
  );

  it("is named, though its kind was turned off since", async () => {
    const service = new Service("b");
    withNotes(service);
    await service.run();
    const { id } = harness.server.insert(
      undefined,
      { title: "made" },
      own,
      "app",
    );
    service.held.unreachable = new Set([id]);
    await service.run();
    service.held.unreachable = undefined;
    harness.server.mapping.version += 1;
    harness.server.mapping.kinds["entry"] = { enabled: false, tier: "feed" };
    harness.server.removeWithApp(id);
    await service.run();
    expect(harness.problems()["purges-let-go:removed"]).toContain(id);
    expect(service.deletes).toEqual([]);
    expect(harness.kept()["outbound"]).toBeUndefined();
  });
});

describe("a purge that waited, of an item that was restored and purged again", () => {
  it.each([true, false])(
    "is let go and named, since no run agreed the item again (journaled: %s)",
    async (journaled) => {
      const service = new Service("a", "b");
      service.held.journaled = journaled;
      await service.run();
      const id = idOf("a");
      const restore = harness.server.backup(id);
      binAndPurge("a");
      service.held.unreachable = new Set([id]);
      await service.run();
      service.held.unreachable = undefined;
      restore();
      // As the service had none of it when the item came back.
      harness.server.agreements.delete(id);
      harness.server.trash(id);
      harness.server.purgeById(id);
      await service.run();
      expect(service.deletes).toEqual([]);
      const said = Object.entries(harness.problems());
      expect(said.map(([key]) => key)).toContain(`purge-unvouched:${id}`);
      expect(said.flat().join()).not.toContain("in Marfa again");
      await service.run();
      expect(service.deletes).toEqual([]);
      expect(conditions()).toEqual([]);
      expect(harness.kept()).not.toHaveProperty("outbound");
      expect(harness.kept()).not.toHaveProperty("purges");
    },
  );
});

describe("a purge of an item with a change that the service hasn't settled", () => {
  // Everything that the service was asked for the item since, but its deletes.
  const sentSince = ({ held }: Service, from: number): string[] =>
    held.changes
      .slice(from)
      .map(({ kind }) => kind)
      .filter((kind) => kind !== "purged");
  const expectSettled = async (service: Service, id: string): Promise<void> => {
    const deletes = [...service.deletes];
    await service.run();
    expect(service.deletes).toEqual(deletes);
    expect(conditions()).toEqual([]);
    expect(harness.server.purgedLinks.has(id)).toBe(false);
    for (const key of ["outbound", "purges", "uncleared"])
      expect(harness.kept()).not.toHaveProperty(key);
  };

  it.each([
    ["wasn't sent", true],
    ["wasn't sent", false],
    ["got no answer", true],
    ["got no answer", false],
  ] as const)(
    "goes once by the link that Marfa keeps, where its second trash %s (journaled: %s)",
    async (how, journaled) => {
      const service = new Service("a", "b");
      service.held.journaled = journaled;
      service.held.revive = "delivered";
      service.held.answer = ({ kind }) =>
        kind === "trashed" ? entry("a") : undefined;
      await service.run();
      const id = idOf("a");
      harness.server.trash(id);
      await service.run();
      expect(harness.agreement(id)).toHaveProperty("delivered");
      harness.server.restore(id);
      harness.server.trash(id);
      if (how === "got no answer") {
        service.held.unreachable = new Set([id]);
        await service.run();
        service.held.unreachable = undefined;
      }
      const from = service.held.changes.length;
      harness.server.purgeById(id);
      await service.run();
      expect(service.deletes).toEqual(["v-a"]);
      expect(sentSince(service, from)).toEqual([]);
      await expectSettled(service, id);
    },
  );

  it.each([
    ["the send", "in the bin at once"],
    ["the answer", "in the bin at once"],
    ["the answer", "in the bin over a run"],
  ] as const)(
    "goes once by the journal, where a create with a status had %s lost (%s)",
    async (lost, when) => {
      const kindType: TypeDefinition = {
        ...linkedType,
        fields: {
          ...linkedType.fields,
          status: {
            type: "status",
            status_values: [
              { value: "open", group: "not_started" },
              { value: "doing", group: "in_progress" },
              { value: "done", group: "completed" },
            ],
          },
        },
      };
      harness.server.types.set(own, kindType);
      const service = new Service("b");
      Object.assign(service.held, {
        kindType,
        kindFields: [...testFields, "status"],
      });
      await service.run();
      const { id } = harness.server.insert(
        undefined,
        { title: "made", status: "doing" },
        own,
        "person",
      );
      const { vendorIdFor } = service.held;
      service.held.vendorIdFor = (change) => {
        if (lost === "the answer") vendorIdFor?.(change);
        throw new Unreachable("no answer");
      };
      service.held.twoWayRead = async (context) => {
        await context.upsert(own, [entry("b")]);
      };
      await service.run();
      expect(harness.kept()["outbound"]).toMatchObject([
        { change: { kind: "created" }, acknowledged: false },
      ]);
      // Set after the create carried the one that it started with.
      harness.server.edit(id, { status: "done" });
      harness.server.trash(id);
      if (when === "in the bin over a run") await service.run();
      service.held.vendorIdFor = vendorIdFor;
      const from = service.held.changes.length;
      harness.server.purgeById(id);
      await service.run();
      expect(service.deletes).toEqual([
        lost === "the answer" ? "v-made" : "none",
      ]);
      expect(sentSince(service, from)).toEqual([]);
      await expectSettled(service, id);
    },
  );

  it.each(["at once", "over a run"])(
    "goes once, where the remake of its item had its answer lost (in the bin %s)",
    async (when) => {
      const service = new Service("a", "b");
      await service.run();
      const id = idOf("a");
      harness.server.trash(id);
      await service.run();
      harness.server.restore(id);
      let isDown = false;
      service.held.gone = new Map([[id, "v-a2"]]);
      service.held.remaking = () => {
        isDown = true;
      };
      await service.cutOff(() => isDown);
      Object.assign(service.held, { remaking: undefined, gone: undefined });
      harness.server.trash(id);
      if (when === "over a run") await service.run();
      const from = service.held.changes.length;
      harness.server.purgeById(id);
      await service.run();
      expect(service.deletes).toEqual(["v-a"]);
      expect(sentSince(service, from)).toEqual([]);
      await expectSettled(service, id);
    },
  );

  it.each([
    ["at once", true],
    ["at once", false],
    ["over a run", true],
    ["over a run", false],
  ] as const)(
    "goes by the link that Marfa keeps, where an edit of it was left (in the bin %s, journaled: %s)",
    async (when, journaled) => {
      const service = new Service("a", "b");
      service.held.journaled = journaled;
      await service.run();
      const id = idOf("a");
      harness.server.edit(id, { note: "Mine" });
      service.held.unreachable = new Set([id]);
      await service.run();
      Object.assign(service.held, {
        unreachable: undefined,
        declined: new Set([id]),
        leave: true,
      });
      await service.run();
      service.held.declined = undefined;
      harness.server.trash(id);
      if (when === "over a run") await service.run();
      const from = service.held.changes.length;
      harness.server.purgeById(id);
      await service.run();
      expect(service.deletes).toEqual(["v-a"]);
      expect(sentSince(service, from)).toEqual([]);
      await expectSettled(service, id);
    },
  );
});

// Conditions go to the log and to telemetry.
describe("a condition on a purge that isn't sent", () => {
  it.each([
    ["an ID", "v-diary", "the item held v-diary,"],
    ["an address", "someone@example.com/e1", "the item held …/e1,"],
    ["a text", "My link", undefined],
  ])(
    "names the item by its ID and its link, never by a text or an address: %s",
    async (_, link, shown) => {
      const service = new Service("b");
      await service.run();
      const { id } = harness.server.insert(
        undefined,
        { title: "My diary", vendor_id: link },
        own,
        "person",
      );
      harness.server.trash(id);
      harness.server.purgeById(id);
      await service.run();
      const condition = harness.problems()[`purge-unvouched:${id}`];
      expect(condition).toContain(`the purge of ${id} is not`);
      if (shown === undefined) expect(condition).not.toContain("held");
      else expect(condition).toContain(shown);
      expect([condition, ...harness.lines].join()).not.toMatch(/My|someone/);
    },
  );
});

describe("a purge made while its kind was off", () => {
  const turn = (enabled: boolean): void => {
    harness.server.mapping.version += 1;
    harness.server.mapping.kinds["entry"] = { enabled, tier: "feed" };
  };

  it("keeps its link until the kind is on again, then deletes nothing and says what may remain", async () => {
    const service = new Service("a", "b");
    withNotes(service);
    await service.run();
    turn(false);
    await service.run();
    binAndPurge("a");
    await service.run();
    expect(links()).toEqual([`${own} v-a`]);
    turn(true);
    await service.run();
    expect(service.deletes).toEqual([]);
    expect(harness.problems()["purges-left"]).toContain("v-a");
    expect(links()).toEqual([]);
  });

  it("is named once the connector sends changes of the kind again", async () => {
    const service = new Service("a", "b");
    withNotes(service);
    await service.run();
    service.held.carries = [noteType.id];
    await service.run();
    binAndPurge("a");
    await service.run();
    await service.run();
    expect(conditions()).toEqual([]);
    service.held.carries = undefined;
    await service.run();
    expect(service.deletes).toEqual([]);
    expect(harness.problems()["purges-left"]).toContain("v-a");
    expect(links()).toEqual([]);
  });

  it("is let go without a word where the kind only comes in", async () => {
    const service = new Service("a", "b");
    withNotes(service);
    service.held.direction = "in";
    service.held.carries = [noteType.id];
    await service.run();
    binAndPurge("a");
    for (let run = 0; run < 2; run += 1) await service.run();
    expect(conditions()).toEqual([]);
    expect(links()).toEqual([]);
  });

  it("is let go without a word where Marfa's own clean-up put the item in the bin", async () => {
    const service = new Service("a", "b");
    withNotes(service);
    service.held.carries = [noteType.id];
    await service.run();
    const id = idOf("a");
    harness.server.trash(id, null);
    harness.server.purgeById(id);
    await service.run();
    expect(links()).toEqual([]);
    service.held.carries = undefined;
    await service.run();
    expect(conditions()).toEqual([]);
  });

  it("is let go without a word where the connector's policy left the item to the service", async () => {
    const service = new Service("a", "b");
    withNotes(service);
    await service.run();
    service.held.policy = () => ({ owned: false });
    binAndPurge("a");
    await service.run();
    expect(service.deletes).toEqual([]);
    expect(conditions()).toEqual([]);
    expect(links()).toEqual([]);
  });

  it("is named where the kit had stopped the kind, since its type was missing", async () => {
    const service = new Service("a", "b");
    withNotes(service);
    onto("common.probe");
    await service.run();
    const type = harness.server.types.get("common.probe");
    harness.server.types.delete("common.probe");
    await service.run();
    if (type !== undefined) harness.server.types.set("common.probe", type);
    binAndPurge("a");
    harness.server.types.delete("common.probe");
    await service.run();
    expect(conditions()).not.toEqual([]);
    if (type !== undefined) harness.server.types.set("common.probe", type);
    await service.run();
    const named = harness.problems()["purges-left"] ?? "";
    expect(service.deletes.join() + named).toContain("v-a");
    expect(links()).toEqual([]);
  });

  it("isn't sent for one in the bin before the kind was on, and says what may remain", async () => {
    const service = new Service("a", "b");
    withNotes(service);
    await service.run();
    turn(false);
    await service.run();
    const id = idOf("a");
    harness.server.trash(id);
    turn(true);
    await service.run();
    harness.server.purgeById(id);
    binAndPurge("b");
    await service.run();
    expect(service.deletes).toEqual(["v-b"]);
    expect(harness.problems()["purges-let-go:before"]).toContain("v-a");
    expect(links()).toEqual([]);
  });

  it("is sent where the kind was only mapped onto another type", async () => {
    const service = new Service("a", "b");
    await service.run();
    binAndPurge("a");
    onto("common.probe");
    await service.run();
    expect(service.deletes).toEqual(["v-a"]);
    expect(links()).toEqual([]);
  });

  it("is sent where the mapping leaves the link and other fields out", async () => {
    onto("common.bare", ["title"]);
    const service = new Service("a", "b");
    await service.run();
    binAndPurge("a");
    await service.run();
    expect(service.deletes).toEqual(["v-a"]);
    expect(links()).toEqual([]);
  });
});

describe("the list of purged links", () => {
  it("deletes nothing by itself: a link that no log shows is named and cleared", async () => {
    const service = new Service("a", "b");
    await service.run();
    binAndPurge("a");
    harness.server.retired = harness.server.head;
    binAndPurge("b");
    await service.run();
    expect(service.deletes).toEqual([]);
    expect(harness.problems()["purges-left"]).toMatch(/^2 items .*v-a, v-b/);
    expect(links()).toEqual([]);
    await service.run();
    expect(service.deletes).toEqual([]);
    expect(conditions()).toEqual([]);
  });

  it("names and clears a link that a restore brought, and deletes nothing", async () => {
    const service = new Service("a", "b");
    await service.run();
    const id = binAndPurge("a");
    const link = harness.server.purgedLinks.get(id);
    if (link === undefined) throw new Error("no link");
    link.restored_at = link.purged_at;
    harness.server.log.splice(
      harness.server.log.findIndex(({ event }) => event === "item.purged"),
      1,
    );
    binAndPurge("b");
    await service.run();
    expect(service.deletes).toEqual(["v-b"]);
    expect(harness.problems()["purges-left:restored"]).toContain("v-a");
    expect(links()).toEqual([]);
  });

  it.each([true, false])(
    "deletes an item purged in a restored Marfa before the connector first ran there, or names it (in the log: %s)",
    async (isLogged) => {
      const service = new Service("a", "b");
      await service.run();
      harness.server.restoreElsewhere();
      const id = binAndPurge("a");
      if (!isLogged) harness.server.retired = harness.server.head;
      await service.run();
      expect(service.deletes).toEqual(isLogged ? ["v-a"] : []);
      if (isLogged)
        expect(harness.problems()).not.toHaveProperty("purges-left");
      else expect(harness.problems()["purges-left"], id).toContain("v-a");
      expect(links()).toEqual([]);
    },
  );

  it("is cleared without a word where the run that settled them got no answer to the clear", async () => {
    const service = new Service("a", "b", "c");
    await service.run();
    binAndPurge("a");
    const clears = (request: Request): boolean =>
      writesAgreements(request) &&
      (request.body as { clear: string[] }).clear.length > 0;
    harness.server.refuseWhere(
      "POST /connectors/connector-1/agreements",
      clears,
      503,
      "unavailable",
    );
    await service.run();
    expect(service.deletes).toEqual(["v-a"]);
    expect(links()).toEqual([`${own} v-a`]);
    harness.server.stopRefusing();
    await service.run();
    expect(links()).toEqual([]);
    expect(service.deletes).toEqual(["v-a"]);
    expect(harness.problems()).toEqual({});
  });
});

describe("a run killed at any request", () => {
  // Every request of the run that has the purges to send, in turn.
  const requestsOf = async (prepare: () => Promise<Service>) => {
    const service = await prepare();
    const from = harness.server.requests.length;
    await service.run();
    const count = harness.server.requests.length - from;
    await harness.close();
    return count;
  };
  const cutAt = (at: number) => {
    let seen = 0;
    return (): boolean => (seen += 1) > at;
  };

  it.each([
    ["with links in Marfa", false],
    ["left by the released kit", true],
  ])(
    "deletes each purged record and no other, %s",
    { timeout: 120_000 },
    async (_, released) => {
      const prepare = async (): Promise<Service> => {
        harness = await Harness.create();
        const service = new Service("a", "b", "c", "d");
        await service.run();
        // One that nobody agreed, and one with a link that a person typed.
        harness.server.insert(
          "x",
          { title: "x", vendor_id: "v-x" },
          own,
          "test",
        );
        await service.run();
        if (released) asReleased(["c", "d"], ["x"]);
        harness.server.edit(idOf("b"), { vendor_id: "v-typed" });
        for (const name of ["a", "c", "x"]) binAndPurge(name);
        if (!released) binAndPurge("b");
        return service;
      };
      await harness.close();
      const count = await requestsOf(prepare);
      expect(count).toBeGreaterThan(10);
      const expected = released ? ["a", "c"] : ["a", "b", "c"];
      for (let at = 0; at < count; at += 1) {
        const service = await prepare();
        await service.cutOff(cutAt(at));
        await service.run();
        await service.run();
        const where = `cut at request ${String(at)}`;
        expect([...new Set(service.deletes)].sort(), where).toEqual(
          expected.map((name) => `v-${name}`),
        );
        expect(links(), where).toEqual([]);
        expect(conditions(), where).toEqual([]);
        await harness.close();
      }
      harness = await Harness.create();
    },
  );
});

it("sends no purge again that a killed run saved as sent", async () => {
  const service = new Service("a", "b");
  service.held.journaled = false;
  await service.run();
  for (const name of ["a", "b"]) binAndPurge(name);
  let isSaved = false;
  await service.cutOff(({ method, path }) => {
    if (isSaved) return true;
    isSaved =
      service.deletes.length === 1 &&
      method === "PUT" &&
      path.endsWith("/state");
    return false;
  });
  expect(service.deletes).toEqual(["v-a"]);
  await service.run();
  expect(service.deletes).toEqual(["v-a", "v-b"]);
  expect(links()).toEqual([]);
  expect(conditions()).toEqual([]);
});

describe("the bin emptied of thousands", () => {
  it(
    "sends each, asks in batches and leaves no link",
    { timeout: 120_000 },
    async () => {
      const names = Array.from({ length: 3_000 }, (_, at) => String(at));
      const service = new Service(...names);
      service.held.journaled = false;
      await service.run();
      for (const name of names) binAndPurge(name);
      harness.server.requests.length = 0;
      await service.run();
      expect(service.deletes).toHaveLength(names.length);
      expect(new Set(service.deletes).size).toBe(names.length);
      expect(links()).toEqual([]);
      expect(asked("GET", "/agreements/purged")).toHaveLength(15);
      expect(asked("POST", "/agreements")).toHaveLength(6);
      await service.run();
      expect(harness.problems()).toEqual({});
    },
  );
});

describe("a state that the released kit saved", () => {
  it("has each agreement written once more with its link, in batches, and never again", async () => {
    const names = Array.from({ length: 1_200 }, (_, at) => String(at));
    const service = new Service(...names);
    await service.run();
    await service.run();
    asReleased();
    service.held.twoWayRead = () => Promise.resolve();
    const before = structuredClone([...harness.server.agreements]);
    harness.server.requests.length = 0;
    await service.run();
    expect(asked("POST", "/agreements")).toHaveLength(3);
    for (const [id, { record, updated_at: at }] of before) {
      const now = harness.server.agreements.get(id);
      expect(now?.link).toBe(`${own} ${String(record["link"])}`);
      // The write says nothing new was agreed.
      expect(now?.record).toEqual({ ...record, savedAt: at });
    }
    harness.server.requests.length = 0;
    await service.run();
    expect(asked("POST", "/agreements")).toHaveLength(0);
    expect(
      asked("GET", "/agreements").map(({ query }) => query.get("waiting")),
    ).toEqual(["true"]);
  });

  it("goes on where a run that was killed among them stopped", async () => {
    const names = Array.from({ length: 1_200 }, (_, at) => String(at));
    const service = new Service(...names);
    await service.run();
    await service.run();
    asReleased();
    service.held.twoWayRead = () => Promise.resolve();
    let batches = 0;
    await service.cutOff(
      (request) => writesAgreements(request) && (batches += 1) > 1,
    );
    const linked = () =>
      [...harness.server.agreements.values()].filter(
        ({ link }) => link !== undefined,
      ).length;
    expect(linked()).toBe(500);
    harness.server.requests.length = 0;
    await service.run();
    expect(linked()).toBe(1_200);
    expect(asked("POST", "/agreements")).toHaveLength(2);
  });

  it.each([
    ["its own type", undefined],
    ["a mapped type", "common.probe"],
  ])(
    "vouches once for what was purged before that on %s, and not for what it never agreed",
    async (_, target) => {
      if (target !== undefined) onto(target);
      const service = new Service("a", "b", "c", "d");
      await service.run();
      harness.server.insert(
        "x",
        { title: "x", vendor_id: "v-x" },
        target ?? own,
        "test",
      );
      await service.run();
      asReleased(["a"], ["x"]);
      const typed = idOf("b");
      harness.server.edit(typed, { vendor_id: "v-typed" });
      // Of these two, the state names one, and the log vouches for the other.
      binAndPurge("a");
      binAndPurge("d");
      const unagreed = binAndPurge("x");
      harness.server.trash(typed);
      harness.server.purgeById(typed);
      await service.run();
      expect(service.deletes.sort()).toEqual(["v-a", "v-d"]);
      expect(conditions()).toEqual(
        [`purge-unvouched:${typed}`, `purge-unvouched:${unagreed}`].sort(),
      );
      expect(harness.kept()).not.toHaveProperty("earlier");
      expect(harness.kept()).not.toHaveProperty("agreedSince");
      expect(harness.kept()["linked"]).toContain(target ?? own);
    },
  );

  it("sends the purges that waited in it", async () => {
    const service = new Service("a", "b");
    await service.run();
    const id = binAndPurge("a");
    service.held.unreachable = new Set([id]);
    service.held.journaled = false;
    await service.run();
    expect(harness.kept()["purges"]).toHaveLength(1);
    const [purge] = harness.kept()["purges"] as Record<string, unknown>[];
    Reflect.deleteProperty(purge ?? {}, "held");
    harness.server.purgedLinks.clear();
    asReleased();
    service.held.unreachable = undefined;
    await service.run();
    expect(service.deletes).toEqual(["v-a"]);
  });
});

describe("an item whose agreement Marfa skips", () => {
  const former = "common.former";
  // The service made it for an item of the first type, nothing after that was
  // kept, and the kind is mapped onto another.
  const makeUnseen = async (): Promise<{ service: Service; id: string }> => {
    onto(former);
    const service = new Service("a");
    await service.run();
    const { id } = harness.server.insert(
      undefined,
      { title: "made" },
      former,
      "test",
    );
    await service.cutOff((request) => {
      const [record] = (harness.kept()["outbound"] ?? []) as {
        acknowledged: boolean;
      }[];
      return record?.acknowledged === true && writesAgreements(request);
    });
    expect([...service.records].sort()).toEqual(["a", "made"]);
    expect(harness.kept()["outbound"]).toHaveLength(1);
    onto("common.latter");
    return { service, id };
  };

  it("comes in as another item 30 days later, as its condition says", async () => {
    const { service, id } = await makeUnseen();
    const copies = (): number =>
      harness.server.rows.filter(
        (row) => row.id !== id && row.properties["vendor_id"] === "v-made",
      ).length;
    await service.run();
    expect(harness.problems()[`agreement-skipped:${id}`]).toMatch(
      /within 30 days: .* comes in as another item$/,
    );
    expect(copies()).toBe(0);
    harness.clock.advance(31 * 24 * 3_600_000);
    harness.server.advance(31 * 24 * 3_600_000);
    await service.run();
    expect(copies()).toBe(1);
    expect(harness.kept()["outbound"]).toBeUndefined();
  });

  it.each(["back onto the first type", "with a rewrite"])(
    "stops no other, is named with the way out, and is made once at the service (%s)",
    async (way) => {
      const { service, id } = await makeUnseen();
      for (let run = 0; run < 2; run += 1) {
        service.records.add(`new-${String(run)}`);
        await service.run();
        expect(harness.server.row(`new-${String(run)}`)).toBeDefined();
        const said = Object.values(harness.problems()).join("\n");
        expect(said).toContain(id);
        expect(said).toContain("marfa plugins mapping rewrite test");
      }
      if (way === "with a rewrite")
        harness.server.mapping.rewrites = [
          {
            number: 1,
            version: harness.server.mapping.version,
            kinds: ["entry"],
            requested_at: "2026-09-25T09:00:00.000Z",
          },
        ];
      else onto(former);
      for (let run = 0; run < 3; run += 1) await service.run();
      expect(
        service.held.changes.filter(({ kind }) => kind === "created"),
      ).toHaveLength(1);
      expect(harness.agreement(id)).toMatchObject({ link: "v-made" });
      expect(
        harness.server.rows.filter(
          ({ properties }) => properties["vendor_id"] === "v-made",
        ),
      ).toHaveLength(1);
      expect(harness.kept()["outbound"]).toBeUndefined();
    },
  );
});

it("a scope that writes an item purged since the log was read still moves on", async () => {
  const service = new Service("a", "b");
  const { held } = service;
  held.twoWayRead = async (context) => {
    const scope = context.forScope("all");
    await scope.upsert(own, [...service.records].map(entry));
    expect(await scope.state.checkpoint("page", held.runs)).toEqual({
      committed: true,
    });
  };
  await service.run();
  const id = idOf("a");
  harness.server.setTags(id, ["mine"]);
  harness.server.edit(id, { title: "b" });
  harness.server.edit(id, { title: "a" });
  harness.server.beforeAnswer = (request) => {
    if (!writesAgreements(request)) return;
    harness.server.beforeAnswer = undefined;
    harness.server.trash(id);
    harness.server.purgeById(id);
  };
  await service.run();
  expect(harness.kept()["state"]).toEqual({ page: 2 });
});

it("compares an item whose agreement had no room again, once it has", async () => {
  const service = new Service("a");
  service.held.twoWayRead = () => Promise.resolve();
  await service.run();
  const { id } = harness.server.insert(
    "b",
    { title: "b", vendor_id: "v-b" },
    own,
    "test",
  );
  harness.server.agreements.set(id, {
    ...structuredClone(harness.server.agreements.get(id)),
    waiting: false,
    record: {
      vendor: { title: "x", vendor_id: "x" },
      marfa: { title: "x", vendor_id: "x" },
      state: "active",
      link: "v-b",
      positions: { "test.near": { ["x".repeat(16_250)]: 1 } },
    },
    updated_at: harness.server.byId(id).updated_at,
  });
  harness.server.edit(id, { title: "Mine" });
  await service.run();
  expect(harness.problems()[`oversized:${id}`]).toContain("is sent");
  expect(service.held.changes).toEqual([]);
  expect(harness.kept()["unkept"]).toEqual([id]);
  // No frame of the log names it from here on.
  Reflect.deleteProperty(harness.agreement(id) ?? {}, "positions");
  await service.run();
  expect(service.held.changes.map(({ kind }) => kind)).toEqual(["updated"]);
  expect(harness.problems()).toEqual({});
  expect(harness.kept()).not.toHaveProperty("unkept");
});

it("tells a connector that carries nothing of no purge, and leaves no link", async () => {
  const service = new Service("a", "b");
  const connector = () => {
    const made = twoWayConnector(service.read());
    for (const key of ["onChange", "remake", "carries"])
      Reflect.deleteProperty(made, key);
    return made;
  };
  const once = () => start(connector(), harness.runtime(["--once"]));
  expect(await once()).toBe(0);
  binAndPurge("a");
  service.records.delete("a");
  expect(await once(), harness.lines.join("\n")).toBe(0);
  expect(links()).toEqual([]);
  expect(harness.problems()).toEqual({});
});
