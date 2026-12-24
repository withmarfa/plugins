import { afterEach, beforeEach, expect, it } from "vitest";
import {
  defineConnector,
  type Inbound,
  type RunContext,
} from "../src/define.js";
import { verifyHmac } from "../src/verify.js";
import { start } from "./installed.js";
import { Harness, signed, testSettings, testType } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const confirm = "test_confirm_archives";
const settings = [
  ...testSettings,
  { name: confirm, label: "Confirm archives", kind: "text" },
] as const;
type Context = RunContext<typeof settings>;

const names = (from: number, to: number): string[] =>
  Array.from({ length: to - from }, (_, at) => `e${String(from + at)}`);
const entry = (name: string, title = name) => ({
  source_id: name,
  properties: { title, vendor_id: name },
});

const inbound: Inbound<typeof settings> = {
  verify: (delivery, env) =>
    verifyHmac({
      secret: env.test_token,
      body: delivery.body,
      signature: delivery.header("x-signature"),
    }),
  hints: (delivery) =>
    (
      JSON.parse(new TextDecoder().decode(delivery.body)) as { ids: string[] }
    ).ids.map((id) => ({ type: testType.id, id })),
};

function fixture(read: (context: Context) => Promise<void>) {
  let runs = 0;
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings,
    types: [
      {
        type: testType,
        fields: ["title", "vendor_id"],
        holdArchives: true,
      },
    ],
    inbound,
    async run(context) {
      runs += 1;
      await read(context);
    },
  });
  return {
    runs: () => runs,
    start: (argv: readonly string[], values: Record<string, unknown> = {}) =>
      start(connector, harness.runtime(argv, values)),
  };
}

const state = (name: string) => harness.server.row(name).state;
const active = (list: readonly string[]) =>
  list.filter((name) => state(name) === "active").length;

async function until(holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error("the condition never held");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

it("keeps a refused change with its row while the archive of it is held", async () => {
  let read = async (context: Context): Promise<void> => {
    await context.upsert(
      testType.id,
      names(0, 40).map((name) => entry(name)),
    );
  };
  const f = fixture((context) => read(context));
  expect(await f.start(["--once"]), harness.lines.join("\n")).toBe(0);
  // e0's update is refused, so it waits.
  harness.server.refuseNext(
    `PATCH /items/${harness.server.row("e0").id}`,
    400,
    "invalid_properties",
  );
  read = async (context) => {
    const scope = context.forScope("A");
    await scope.upsert(testType.id, [entry("e0", "Changed")]);
    await scope.state.checkpoint("page", 1);
  };
  expect(await f.start(["--once"])).toBe(0);
  expect(harness.kept()["waitingRows"]).toHaveLength(1);
  // The vendor reports 21 of the 40 gone, e0 among them.
  read = async (context) => {
    const scope = context.forScope("A");
    await scope.archive(testType.id, names(0, 21));
    await scope.state.checkpoint("page", 2);
  };
  expect(await f.start(["--once"]), harness.lines.join("\n")).toBe(0);
  expect(active(names(0, 40))).toBe(40);
  const held = harness.problems()["archives-held"];
  expect(held).toContain("21 of the 40 active Entry rows");
  expect(harness.kept()["waitingRows"]).toHaveLength(1);
  read = () => Promise.resolve();
  expect(await f.start(["--once"])).toBe(0);
  expect(active(names(0, 21))).toBe(21);
  expect(harness.kept()["waitingRows"]).toHaveLength(1);
  const value = /test_confirm_archives=(\S+) for one run/.exec(held ?? "")?.[1];
  expect(await f.start(["--once"], { [confirm]: value })).toBe(0);
  expect(active(names(0, 21))).toBe(0);
  expect(active(names(21, 40))).toBe(19);
  expect(harness.kept()["waitingRows"]).toBeUndefined();
  expect(harness.problems()["archives-held"]).toBeUndefined();
});

it("gathers in a run for deliveries only the archives of rows they named", async () => {
  let gone: string[] = [];
  const f = fixture(async (context) => {
    if (context.hints === undefined) {
      await context.upsert(testType.id, [entry("named"), entry("other")]);
      return;
    }
    // A run for a delivery naming `named` reports `other` gone.
    await context.archive(testType.id, gone);
  });
  const exit = f.start(["--every", "15m"]);
  await harness.clock.sleeping(10_000);
  expect(f.runs()).toBe(1);
  gone = ["other"];
  const said = signed({ ids: ["named"] });
  harness.server.deliver(said.body, said.headers);
  await harness.clock.wake(10_000);
  await until(() => f.runs() === 2);
  await harness.clock.sleeping(10_000);
  harness.stop();
  expect(await exit).toBe(0);
  expect(state("other")).toBe("active");
  expect(harness.problems()["unhinted:other"]).toBeDefined();
  // The next scheduled run reports nothing gone.
  gone = [];
  expect(await f.start(["--once"]), harness.lines.join("\n")).toBe(0);
  expect(f.runs()).toBe(3);
  expect(state("other")).toBe("active");
});

it("keeps a held batch and its value over a run that an edit starts, and archives it on the next scheduled run", async () => {
  // The vendor reports each deletion once.
  let gone: string[] = [];
  const f = fixture(async (context) => {
    if (context.hints !== undefined) return;
    if (f.runs() === 1)
      await context.upsert(
        testType.id,
        names(0, 40).map((name) => entry(name)),
      );
    await context.archive(testType.id, gone);
    gone = [];
  });
  expect(await f.start(["--once"])).toBe(0);
  gone = names(0, 30);
  expect(await f.start(["--once"])).toBe(0);
  const held = harness.problems()["archives-held"];
  const value = /test_confirm_archives=(\S+) for one run/.exec(held ?? "")?.[1];
  const exit = f.start(["--every", "15m"]);
  await harness.clock.sleeping(10_000);
  harness.server.settings = { ...harness.server.settings, [confirm]: value };
  harness.server.edit(harness.server.row("e35").id, { title: "Edited" });
  await harness.clock.wake(10_000);
  await until(() => f.runs() === 4);
  await harness.clock.sleeping(10_000);
  expect(active(names(0, 40))).toBe(40);
  expect(harness.problems()["archives-held"]).toBe(held);
  expect(harness.problems()["unhinted:e0"]).toBeUndefined();
  expect(harness.kept()["confirmed"]).toBeUndefined();
  harness.clock.advance(15 * 60_000);
  await harness.clock.wake(10_000);
  await until(() => f.runs() === 5);
  await harness.clock.sleeping(10_000);
  harness.stop();
  expect(await exit).toBe(0);
  expect(active(names(0, 30))).toBe(0);
  expect(active(names(30, 40))).toBe(10);
  expect(harness.kept()["confirmed"]).toEqual({ archives: value });
});
