import { afterEach, beforeEach, expect, test } from "vitest";
import type { Request } from "../../../kit/test/scripted-server.js";
import { named, World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(() => w.close());

function writesThumbnail({ method, path, body }: Request): boolean {
  if (method !== "PATCH" || !path.startsWith("/items/")) return false;
  const properties = (body as { properties?: Record<string, unknown> })
    .properties;
  return typeof properties?.["thumbnail"] === "string";
}

test("a picture write Marfa fails stops the pass, which ends once every write under way has finished", async () => {
  const people = Array.from({ length: 8 }, (_, at) => {
    const one = w.people.add(named(`Person ${String(at)}`));
    one.photo = `https://photos.example.com/${String(at)}`;
    return one;
  });
  const gaveUp = () =>
    w.harness.lines.some((line) => line.includes("thumbnails: not made"));
  const writes: { arrived: boolean; answered: boolean }[] = [];
  w.marfa.beforeAnswer = async (request) => {
    if (!writesThumbnail(request)) return;
    const arrived = gaveUp();
    if (writes.length === 0)
      w.marfa.refuseNext(`PATCH ${request.path}`, 503, "unavailable");
    // Held so a pass that gives up at the first failure logs while this write is pending.
    else await new Promise((resolve) => setTimeout(resolve, 100));
    writes.push({ arrived, answered: gaveUp() });
  };
  await w.once();

  expect(w.harness.lastRun().error).toBeUndefined();
  expect(gaveUp()).toBe(true);
  // Four pictures at once: the one Marfa failed, and the three already made.
  expect(w.pictured).toHaveLength(4);
  expect(writes).toEqual(
    Array.from({ length: 4 }, () => ({ arrived: false, answered: false })),
  );
  expect(
    people.filter((one) => w.row(one).properties["thumbnail"] !== undefined),
  ).toHaveLength(3);
});
