import { describe, expect, it } from "vitest";
import { OwnerLinks } from "../src/owner-links.js";
import { stateBytes, type Kept } from "../src/store.js";

const stateCap = 512 * 1024;

function reloaded(links: OwnerLinks, rest: number): OwnerLinks {
  return new OwnerLinks(links.kept(rest).ownerLinks);
}

describe("the links of the owner's items", () => {
  it("keep a link seen again as the newest, so the oldest unseen one is given up first", () => {
    const links = new OwnerLinks(undefined);
    links.add("a.task", "1");
    links.add("a.task", "2");
    links.add("a.task", "1");
    // The rest leaves 28 bytes: `,"ownerLinks":""` and one link of 8 bytes
    // in 12 characters of base64.
    const rest = stateCap - 28;
    const kept = reloaded(links, rest);
    expect(kept.has("a.task", "1")).toBe(true);
    expect(kept.has("a.task", "2")).toBe(false);
    expect(links.kept(rest).givenUp).toBe(1);
    // The witness: room for 16 bytes, 24 characters, keeps both.
    expect(links.kept(rest - 12).givenUp).toBe(0);
  });

  it("are kept across every type in what the rest of the state leaves, newest first, and counted where they are given up", () => {
    const links = new OwnerLinks(undefined);
    const types = ["a.task", "b.task", "c.task"];
    const count = 60_000;
    for (let at = 0; at < count; at += 1)
      links.add(types[at % 3] ?? "", String(at));
    const rest: Kept = {
      state: { cursor: "x".repeat(200_000) },
      conditions: {},
    };
    const { ownerLinks, givenUp } = links.kept(stateBytes(rest));
    const whole = stateBytes({ ...rest, ...(ownerLinks && { ownerLinks }) });
    expect(whole).toBeLessThanOrEqual(stateCap);
    expect(whole).toBeGreaterThan(stateCap - 12);
    expect(givenUp).toBeGreaterThan(0);
    const kept = new OwnerLinks(ownerLinks);
    expect(kept.has("c.task", String(count - 1))).toBe(true);
    expect(kept.has("a.task", "0")).toBe(false);
    const held = Array.from({ length: count }, (_, at) =>
      kept.has(types[at % 3] ?? "", String(at)),
    ).filter(Boolean).length;
    expect(held + givenUp).toBe(count);

    // The witness: a few links beside the same state are all kept.
    const few = new OwnerLinks(undefined);
    for (const type of types) few.add(type, "1");
    expect(few.kept(stateBytes(rest)).givenUp).toBe(0);
  });

  it("keep none and give up every one where the rest of the state leaves no room", () => {
    const links = new OwnerLinks(undefined);
    links.add("a.task", "1");
    expect(links.kept(stateCap)).toEqual({ givenUp: 1 });
  });
});
