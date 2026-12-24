import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectionDefinition } from "../src/define.js";
import type { Row } from "./scripted-server.js";
import { Harness, linkedType, vendor, type Vendor } from "./harness.js";
import { uuidV7 } from "../src/values.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

const one = { source_id: "a:1", properties: { title: "One", vendor_id: "v1" } };

// A row made by the vendor, then edited by a person in a way the vendor will
// not take.
async function edited(
  options: Partial<Vendor> = {},
): Promise<{ held: Vendor; row: Row }> {
  const held = vendor([one]);
  Object.assign(held, options);
  await harness.twoWay(held);
  const row = harness.server.row("a:1");
  harness.server.edit(row.id, { title: "One, edited", note: "A note" });
  held.declined = new Set([row.id]);
  held.changes.length = 0;
  return { held, row };
}

function copies(): Row[] {
  return harness.server.rows.filter((row) =>
    (harness.server.tags.get(row.id) ?? []).includes("conflicted-copy"),
  );
}

function standing(): Row[] {
  return copies().filter((row) => row.state === "active");
}

function copyRequests(): number {
  return harness.server
    .requestsTo("POST", "/items")
    .filter((request) => request.body !== undefined).length;
}

function created(held: Vendor): string[] {
  return held.changes
    .filter((change) => change.kind === "created")
    .map((change) => change.item.id);
}

function agreementRoute(): string {
  const write = harness.server.requests.find(
    (request) =>
      request.path.endsWith("/agreements") && request.method !== "GET",
  );
  if (write === undefined) throw new Error("no agreement was written");
  return `${write.method} ${write.path}`;
}

// Stops a run at the first agreement write that names a copy Marfa made.
function loseTheCopysHold(): void {
  harness.server.refuseWhere(
    agreementRoute(),
    (request) =>
      ((request.body as { set?: { item_id: string }[] }).set ?? []).some(
        (entry) => harness.server.copiesAsked.has(entry.item_id),
      ),
    503,
    "unavailable",
  );
}

function copyConditions(): [string, string][] {
  return Object.entries(harness.problems()).filter(([key]) =>
    key.startsWith("conflicted-copy:"),
  );
}

