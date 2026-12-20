import { thumbnailKey } from "@withmarfa/connector/thumbnails";
import { describe, expect, it } from "vitest";
import { makeThumbnails, type Covers } from "../src/thumbnails.js";

const uri = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64")}`;

const ids = ["101", "102", "103", "104"];

// Every cover is held until all are made, so their writes start in the same turn.
function together(): { make: Covers["make"]; order: string[] } {
  const order: string[] = [];
  const held: (() => void)[] = [];
  const make: Covers["make"] = async (address) => {
    await new Promise<void>((resolve) => {
      held.push(() => {
        order.push(address);
        resolve();
      });
      if (held.length === ids.length) for (const go of held) go();
    });
    return {
      ok: true,
      changed: true as const,
      key: thumbnailKey(address),
      url: address,
      uri,
      mime_type: "image/jpeg",
      byte_length: 4,
      width: 4,
      height: 3,
    };
  };
  return { make, order };
}

function coversOf(make: Covers["make"]): Covers {
  return {
    make,
    signal: new AbortController().signal,
    now: () => new Date("2026-12-01T00:00:00Z"),
    refusals: {},
    cursor: undefined,
    waiting: new Map(
      ids.map((id) => [id, { address: `https://h${id}.example/cover.png` }]),
    ),
  };
}

// Refuses a write that starts while another is in flight, as the kit's scope does.
function serialWrites(fails: ReadonlySet<string> = new Set()) {
  const written: string[] = [];
  let busy = false;
  const write = async (id: string, _uri: string, address: string) => {
    if (busy) throw new Error("scope operations must be awaited serially");
    busy = true;
    try {
      // Held across a timer, so a write started meanwhile finds this one in flight.
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (fails.has(id)) throw new Error(`refused ${id}`);
      written.push(address);
    } finally {
      busy = false;
    }
  };
  return { write, written };
}

describe("the writes of the cover pass", () => {
  it("are made one at a time, in the order the covers finish, when they finish together", async () => {
    const { make, order } = together();
    const { write, written } = serialWrites();
    const done = await makeThumbnails(coversOf(make), write);
    expect(order).toHaveLength(ids.length);
    expect(written).toEqual(order);
    expect(done).toEqual({ made: ids.length, left: 0, unwritten: 0 });
  });

  it("go on past a write that fails, and count it", async () => {
    const { make, order } = together();
    const { write, written } = serialWrites(new Set(["102"]));
    const done = await makeThumbnails(coversOf(make), write);
    expect(written).toEqual(
      order.filter((address) => !address.includes("h102.")),
    );
    expect(done).toMatchObject({
      made: ids.length - 1,
      left: 0,
      unwritten: 1,
      error: "refused 102",
    });
  });
});
