import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Harness, signed, vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

const one = { source_id: "a:1", properties: { title: "One" } };

async function until(holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error("the condition never held");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function outcomes(): (string | null)[] {
  return harness.server.deliveries.map((delivery) => delivery.outcome);
}

// Starts the connector, lets its first run finish, and leaves it looking.
async function looking(kindOn: boolean): Promise<{ exit: Promise<number> }> {
  harness.server.mapping.kinds["entry"] = { enabled: kindOn };
  const exit = harness.inbound(vendor([one]), [
    "--every",
    "1h",
    "--look-every",
    "10s",
  ]);
  await harness.clock.sleeping(10_000);
  expect(harness.server.runs).toHaveLength(1);
  return { exit };
}

// The look has answered once every delivery is marked or a run has started.
async function look(): Promise<void> {
  await harness.clock.wake(10_000);
  await until(
    () =>
      harness.server.runs.length > 1 ||
      outcomes().every((outcome) => outcome !== null),
  );
  await harness.clock.sleeping(10_000);
}

function post(body: Parameters<typeof signed>[0], token?: string): void {
  const said = signed(body, token);
  harness.server.deliver(said.body, said.headers);
}

describe("deliveries no enabled kind reads", () => {
  it("start no run and record nothing while the kind they name is off", async () => {
    const { exit } = await looking(false);
    post({ ids: ["a:1"] });
    post({ ids: ["a:2"] });
    await look();
    expect(outcomes()).toEqual(["processed", "processed"]);
    expect(harness.server.runs).toHaveLength(1);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("start no run when they name nothing to fetch, and a delivery that does starts one", async () => {
    const { exit } = await looking(true);
    post({ ids: [] });
    await look();
    expect(outcomes()).toEqual(["processed"]);
    expect(harness.server.runs).toHaveLength(1);
    post({ ids: ["a:1"] });
    await harness.clock.wake(10_000);
    await until(() => harness.server.runs.length === 2);
    expect(outcomes()).toEqual(["processed", "processed"]);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("give a mixed burst one run, which takes every delivery of it", async () => {
    const { exit } = await looking(true);
    post({ ids: [] });
    post({ ids: ["a:1"] });
    post({ ids: [] });
    await harness.clock.wake(10_000);
    await until(() => harness.server.runs.length === 2);
    expect(outcomes()).toEqual(["processed", "processed", "processed"]);
    await harness.clock.sleeping(10_000);
    expect(harness.server.runs).toHaveLength(2);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("still start a run for everything while a kind is on, and none while all are off", async () => {
    const { exit: off } = await looking(false);
    post({ everything: true });
    await look();
    expect(harness.server.runs).toHaveLength(1);
    expect(outcomes()).toEqual(["processed"]);
    harness.stop();
    expect(await off).toBe(0);
  });

  it("start a run for everything while a kind is on", async () => {
    const { exit } = await looking(true);
    post({ everything: true });
    await harness.clock.wake(10_000);
    await until(() => harness.server.runs.length === 2);
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("start a run for a hint of a type the connector does not declare, which says so", async () => {
    const { exit } = await looking(false);
    post({ ids: ["x:1"], type: "other.thing" });
    await harness.clock.wake(10_000);
    await until(() => harness.server.runs.length === 2);
    expect(harness.lastRun().summary).toContain("other.thing");
    harness.stop();
    expect(await exit).toBe(0);
  });

  it("leave a delivery that fails its signature to a run, which rejects it", async () => {
    const { exit } = await looking(false);
    post({ ids: ["a:1"] }, "not the token");
    await harness.clock.wake(10_000);
    await until(() => harness.server.runs.length === 2);
    expect(outcomes()).toEqual(["rejected"]);
    harness.stop();
    expect(await exit).toBe(0);
  });
});

describe("the condition that no endpoint is live", () => {
  it("is cleared by a run for deliveries, which prove one is", async () => {
    harness.server.endpoints = [];
    harness.server.mapping.kinds["entry"] = { enabled: true };
    const exit = harness.inbound(vendor([one]), [
      "--every",
      "1h",
      "--look-every",
      "10s",
    ]);
    await harness.clock.sleeping(10_000);
    expect(harness.lastRun().summary).toContain("no inbound endpoint is live");
    harness.server.endpoints = [{ id: "endpoint-1", retired_at: null }];
    post({ ids: ["a:1"] });
    await harness.clock.wake(10_000);
    await until(() => harness.server.runs.length === 2);
    expect(harness.lastRun().summary).not.toContain(
      "no inbound endpoint is live",
    );
    harness.stop();
    expect(await exit).toBe(0);
  });
});
