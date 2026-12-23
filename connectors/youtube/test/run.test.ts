import { afterEach, beforeEach, expect, test } from "vitest";
import { nextPacificMidnight } from "../src/quota.js";
import { account, World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(() => w.close());

const always = 1_000;

test.each([
  ["the first request", /channels\?/],
  [
    "the last page of likes",
    /playlistItems\?(?=.*playlistId=LL)(?=.*pageToken=100)/,
  ],
])(
  "a quota spent at %s writes nothing and waits for the next Pacific midnight",
  async (_, on) => {
    for (let at = 0; at < 120; at += 1) w.youtube.liked(`v${String(at)}`);
    w.youtube.arm(on, { kind: "quota" }, always);
    const retryAt = nextPacificMidnight(w.harness.clock.now().getTime());
    expect(await w.once()).toBe(1);
    expect(w.marfa.rows).toHaveLength(0);
    expect(w.harness.kept()["outboundRetryAt"]).toBe(retryAt);
    expect(Object.keys(w.problems)).toEqual(["youtube:quota"]);

    // Until then YouTube is not asked again.
    w.youtube.calls.length = 0;
    expect(await w.once()).toBe(1);
    expect(w.youtube.calls).toEqual([]);

    w.youtube.disarm();
    w.later();
    expect(await w.once()).toBe(0);
    expect(w.marfa.rows).toHaveLength(121);
    expect(w.problems).toEqual({});
  },
);

test("the next Pacific midnight follows the clocks going forward and back", () => {
  expect(nextPacificMidnight(Date.parse("2026-12-18T12:00:00Z"))).toBe(
    "2026-12-19T08:00:00.000Z",
  );
  expect(nextPacificMidnight(Date.parse("2026-07-01T12:00:00Z"))).toBe(
    "2026-07-02T07:00:00.000Z",
  );
  expect(nextPacificMidnight(Date.parse("2026-03-07T20:00:00Z"))).toBe(
    "2026-03-08T08:00:00.000Z",
  );
  expect(nextPacificMidnight(Date.parse("2026-03-08T20:00:00Z"))).toBe(
    "2026-03-09T07:00:00.000Z",
  );
  expect(nextPacificMidnight(Date.parse("2026-11-01T20:00:00Z"))).toBe(
    "2026-11-02T08:00:00.000Z",
  );
});

test.each([
  [
    "reading likes",
    /^GET \/youtube\/v3\/playlistItems\?(?=.*playlistId=LL)(?=.*pageToken=50)/,
  ],
  ["writing rows", /^POST \/items\/bulk/],
  ["writing edges", /^POST \/edges\/bulk/],
])("a run that ends while %s is made good by the next", async (_, at) => {
  w.youtube.subscribe("UCwatched");
  for (let at = 0; at < 120; at += 1)
    w.youtube.liked(`v${String(at)}`, { channel: "UCwatched" });
  w.youtube.playlist("PLmine", ["v1", "v2"]);
  expect(await w.killedWhen((call) => at.test(call))).toBe("killed");
  await w.settled();
  expect(w.marfa.rows.filter((row) => row.state === "active")).toHaveLength(
    120 + 2 + 1,
  );
  expect(w.marfa.edges).toHaveLength(120 * 2 + 2);
  expect(w.problems).toEqual({});
});

test("a failure that is not the quota fails the run and raises no condition", async () => {
  w.youtube.liked("one");
  w.youtube.arm(/channels\?/, { kind: "down" }, always);
  expect(await w.once()).toBe(1);
  expect(w.problems).toEqual({});
  expect(w.marfa.rows).toHaveLength(0);
});

test("a like that waits still lands once YouTube no longer lists it, since it asks whether the like stands", async () => {
  w.youtube.liked("one");
  w.youtube.liked("two");
  const id = `${account}:video:one`;
  w.marfa.entryRefusals.set(id, {
    status: 400,
    code: "invalid_properties",
    message: "too long",
  });
  expect(await w.once()).toBe(0);
  expect(w.marfa.connectorState?.["waitingRows"]).toHaveLength(1);
  w.youtube.window = 1;
  w.marfa.entryRefusals.clear();
  expect(await w.once()).toBe(0);
  expect(w.marfa.row(id).state).toBe("active");
});
