import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import { digest, intentOf } from "../src/inbound-retry.js";
import { Harness, vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

function entry(reason?: string, title = "One"): Entry {
  return {
    source_id: "a",
    properties: { title },
    ...(reason !== undefined && { readOnlyReason: reason }),
  };
}

function patches(): Record<string, unknown>[] {
  return harness.server.requests
    .filter(
      (request) =>
        request.method === "PATCH" && request.path.startsWith("/items/"),
    )
    .map((request) => request.body as Record<string, unknown>);
}

function created(): Record<string, unknown>[] {
  return harness.server
    .requestsTo("POST", "/items/bulk")
    .flatMap(
      (request) => (request.body as { items: Record<string, unknown>[] }).items,
    );
}

describe("an entry's read-only reason", () => {
  it("marks the row it creates and leaves a row without one unmarked", async () => {
    await harness.once(
      vendor([
        entry("The list is shared in Reminders."),
        { source_id: "b", properties: { title: "Two" } },
      ]),
    );
    expect(harness.server.row("a").read_only_reason).toBe(
      "The list is shared in Reminders.",
    );
    expect(harness.server.row("b").read_only_reason ?? null).toBeNull();
    expect(created()[0]?.["read_only_reason"]).toBe(
      "The list is shared in Reminders.",
    );
    expect(created()[1]).not.toHaveProperty("read_only_reason");
  });

  it("writes a change to the reason alone, and clears it once the entry gives none", async () => {
    await harness.once(vendor([entry()]));
    const version = harness.server.row("a").version;
    await harness.once(vendor([entry("Shared.")]));
    expect(harness.server.row("a").read_only_reason).toBe("Shared.");
    expect(harness.server.row("a").version).toBe(version + 1);
    await harness.once(vendor([entry()]));
    expect(harness.server.row("a").read_only_reason).toBeNull();
    expect(patches().map((body) => body["read_only_reason"])).toEqual([
      "Shared.",
      null,
    ]);
  });

  it("sends nothing for a reason the row already holds", async () => {
    await harness.once(vendor([entry("Shared.")]));
    await harness.once(vendor([entry("Shared.")]));
    expect(patches()).toEqual([]);
    await harness.once(vendor([entry("Shared.", "Renamed")]));
    expect(patches()).toHaveLength(1);
    expect(patches()[0]).not.toHaveProperty("read_only_reason");
  });

  it("leaves the mark as it stands for a reason Marfa would refuse, and says so", async () => {
    await harness.once(vendor([entry("Shared.")]));
    // Marfa trims Unicode White_Space, which holds U+0085 and not U+FEFF.
    for (const reason of ["   ", "\u0085\u3000", "x".repeat(501)]) {
      const held = vendor([entry(reason, `Title ${String(reason.length)}`)]);
      await harness.once(held);
      expect(harness.server.row("a").read_only_reason).toBe("Shared.");
      expect(harness.problems()["read-only-reason:a"]).toContain(
        "more than 500 characters",
      );
    }
    expect(harness.server.row("a").properties["title"]).toBe("Title 501");
    // The witness: 500 characters is a reason Marfa holds, as is U+FEFF.
    await harness.once(vendor([entry("y".repeat(500))]));
    expect(harness.server.row("a").read_only_reason).toBe("y".repeat(500));
    await harness.once(vendor([entry("\ufeff")]));
    expect(harness.server.row("a").read_only_reason).toBe("\ufeff");
    expect(harness.problems()).not.toHaveProperty("read-only-reason:a");
  });

  it("never marks a row of another source the kind writes", async () => {
    const theirs = harness.server.insert(
      undefined,
      { title: "Theirs", vendor_id: "v1" },
      "test.entry",
      "person",
    );
    const held = vendor([
      {
        source_id: "a:1",
        properties: { title: "One, from the vendor", vendor_id: "v1" },
        readOnlyReason: "Shared.",
      },
    ]);
    expect(await harness.twoWay(held)).toBe(0);
    const row = harness.server.byId(theirs.id);
    expect(row.properties["title"]).toBe("One, from the vendor");
    expect(row.read_only_reason ?? null).toBeNull();
    expect(patches()).toHaveLength(1);
    expect(patches()[0]).not.toHaveProperty("read_only_reason");
  });
});

describe("an entry kept for a retry", () => {
  it("keeps the reason, so a changed reason is a new attempt", () => {
    const kept = intentOf("test.entry", entry("Shared list"));

    expect(kept.entry.readOnlyReason).toBe("Shared list");
    expect(digest(kept)).not.toBe(
      digest(intentOf("test.entry", entry("View only"))),
    );
    expect(intentOf("test.entry", entry()).entry).not.toHaveProperty(
      "readOnlyReason",
    );
  });
});
