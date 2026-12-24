import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { world, type World } from "./world.js";

let w: World;

beforeEach(async () => {
  w = await world();
});

afterEach(async () => {
  await w.close();
});

async function ok(settings?: Record<string, unknown>): Promise<void> {
  const code = await w.once(settings);
  expect(code, JSON.stringify(w.harness.lastRun())).toBe(0);
}

const rowOf = (key: string) => {
  const found = w.marfa.rows.find((one) => one.source_id === key);
  if (found === undefined) throw new Error(`no row ${key}`);
  return found;
};

describe("pacing the requests", () => {
  it("keeps to the requests a minute it is given, waiting for the budget", async () => {
    w.raindrop.bookmark("One");
    // A read of one bookmark makes seven requests.
    const running = w.begin({ raindrop_requests_per_minute: 5 });
    // The clock stands still, so the sixth request waits out the whole minute.
    await w.harness.clock.sleeping(60_001);
    expect(w.raindrop.requests).toHaveLength(5);
    await w.harness.clock.wake(60_001);
    expect(await running).toBe(0);
    expect(w.raindrop.requests).toHaveLength(7);
    expect(
      w.marfa.rows.filter((one) => one.type === "raindrop.bookmark"),
    ).toHaveLength(1);
  });

  it("pauses until x-ratelimit-reset when none of the shared budget remains", async () => {
    w.raindrop.bookmark("One");
    const reset = Math.floor(w.harness.clock.now().getTime() / 1000) + 30;
    w.raindrop.rate = { limit: 240, remaining: 0, reset };
    const running = w.begin();
    await w.harness.clock.sleeping(30_000);
    // The first answer said none was left, so nothing else was sent.
    expect(w.raindrop.requests).toHaveLength(1);
    w.raindrop.rate = undefined;
    await w.harness.clock.wake(30_000);
    expect(await running).toBe(0);
    expect(
      w.marfa.rows.filter((one) => one.type === "raindrop.bookmark"),
    ).toHaveLength(1);
  });

  it("sends nothing again after Raindrop refuses the token", async () => {
    w.raindrop.bookmark("One");
    w.raindrop.refuse(/^user$/, 401);
    expect(await w.once()).toBe(4);
    expect(w.raindrop.requests).toHaveLength(1);
  });
});

it("lets go of what Marfa refused once Raindrop no longer holds it", async () => {
  w.raindrop.bookmark("Staying");
  const bookmark = w.raindrop.bookmark("Refused");
  const collection = w.raindrop.collection("Refused");
  for (const id of [
    `bookmark:${String(bookmark._id)}`,
    `collection:${String(collection._id)}`,
  ])
    w.marfa.entryRefusals.set(id, {
      status: 400,
      code: "invalid_properties",
      message: "title is too long",
    });
  await ok();
  expect(w.marfa.connectorState?.["waitingRows"]).toHaveLength(2);
  w.raindrop.remove(bookmark._id);
  w.raindrop.removeCollection(collection._id);
  await ok();
  expect(w.marfa.connectorState).not.toHaveProperty("waitingRows");
});

