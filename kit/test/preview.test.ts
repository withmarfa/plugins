import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import { exitCode } from "../src/exit.js";
import { Harness, secretToken, vendor, type Vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.installType({
    id: "common.ticket",
    label: "Ticket",
    fields: { title: { type: "string" }, note: { type: "string" } },
    display_hints: { title_field: "title" },
  });
  harness.server.mapping.version = 1;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: "common.ticket",
    tier: "feed",
  };
});
afterEach(async () => {
  await harness.close();
});

const target = "common.ticket";
const one: Entry = {
  source_id: "a:1",
  properties: { title: "One", note: "first" },
};

let sequence = 0;
function ask(
  fields: {
    kind?: string;
    item_id?: string | null;
    mapping?: Record<string, unknown> | null;
  } = {},
) {
  sequence += 1;
  const preview = {
    id: `preview-${String(sequence)}`,
    kind: fields.kind ?? "entry",
    item_id: fields.item_id ?? null,
    mapping: fields.mapping ?? null,
    status: "pending" as const,
    result: null,
    error: null,
  };
  harness.server.previews.push(preview);
  return preview;
}

async function until(holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error("the condition never held");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function answered(id: string) {
  const held = harness.server.previews.find((one) => one.id === id);
  if (held === undefined) throw new Error(`no preview ${id}`);
  return held;
}

function itemWrites(): string[] {
  return harness.server.requests
    .filter(
      (request) =>
        request.method !== "GET" &&
        !request.path.startsWith("/plugins/") &&
        !request.path.startsWith("/connectors/") &&
        request.path !== "/connectors" &&
        request.path !== "/types/normalize" &&
        request.path !== "/items/lookup",
    )
    .map((request) => `${request.method} ${request.path}`);
}

// The first read brings the entries and later reads bring none, so only a read
// for a preview can show them.
function onceOnly(entries: Entry[]): Vendor {
  const held = vendor();
  let reads = 0;
  held.read = async (context) => {
    reads += 1;
    if (reads === 1) await context.upsert("test.entry", entries);
  };
  return held;
}

describe("a mapping preview", () => {
  it("of a named item answers what the mapping would write, the row's own fields", async () => {
    expect(await harness.once(vendor([one]))).toBe(exitCode.stopped);
    const row = harness.server.row("a:1");
    expect(row.type).toBe(target);

    const preview = ask({ item_id: row.id });
    expect(await harness.once(vendor())).toBe(exitCode.stopped);
    const held = answered(preview.id);
    expect(held.status).toBe("ready");
    expect(held.result).toEqual({
      type: target,
      properties: row.properties,
      title: "One",
      source_item: row.id,
    });
  });

  it("of a recent entry from the vendor answers what an upsert of it would write, and writes nothing", async () => {
    expect(await harness.once(vendor([one]))).toBe(exitCode.stopped);
    const written = harness.server.row("a:1").properties;
    const writes = itemWrites();

    const preview = ask();
    expect(await harness.once(onceOnly([one]))).toBe(exitCode.stopped);
    expect(answered(preview.id).result).toEqual({
      type: target,
      properties: written,
      title: "One",
      source_item: null,
    });
    // The read for the preview was the connector's only one that brought the
    // entry, and it left no row and no request beyond the first run's.
    expect(harness.server.rows).toHaveLength(1);
    expect(itemWrites()).toEqual(writes);
  });

  it("with a draft mapping renders by it and never saves it", async () => {
    const mapping = {
      target_type: target,
      fields: {
        title: { template: "Ticket: {{ title }}" },
        note: { from: "note" },
      },
    };
    const before = structuredClone(harness.server.mapping);
    const preview = ask({ mapping });
    expect(await harness.once(vendor([one]))).toBe(exitCode.stopped);
    expect(answered(preview.id).result).toMatchObject({
      type: target,
      properties: { title: "Ticket: One", note: "first" },
    });
    expect(harness.server.mapping).toEqual(before);
    expect(
      harness.server.requests.filter(
        (request) =>
          request.method === "PUT" && request.path.endsWith("/mapping"),
      ),
    ).toEqual([]);
    // The run itself still wrote by the mapping in force.
    expect(harness.server.row("a:1").properties).not.toHaveProperty(
      "title",
      "Ticket: One",
    );
  });

  it("with a draft that takes part of an empty field answers what a run writes by it", async () => {
    const mapping = {
      enabled: true,
      target_type: target,
      tier: "feed",
      fields: {
        title: { from: "title" },
        note: { template: "{{ note[:2] }}!" },
      },
    } as const;
    const bare: Entry = { source_id: "a:2", properties: { title: "Two" } };
    const preview = ask({ mapping });
    expect(await harness.once(vendor([bare]))).toBe(exitCode.stopped);
    harness.server.mapping.kinds["entry"] = { ...mapping };
    harness.server.mapping.version = 2;
    expect(await harness.once(vendor([bare]))).toBe(exitCode.stopped);
    expect(answered(preview.id).result).toMatchObject({
      properties: { note: "!" },
    });
    expect(harness.server.row("a:2").properties).toMatchObject({ note: "!" });
  });

  it("with a draft renders though the key does not write the kind's own type, unless the draft lands there", async () => {
    const mapping = {
      enabled: true,
      target_type: target,
      tier: "feed",
    } as const;
    harness.server.mapping.kinds = { entry: { ...mapping } };
    harness.server.deleteType("test.entry");
    const elsewhere = ask({ mapping });
    const own = ask({ mapping: { ...mapping, target_type: "test.entry" } });
    expect(await harness.once(vendor([one]))).toBe(exitCode.stopped);
    expect(answered(elsewhere.id).result).toMatchObject({
      type: target,
      title: "One",
    });
    expect(answered(own.id).error).toBe(
      "the connector's key does not write the type test.entry",
    );
  });

  it("with a draft applies it to the stored item read back through the mapping in force", async () => {
    expect(await harness.once(vendor([one]))).toBe(exitCode.stopped);
    const row = harness.server.row("a:1");
    const preview = ask({
      item_id: row.id,
      mapping: {
        target_type: target,
        fields: {
          title: { template: "{{ title }}!" },
          note: { from: "title" },
        },
      },
    });
    expect(await harness.once(vendor())).toBe(exitCode.stopped);
    expect(answered(preview.id).result).toMatchObject({
      properties: { title: "One!", note: "One" },
      source_item: row.id,
    });
  });

  it("that fails answers an error and the others are still answered", async () => {
    const unknown = ask({ kind: "nothing" });
    const broken = ask({
      mapping: {
        target_type: target,
        fields: { title: { template: "{{ nothing_here }}" } },
      },
    });
    const gone = ask({ item_id: "no-such-item" });
    const fine = ask();
    expect(await harness.once(vendor([one]))).toBe(exitCode.stopped);
    expect(answered(unknown.id).error).toContain("no kind nothing");
    expect(answered(broken.id).error).toContain("title");
    expect(answered(gone.id).error).toContain("gone");
    expect(answered(fine.id).status).toBe("ready");
    expect(harness.lastRun().outcome).toBe("succeeded");
  });

  it("answers an error naming a target type Marfa does not hold", async () => {
    const preview = ask({ mapping: { target_type: "common.missing" } });
    expect(await harness.once(vendor([one]))).toBe(exitCode.stopped);
    expect(answered(preview.id).error).toContain("common.missing");
  });

  it("answers an error for an item that is not the connector's", async () => {
    expect(await harness.once(vendor([one]))).toBe(exitCode.stopped);
    const row = harness.server.row("a:1");
    const held = harness.server.rows.find((one) => one.id === row.id);
    if (held === undefined) throw new Error("the row is gone");
    held.source = "other";
    // Marfa answers another source's item on the target only as the owner's.
    harness.server.mapping.kinds["entry"] = {
      ...harness.server.mapping.kinds["entry"],
      owner_items: true,
    };
    const preview = ask({ item_id: row.id });
    expect(await harness.once(vendor())).toBe(exitCode.stopped);
    expect(answered(preview.id).error).toContain("not one this connector");
  });

  it("answers an error when the vendor is down, with no secret in it, and the run still reports", async () => {
    const held = vendor();
    held.fail = new Error(`the vendor refused ${secretToken}`);
    const preview = ask();
    expect(await harness.once(held)).toBe(exitCode.failed);
    const error = answered(preview.id).error ?? "";
    expect(error).toContain("vendor");
    expect(error).not.toContain(secretToken);
    expect(harness.lastRun().outcome).toBe("failed");
  });

  it("answers an error, never a cut item, for a result over 65,536 bytes", async () => {
    const preview = ask();
    const large: Entry = {
      source_id: "a:big",
      properties: { title: "Big", note: "x".repeat(70_000) },
    };
    expect(await harness.once(onceOnly([large]))).toBe(exitCode.stopped);
    const held = answered(preview.id);
    expect(held.status).toBe("failed");
    expect(held.error).toContain("65536");
    expect((held.error ?? "").length).toBeLessThanOrEqual(500);
  });

  it("is left alone while the connector is paused", async () => {
    harness.server.control.paused = true;
    const preview = ask();
    expect(await harness.once(vendor([one]))).toBe(exitCode.stopped);
    expect(answered(preview.id).status).toBe("pending");
    expect(harness.server.previewAnswers).toEqual([]);

    harness.server.control.paused = false;
    expect(await harness.once(vendor([one]))).toBe(exitCode.stopped);
    expect(answered(preview.id).status).toBe("ready");
  });

  it("asked while the connector waits between runs is answered on its next look, with no run and no write", async () => {
    const held = vendor([
      { ...one, properties: { ...one.properties, vendor_id: "v1" } },
    ]);
    const exit = harness.twoWayRunning(held, [
      "--every",
      "1h",
      "--look-every",
      "10s",
    ]);
    await harness.clock.sleeping(10_000);
    const row = harness.server.row("a:1");
    const runs = harness.server.runs.length;
    const writes = itemWrites();
    const preview = ask({ item_id: row.id });
    await harness.clock.wake(10_000);
    await until(() => answered(preview.id).status !== "pending");
    expect(answered(preview.id).status).toBe("ready");
    await harness.clock.sleeping(10_000);
    expect(harness.server.runs.length).toBe(runs);
    expect(itemWrites()).toEqual(writes);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("reads the vendor once for every preview that names no item", async () => {
    let reads = 0;
    const held = vendor();
    held.read = async (context) => {
      reads += 1;
      await context.upsert("test.entry", [one]);
    };
    const previews = [ask(), ask(), ask()];
    expect(await harness.once(held)).toBe(exitCode.stopped);
    for (const preview of previews)
      expect(answered(preview.id).status).toBe("ready");
    // Once for the three previews, and once for the run.
    expect(reads).toBe(2);
  });
});

describe("a mapping preview of a kind that carries tags", () => {
  it("of a recent entry shows only the tags Marfa would take", async () => {
    const many = Array.from({ length: 103 }, (_, at) => `t${String(at)}`);
    const tagged: Entry = {
      ...one,
      tags: [...many, "favorite"],
      favorite: true,
    };
    const held = onceOnly([tagged]);
    held.tagKind = { tags: true, favorite: true };
    const preview = ask();
    expect(await harness.once(held)).toBe(exitCode.stopped);
    const result = answered(preview.id).result as { tags?: string[] } | null;
    expect(result?.tags).toEqual(many.slice(0, 100));
  });

  it("of a named item shows the tags it holds", async () => {
    const held = vendor([{ ...one, tags: ["a"], favorite: false }]);
    held.tagKind = { tags: true, favorite: true };
    expect(await harness.once(held)).toBe(exitCode.stopped);
    const row = harness.server.row("a:1");
    harness.server.setTags(row.id, ["a", "mine", "favorite"]);

    const preview = ask({ item_id: row.id });
    expect(await harness.once(held)).toBe(exitCode.stopped);
    const result = answered(preview.id).result as { tags?: string[] } | null;
    expect(result?.tags).toEqual(["a", "mine", "favorite"]);
  });
});