describe("a declined edit kept as a conflicted copy", () => {
  it("keeps the person's version as a copy, then puts the vendor's value back", async () => {
    const { held, row } = await edited({ keepCopy: true });
    const before = harness.server.requests.length;

    expect(await harness.twoWay(held)).toBe(0);

    const kept = copies();
    expect(kept).toHaveLength(1);
    const [copy] = kept;
    if (copy === undefined) throw new Error("no copy was kept");
    expect(copy.properties["title"]).toBe("One, edited");
    expect(copy.properties["note"]).toBe("A note");
    expect(copy.source).toBe(row.source);
    expect(copy.source_id).toBeUndefined();
    expect(harness.server.linkOf(copy)).toBeUndefined();
    expect(harness.server.copiesAsked.get(copy.id)).toBe(row.id);
    expect(harness.server.edges).toContainEqual(
      expect.objectContaining({
        from_id: copy.id,
        to_id: row.id,
        edge_type: "derived-from",
      }),
    );
    expect(harness.server.byId(row.id).properties["title"]).toBe("One");
    expect(harness.server.byId(row.id).properties["note"]).toBeUndefined();
    expect(harness.lastRun().summary).toContain(
      `${row.id} is not the vendor's to take; what the person changed is kept in Marfa as the conflicted copy ${copy.id}; title, note were put back`,
    );

    // The copy is made before the value goes back.
    const writes = harness.server.requests
      .slice(before)
      .filter((request) =>
        ["POST /items", `PATCH /items/${row.id}`].includes(
          `${request.method} ${request.path}`,
        ),
      )
      .map((request) => `${request.method} ${request.path}`);
    expect(writes).toEqual(["POST /items", `PATCH /items/${row.id}`]);

    // Nothing reaches the vendor for the copy, and the agreement drops its id.
    expect(created(held)).toEqual([]);
    expect(harness.agreement(row.id)?.["copying"]).toBeUndefined();
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(created(held)).toEqual([]);
    expect(copies()).toHaveLength(1);
    expect(copyRequests()).toBe(1);
    expect(copyConditions().map(([key]) => key)).toEqual([
      `conflicted-copy:${copy.id}`,
    ]);
  });

  it("keeps a copy under an id of the kind Marfa asks a client to choose", () => {
    expect(uuidV7(Date.UTC(2026, 11, 11))).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("saves the copy's id before asking for it, so a run lost before the request loses nothing", async () => {
    const { held, row } = await edited({ keepCopy: true });
    harness.server.refuseNext("POST /items", 503, "unavailable");

    expect(await harness.twoWay(held)).not.toBe(0);

    // The edit stands, no copy was made, and the id is kept to ask again with.
    expect(copies()).toEqual([]);
    expect(harness.server.byId(row.id).properties["title"]).toBe("One, edited");
    const saved = harness.agreement(row.id)?.["copying"] as {
      id: string;
    };
    expect(saved.id).toMatch(/^[0-9a-f-]{36}$/);

    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(copies().map((copy) => copy.id)).toEqual([saved.id]);
    expect(harness.server.byId(row.id).properties["title"]).toBe("One");
    expect(harness.agreement(row.id)?.["copying"]).toBeUndefined();
  });

  it("makes no second copy where the run was lost after the copy and before the value went back", async () => {
    const { held, row } = await edited({ keepCopy: true });
    harness.server.refuseNext(`PATCH /items/${row.id}`, 503, "unavailable");

    expect(await harness.twoWay(held)).not.toBe(0);

    // The copy stands and the person's edit is still on the row.
    const [copy] = copies();
    expect(copy?.properties["title"]).toBe("One, edited");
    expect(harness.server.byId(row.id).properties["title"]).toBe("One, edited");

    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(copies().map((one) => one.id)).toEqual([copy?.id]);
    expect(copyRequests()).toBe(2);
    expect(harness.server.byId(row.id).properties["title"]).toBe("One");
    expect(harness.server.byId(row.id).properties["note"]).toBeUndefined();
    expect(created(held)).toEqual([]);
  });

  it("asks for a new copy where the person binned the one kept before the value went back", async () => {
    const { held, row } = await edited({ keepCopy: true });
    harness.server.refuseNext(`PATCH /items/${row.id}`, 503, "unavailable");
    expect(await harness.twoWay(held)).not.toBe(0);
    const [first] = copies();
    if (first === undefined) throw new Error("no copy was kept");
    harness.server.trash(first.id);

    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);

    const kept = standing();
    expect(kept).toHaveLength(1);
    const [second] = kept;
    expect(second?.id).not.toBe(first.id);
    expect(second?.properties["title"]).toBe("One, edited");
    expect(second?.properties["note"]).toBe("A note");
    expect(harness.server.byId(row.id).properties["title"]).toBe("One");
    expect(harness.lastRun().summary).toContain(
      `kept in Marfa as the conflicted copy ${second?.id ?? ""}`,
    );
    expect(harness.agreement(row.id)?.["copying"]).toBeUndefined();
  });

  it("makes no second copy where the vendor changed another field before the value went back", async () => {
    const { held, row } = await edited({ keepCopy: true });
    harness.server.refuseNext(`PATCH /items/${row.id}`, 503, "unavailable");
    expect(await harness.twoWay(held)).not.toBe(0);
    expect(copies()).toHaveLength(1);

    held.entries = [
      {
        ...one,
        properties: { ...one.properties, link: "https://vendor.example/1" },
      },
    ];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);

    expect(copies()).toHaveLength(1);
    const after = harness.server.byId(row.id).properties;
    expect(after["link"]).toBe("https://vendor.example/1");
    expect(after["title"]).toBe("One");
    expect(after["note"]).toBeUndefined();
  });

  it("forgets the copy it was keeping once the person's edit no longer waits", async () => {
    const { held, row } = await edited({ keepCopy: true });
    harness.server.refuseNext(`PATCH /items/${row.id}`, 503, "unavailable");
    expect(await harness.twoWay(held)).not.toBe(0);
    expect(harness.agreement(row.id)?.["copying"]).toBeDefined();

    const properties = { ...harness.server.byId(row.id).properties };
    properties["title"] = "One";
    Reflect.deleteProperty(properties, "note");
    harness.server.byId(row.id).properties = properties;
    harness.server.edit(row.id, {});
    // The vendor sends nothing, so only the log's read of the row settles it.
    held.entries = [];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes).toEqual([]);
    expect(harness.agreement(row.id)?.["copying"]).toBeUndefined();
  });

  it("keeps a second copy only for an edit that differs from the first", async () => {
    const { held, row } = await edited({ keepCopy: true });
    harness.server.refuseNext(`PATCH /items/${row.id}`, 503, "unavailable");
    expect(await harness.twoWay(held)).not.toBe(0);
    expect(copies()).toHaveLength(1);

    // The person edits again before the run that puts the value back.
    harness.server.edit(row.id, { note: "A later note" });
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(copies().map((copy) => copy.properties["note"])).toEqual([
      "A note",
      "A later note",
    ]);
    expect(harness.server.byId(row.id).properties["title"]).toBe("One");
  });

  it("puts nothing back where Marfa refuses the copy, and does not ask the vendor again until the row changes", async () => {
    const { held, row } = await edited({ keepCopy: true });
    harness.server.refuseNext("POST /items", 403, "type_not_permitted");

    expect(await harness.twoWay(held)).toBe(0);

    expect(copies()).toEqual([]);
    expect(harness.server.byId(row.id).properties["title"]).toBe("One, edited");
    const said = harness.problems()[`change-refused:${row.id}`];
    expect(said).toContain("could not be kept as a conflicted copy");
    expect(said).toContain("nothing was put back");

    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(copyRequests()).toBe(1);
  });

  it("keeps no copy where the decline does not ask for one", async () => {
    const { held, row } = await edited();

    expect(await harness.twoWay(held)).toBe(0);

    expect(copies()).toEqual([]);
    expect(copyRequests()).toBe(0);
    expect(harness.server.byId(row.id).properties["title"]).toBe("One");
    expect(harness.agreement(row.id)?.["copying"]).toBeUndefined();
    expect(harness.lastRun().summary).toContain(
      `${row.id} is not the vendor's to take; title, note were put back`,
    );
    expect(harness.lastRun().summary).not.toContain("conflicted copy");
  });

  it("keeps no copy of a create, which has nothing to put back", async () => {
    const held = vendor([]);
    await harness.twoWay(held);
    const row = harness.server.insert("mine", { title: "Mine" }, "test.entry");
    held.declined = new Set([row.id]);
    held.keepCopy = true;

    expect(await harness.twoWay(held)).toBe(0);

    expect(copies()).toEqual([]);
    expect(copyRequests()).toBe(0);
    expect(harness.server.byId(row.id).properties["title"]).toBe("Mine");
  });
  it("puts back nothing of a declined create the person edited after making it", async () => {
    const held = vendor([]);
    await harness.twoWay(held);
    const row = harness.server.insert("mine", { title: "Mine" }, "test.entry");
    harness.server.edit(row.id, { note: "Added later" });
    held.declined = new Set([row.id]);

    expect(await harness.twoWay(held)).toBe(0);

    expect(harness.server.byId(row.id).properties["note"]).toBe("Added later");
    expect(harness.server.byId(row.id).properties["title"]).toBe("Mine");
    expect(harness.problems()[`declined:${row.id}`]).toBe(
      `${row.id} is not the vendor's to take`,
    );
  });

  it("does not ask the vendor again about a declined create until the row changes", async () => {
    const held = vendor([]);
    await harness.twoWay(held);
    const row = harness.server.insert("mine", { title: "Mine" }, "test.entry");
    held.declined = new Set([row.id]);
    expect(await harness.twoWay(held)).toBe(0);
    expect(created(held)).toEqual([row.id]);

    // An edit after the decline is asked about once, the create's fields
    // with it, and the vendor declines it again.
    harness.server.edit(row.id, { note: "Later" });
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    const [create] = held.changes;
    expect(create?.kind).toBe("created");
    expect(create?.changed).toEqual(new Set(["title", "note"]));
    expect(harness.problems()[`declined:${row.id}`]).toBe(
      `${row.id} is not the vendor's to take`,
    );

    for (let run = 0; run < 2; run += 1) {
      held.changes.length = 0;
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      expect(harness.problems()[`declined:${row.id}`]).toBe(
        `${row.id} is not the vendor's to take`,
      );
    }
    expect(harness.server.byId(row.id).properties["note"]).toBe("Later");

    // The next edit is asked about again.
    harness.server.edit(row.id, { note: "Later still" });
    expect(await harness.twoWay(held)).toBe(0);
    expect(created(held)).toEqual([row.id]);
  });

  it("keeps the condition of a declined create with no field values standing each run", async () => {
    const held = vendor([]);
    held.kindType = {
      ...linkedType,
      fields: { ...linkedType.fields, title: { type: "string" } },
    };
    await harness.twoWay(held);
    const row = harness.server.insert("mine", {}, "test.entry");
    held.declined = new Set([row.id]);

    expect(await harness.twoWay(held)).toBe(0);
    expect(created(held)).toEqual([row.id]);
    expect(held.changes[0]?.changed).toEqual(new Set());

    for (let run = 0; run < 3; run += 1) {
      held.changes.length = 0;
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      expect(harness.problems()[`declined:${row.id}`]).toBe(
        `${row.id} is not the vendor's to take`,
      );
    }

    // Once the row changes it is asked about again.
    harness.server.edit(row.id, { note: "Later" });
    expect(await harness.twoWay(held)).toBe(0);
    expect(created(held)).toEqual([row.id]);
  });

  it("gives a copy kept of a connected row the original's connections, and carries none of them", async () => {
    harness.server.grants = {
      type_permissions: { "test.entry": "write" },
      edge_permissions: { "test.blocks": "write" },
    };
    const blocks: ConnectionDefinition = {
      id: "test.blocks",
      cardinality: "many-to-many",
      from_type_constraints: ["test.entry"],
      to_type_constraints: ["test.entry"],
    };
    const two = {
      source_id: "a:2",
      properties: { title: "Two", vendor_id: "v2" },
    };
    const held = vendor([
      {
        ...one,
        connections: { "test.blocks": [{ type: "test.entry", id: "v2" }] },
      },
      two,
    ]);
    held.connections = [blocks];
    held.keepCopy = true;
    held.conflictedCopy = { create: false };
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    const target = harness.server.row("a:2");
    harness.server.edit(row.id, { title: "One, edited" });
    held.declined = new Set([row.id]);
    held.changes.length = 0;

    expect(await harness.twoWay(held)).toBe(0);
    const [copy] = copies();
    if (copy === undefined) throw new Error("no copy was kept");
    expect(harness.server.targetsOf(copy.id, "test.blocks")).toEqual([
      target.id,
    ]);
    expect(harness.server.targetsOf(row.id, "test.blocks")).toEqual([
      target.id,
    ]);

    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes.map((change) => change.item.id)).not.toContain(copy.id);
    expect(harness.server.targetsOf(copy.id, "test.blocks")).toEqual([
      target.id,
    ]);
  });
});