describe("tags and favorite", () => {
  it("land as Marfa tags, the favorite flag as the favorite tag", async () => {
    const one = w.raindrop.bookmark("One", {
      tags: ["reading", "to-do"],
      important: true,
    });
    const two = w.raindrop.bookmark("Two", { tags: ["reading"] });
    await ok();
    const tagsOf = (id: number): string[] =>
      [...(w.marfa.tags.get(rowOf(`bookmark:${String(id)}`).id) ?? [])].sort();
    expect(tagsOf(one._id)).toEqual(["favorite", "reading", "to-do"]);
    expect(tagsOf(two._id)).toEqual(["reading"]);
    expect(rowOf(`bookmark:${String(one._id)}`).properties).not.toHaveProperty(
      "tags",
    );
  });

  it("follow an edit at Raindrop, a tag removed and the flag cleared", async () => {
    const one = w.raindrop.bookmark("One", {
      tags: ["a", "b"],
      important: true,
    });
    await ok();
    w.raindrop.edit(one._id, { tags: ["a"], important: false });
    await ok();
    expect([
      ...(w.marfa.tags.get(rowOf(`bookmark:${String(one._id)}`).id) ?? []),
    ]).toEqual(["a"]);
  });

  it("keep a tag Marfa would refuse in the original values, and say so", async () => {
    const long = "x".repeat(143);
    const one = w.raindrop.bookmark("One", { tags: ["a", long] });
    await ok();
    const row = rowOf(`bookmark:${String(one._id)}`);
    expect([...(w.marfa.tags.get(row.id) ?? [])]).toEqual(["a"]);
    expect(
      Object.keys(w.harness.problems()).some((key) =>
        key.startsWith("tags-vendor:"),
      ),
    ).toBe(true);
  });
});

describe("a large batch of archives", () => {
  it("is held until the owner confirms it, and written once confirmed", async () => {
    const kept = w.raindrop.collection("Kept");
    const gone = Array.from({ length: 30 }, (_, at) =>
      w.raindrop.collection(`Gone ${String(at)}`),
    );
    await ok();
    for (const collection of gone) w.raindrop.removeCollection(collection._id);
    await ok();
    const state = (id: number) => rowOf(`collection:${String(id)}`).state;
    expect(gone.every((one) => state(one._id) === "active")).toBe(true);
    const held = w.harness.problems()["archives-held"];
    expect(held).toBeDefined();
    const confirm = /raindrop_confirm_archives=(\S+) for one run/.exec(
      JSON.stringify(held),
    )?.[1];
    expect(confirm).toBeDefined();
    await ok({ raindrop_confirm_archives: confirm });
    expect(gone.every((one) => state(one._id) === "archived")).toBe(true);
    expect(state(kept._id)).toBe("active");
  });

  it("lets go of collections Raindrop has again in a run that reads one changed bookmark", async () => {
    const kept = w.raindrop.collection("Kept");
    const one = w.raindrop.bookmark("One");
    w.raindrop.move(one._id, kept._id);
    const gone = Array.from({ length: 30 }, (_, at) =>
      w.raindrop.collection(`Gone ${String(at)}`),
    );
    await ok();
    for (const collection of gone) w.raindrop.removeCollection(collection._id);
    await ok();
    const exit = w.begin({}, ["--every", "1h", "--look-every", "5s"]);
    await w.harness.clock.sleeping(5_000);
    expect(w.harness.kept()["gathered"]).toBeDefined();
    for (const collection of gone)
      w.raindrop.collections.set(collection._id, collection);
    w.marfa.edit(rowOf(`bookmark:${String(one._id)}`).id, { title: "Edited" });
    await w.harness.clock.wake(5_000);
    await w.harness.clock.sleeping(5_000);
    expect(w.harness.kept()["gathered"]).toBeUndefined();
    w.harness.stop();
    expect(await exit).toBe(0);
  });

  it("holds the last collection, whatever the library's size, until confirmed", async () => {
    const only = w.raindrop.collection("Only");
    await ok();
    w.raindrop.removeCollection(only._id);
    await ok();
    expect(rowOf(`collection:${String(only._id)}`).state).toBe("active");
    const confirm = /raindrop_confirm_archives=(\S+) for one run/.exec(
      JSON.stringify(w.harness.problems()["archives-held"]),
    )?.[1];
    expect(confirm).toBeDefined();
    await ok({ raindrop_confirm_archives: confirm });
    expect(rowOf(`collection:${String(only._id)}`).state).toBe("archived");
  });

  it("does not hold a few: a collection deleted is archived at once", async () => {
    const one = w.raindrop.collection("One");
    w.raindrop.collection("Two");
    await ok();
    w.raindrop.removeCollection(one._id);
    await ok();
    expect(rowOf(`collection:${String(one._id)}`).state).toBe("archived");
  });
});