describe("a kind that never creates a conflicted copy at the vendor", () => {
  const never = {
    create: false,
    condition: (copy: { id: string }) =>
      `${copy.id} holds an edit the vendor could not take, so it stays in Marfa`,
  };

  it("keeps a copy of its own out of onChange and the vendor, says its own words, and ignores the tag being removed", async () => {
    const { held, row } = await edited({
      keepCopy: true,
      conflictedCopy: never,
    });
    expect(await harness.twoWay(held)).toBe(0);
    const [copy] = copies();
    expect(copy).toBeDefined();
    const id = copy?.id ?? "";

    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(copyConditions()).toEqual([
      [
        `conflicted-copy:${id}`,
        `${id} holds an edit the vendor could not take, so it stays in Marfa`,
      ],
    ]);
    expect(harness.agreement(id)?.["copy"]).toBe(true);

    // Removing the tag is no way to have it created.
    harness.server.tags.set(id, []);
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    expect(created(held)).toEqual([]);
    expect(held.changes.map((change) => change.item.id)).not.toContain(id);
    expect(copyConditions().map(([key]) => key)).toEqual([
      `conflicted-copy:${id}`,
    ]);
    expect(harness.server.byId(row.id).properties["title"]).toBe("One");
  });

  it("never creates a copy of its own whose tag was removed before a run met it", async () => {
    const { held, row } = await edited({
      keepCopy: true,
      conflictedCopy: never,
    });
    expect(await harness.twoWay(held)).toBe(0);
    const [copy] = copies();
    if (copy === undefined) throw new Error("no copy was kept");
    expect(harness.agreement(copy.id)?.["copy"]).toBe(true);

    harness.server.tags.set(copy.id, []);
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);

    expect(created(held)).toEqual([]);
    expect(held.changes.map((change) => change.item.id)).not.toContain(copy.id);
    expect(copyConditions().map(([key]) => key)).toEqual([
      `conflicted-copy:${copy.id}`,
    ]);
    expect(harness.server.byId(row.id).properties["title"]).toBe("One");
  });

  it("never creates a copy of its own where the run was lost before its hold was saved", async () => {
    const { held, row } = await edited({
      keepCopy: true,
      conflictedCopy: never,
    });
    loseTheCopysHold();
    expect(await harness.twoWay(held)).not.toBe(0);
    harness.server.stopRefusing();
    const [copy] = copies();
    if (copy === undefined) throw new Error("no copy was kept");
    expect(harness.agreement(copy.id)).toBeUndefined();

    harness.server.tags.set(copy.id, []);
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);

    expect(created(held)).toEqual([]);
    expect(harness.agreement(copy.id)?.["copy"]).toBe(true);
    expect(harness.server.byId(copy.id).state).toBe("active");
    expect(copyConditions().map(([key]) => key)).toEqual([
      `conflicted-copy:${copy.id}`,
    ]);
    expect(harness.server.byId(row.id).properties["title"]).toBe("One");
  });

  it("never creates a copy of its own where the run was lost before its hold and the vendor then took the edit", async () => {
    const { held, row } = await edited({
      keepCopy: true,
      conflictedCopy: never,
    });
    loseTheCopysHold();
    expect(await harness.twoWay(held)).not.toBe(0);
    harness.server.stopRefusing();
    const [copy] = copies();
    if (copy === undefined) throw new Error("no copy was kept");

    harness.server.tags.set(copy.id, []);
    held.declined = new Set();
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes.map((change) => [change.kind, change.item.id])).toEqual(
      [["updated", row.id]],
    );
    expect(harness.agreement(copy.id)?.["copy"]).toBe(true);
  });

  it("never creates a copy of its own where the person reverted the original and removed the tag before the run that held it", async () => {
    const { held, row } = await edited({
      keepCopy: true,
      conflictedCopy: never,
    });
    loseTheCopysHold();
    expect(await harness.twoWay(held)).not.toBe(0);
    harness.server.stopRefusing();
    const [copy] = copies();
    if (copy === undefined) throw new Error("no copy was kept");
    expect(harness.agreement(copy.id)).toBeUndefined();
    expect(harness.agreement(row.id)?.["copying"]).toBeDefined();

    const properties = { ...harness.server.byId(row.id).properties };
    properties["title"] = "One";
    Reflect.deleteProperty(properties, "note");
    harness.server.byId(row.id).properties = properties;
    harness.server.edit(row.id, {});
    harness.server.tags.set(copy.id, []);
    held.entries = [];
    held.declined = new Set();
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);

    expect(created(held)).toEqual([]);
    expect(held.changes.map((change) => change.item.id)).not.toContain(copy.id);
    expect(harness.agreement(copy.id)?.["copy"]).toBe(true);
    expect(harness.agreement(row.id)?.["copying"]).toBeUndefined();
  });

  it("still holds a copy it has met once it is binned and restored without its tag", async () => {
    const held = vendor([one]);
    held.conflictedCopy = never;
    await harness.twoWay(held);
    const copy = harness.server.conflictedCopy(harness.server.row("a:1").id, {
      note: "Theirs",
    });
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.agreement(copy.id)?.["copy"]).toBe(true);

    harness.server.tags.set(copy.id, []);
    harness.server.trash(copy.id);
    expect(await harness.twoWay(held)).toBe(0);
    expect(copyConditions()).toEqual([]);

    harness.server.restore(copy.id);
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);

    expect(created(held)).toEqual([]);
    expect(copyConditions().map(([key]) => key)).toEqual([
      `conflicted-copy:${copy.id}`,
    ]);
  });

  it("holds a copy Marfa wrote itself, and clears its condition once it is in the bin", async () => {
    const held = vendor([one]);
    held.conflictedCopy = never;
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    const copy = harness.server.conflictedCopy(row.id, { note: "Theirs" });

    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(copyConditions()[0]?.[1]).toBe(
      `${copy.id} holds an edit the vendor could not take, so it stays in Marfa`,
    );

    harness.server.tags.set(copy.id, []);
    expect(await harness.twoWay(held)).toBe(0);
    expect(created(held)).toEqual([]);

    harness.server.trash(copy.id);
    expect(await harness.twoWay(held)).toBe(0);
    expect(created(held)).toEqual([]);
    expect(copyConditions()).toEqual([]);
  });

  it("words the standing condition without the tag as a way out", async () => {
    const held = vendor([one]);
    held.conflictedCopy = { create: false };
    await harness.twoWay(held);
    const copy = harness.server.conflictedCopy(harness.server.row("a:1").id, {
      note: "Theirs",
    });

    expect(await harness.twoWay(held)).toBe(0);
    const text = copyConditions()[0]?.[1] ?? "";
    expect(text).toContain(`${copy.id} is tagged conflicted-copy`);
    expect(text).not.toContain("remove the tag");

    harness.server.tags.set(copy.id, []);
    expect(await harness.twoWay(held)).toBe(0);
    expect(copyConditions()).toEqual([
      [
        `conflicted-copy:${copy.id}`,
        `${copy.id} was kept as a conflicted copy, so it is not created at the vendor: keep what you want from it in the original and put it in the bin`,
      ],
    ]);
  });

  it("gives a kind that only words the condition the way out it has today", async () => {
    const held = vendor([one]);
    held.conflictedCopy = { condition: (copy) => `see ${copy.id}` };
    await harness.twoWay(held);
    const copy = harness.server.conflictedCopy(harness.server.row("a:1").id, {
      note: "Theirs",
    });

    expect(await harness.twoWay(held)).toBe(0);
    expect(copyConditions()[0]?.[1]).toBe(`see ${copy.id}`);
    harness.server.tags.set(copy.id, []);
    expect(await harness.twoWay(held)).toBe(0);
    expect(created(held)).toEqual([copy.id]);
  });
});
