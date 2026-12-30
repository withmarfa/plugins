import { describe, expect, it } from "vitest";
import { agreedLink, type Agreement } from "../src/agreement.js";
import type { Marfa } from "../src/marfa.js";
import { fits, Store, withRefusal } from "../src/store.js";

describe("the store", () => {
  it("keeps an oversized agreement pending, says so and writes the rest", async () => {
    const written: { set: { item_id: string }[]; clear: string[] }[] = [];
    const marfa = {
      writeAgreements: (
        _id: string,
        _process: string,
        set: { item_id: string }[],
        clear: string[],
      ) => {
        written.push({ set, clear });
        return Promise.resolve({
          written: set.length,
          cleared: 0,
          skipped: [],
        });
      },
    } as unknown as Marfa;
    const store = new Store(marfa, "connector-1", "process-1");
    const small: Agreement = { vendor: {}, marfa: {}, state: "active" };
    const large: Agreement = {
      ...small,
      connections: {
        "test.blocks": Array.from(
          { length: 600 },
          (_, n) => `0190a000-0000-7000-8000-${String(n).padStart(12, "0")}`,
        ),
      },
    };
    store.set("small", small);
    store.set("large", large);
    expect(await store.flush()).toEqual(new Set(["large"]));
    expect(written.map(({ set }) => set.map((one) => one.item_id))).toEqual([
      ["small"],
    ]);
    expect(store.get("large")).toEqual(large);
    expect([...store.oversized.keys()]).toEqual(["large"]);
  });
});

it.each<[string, Partial<Agreement>]>([
  ["what the vendor moved", { moved: { note: "2" } }],
  ["the marks of what waits", { edited: { note: "2" } }],
  ["a conflict yet to be said", { unsaid: { kept: ["note"] } }],
  [
    "the tries of a create",
    {
      begun: [
        { from: "2026-09-28T10:00:00.000Z", to: "2026-09-28T10:00:30.000Z" },
      ],
    },
  ],
  ["what the kind carried at a trash", { trashFields: ["note"] }],
])("leaves out %s where the agreement has no room for it", async (_, extra) => {
  const bare: Agreement = {
    vendor: { note: "1" },
    marfa: { note: "0" },
    state: "trashed",
    link: agreedLink(""),
    waiting: { note: "2026-09-28T10:05:00.000Z" },
  };
  const sent: Agreement[] = [];
  const store = new Store(
    {
      writeAgreements: (
        _id: string,
        _process: string,
        set: { record: Agreement }[],
      ) => {
        sent.push(...set.map(({ record }) => record));
        return Promise.resolve({
          written: set.length,
          cleared: 0,
          skipped: [],
        });
      },
    } as unknown as Marfa,
    "connector",
    "process",
  );
  const room = 16 * 1024 - Buffer.byteLength(JSON.stringify(bare));
  const full = { ...bare, link: agreedLink("x".repeat(room - 10)) };
  store.set("roomy", { ...bare, ...extra });
  store.set("full", { ...full, ...extra });
  await store.flush();
  expect(sent).toEqual([{ ...bare, ...extra }, full]);
});

it("gives up the values read back before the vendor's, where the agreement has no room for both", () => {
  const store = new Store({} as unknown as Marfa, "connector", "process");
  const theirs = { note: "x".repeat(9_000) };
  store.set("full", {
    vendor: {},
    marfa: {},
    state: "active",
    theirs,
    beside: { file_url: "y".repeat(8_000) },
  });
  expect(store.get("full")).toEqual({
    vendor: {},
    marfa: {},
    state: "active",
    theirs,
  });
});

describe("a refusal kept with a row", () => {
  const sized = (bytes: number): Agreement => {
    const bare: Agreement = { vendor: {}, marfa: {}, state: "active" };
    const pad = bytes - Buffer.byteLength(JSON.stringify(bare)) - 20;
    return { ...bare, link: agreedLink("x".repeat(pad)) };
  };
  const size = (agreement: Agreement | undefined): number =>
    Buffer.byteLength(JSON.stringify(agreement));

  it("keeps its reason, cut to 200 bytes, where it fits", () => {
    const kept = withRefusal(sized(1000), "mark", "é".repeat(400));
    expect(kept?.refused?.change).toBe("mark");
    expect(Buffer.byteLength(kept?.refused?.reason ?? "")).toBe(200);
  });

  it("drops the reason first, then answers nothing where not even the mark fits", () => {
    const near = sized(16 * 1024 - 60);
    const bare = withRefusal(near, "mark", "r".repeat(150));
    expect(bare?.refused).toEqual({ change: "mark" });
    expect(size(bare)).toBeLessThanOrEqual(16 * 1024);
    expect(withRefusal(sized(16 * 1024 - 10), "mark", "why")).toBeUndefined();
  });

  it("keeps its reason and what the vendor moved, and gives up the values read back for them", () => {
    const store = new Store({} as unknown as Marfa, "connector", "process");
    const kept = {
      ...sized(9 * 1024),
      vendor: { note: "b" },
      moved: { note: "a" },
    };
    const marked = withRefusal(
      { ...kept, beside: { file_url: "y".repeat(8_000) } },
      "mark",
      "r".repeat(150),
    );
    store.set("full", marked ?? kept);
    expect(store.get("full")).toEqual({
      ...kept,
      refused: { change: "mark", reason: "r".repeat(150) },
    });
  });

  it.each(["moved", "edited"])(
    "takes the room of %s before it is given up",
    (key) => {
      const full = {
        ...sized(16 * 1024 - 60),
        [key]: { note: "0".repeat(32) },
      };
      expect(withRefusal(full, "mark", "why")).toEqual({
        ...sized(16 * 1024 - 60),
        refused: { change: "mark" },
      });
    },
  );
});

describe("agreement acknowledgments", () => {
  const agreement: Agreement = { vendor: {}, marfa: {}, state: "active" };
  function fixture(results: unknown[]) {
    const calls: { set: { item_id: string }[]; clear: string[] }[] = [];
    const store = new Store(
      {
        writeAgreements: (
          _id: string,
          _process: string,
          set: { item_id: string }[],
          clear: string[],
        ) => {
          calls.push({ set, clear });
          const result = results.shift();
          return result instanceof Error
            ? Promise.reject(result)
            : Promise.resolve(result);
        },
      } as unknown as Marfa,
      "connector",
      "process",
    );
    return { store, calls };
  }
  it("acknowledges a readable idempotent clear with no agreement", async () => {
    const { store, calls } = fixture([{ written: 0, cleared: 0, skipped: [] }]);
    store.clear("absent");
    await store.flush();
    await store.flush();
    expect(calls).toHaveLength(1);
  });
  it("answers and forgets the one skipped, and keeps the rest", async () => {
    const { store, calls } = fixture([
      { written: 1, cleared: 0, skipped: ["skip"] },
      { written: 1, cleared: 0, skipped: [] },
    ]);
    store.set("ok", agreement);
    store.set("skip", agreement);
    store.clear("absent");
    expect(await store.flush()).toEqual(new Set(["skip"]));
    expect([...store.skipped]).toEqual(["skip"]);
    expect(store.get("skip")).toBeUndefined();
    expect(store.get("ok")).toBeDefined();
    await store.flush();
    expect(calls).toHaveLength(1);
  });
  it("gives up what marks an unsent edit where there is no room for it", () => {
    const { store } = fixture([]);
    const full = { ...agreement, theirs: { note: "x".repeat(16_000) } };
    const unsent = { note: { mark: "y".repeat(9_000) } };
    store.set("one", { ...full, unsent });
    expect(store.get("one")).toEqual(full);
  });
  it("has room for all else without the tries of a create, which go first", () => {
    const at = "2026-09-28T10:00:00.000Z";
    const full = { ...agreement, link: agreedLink("x".repeat(16_250)) };
    expect(fits(full)).toBe(true);
    expect(fits({ ...full, begun: [{ from: at, to: at }] })).toBe(true);
    expect(fits({ ...full, theirs: { note: "x".repeat(80) } })).toBe(false);
  });
  it("gives up what was sent, and nothing a trash kept, where there is no room for both", () => {
    const { store } = fixture([]);
    const trashed: Agreement = {
      ...agreement,
      state: "trashed",
      beforeTrash: "x".repeat(8_000),
    };
    const targets = { added: ["y".repeat(9_000)], removed: [] };
    for (const sent of [
      { sent: { note: ["y".repeat(9_000)] } },
      { edges: { sent: { "test.blocks": targets } } },
    ]) {
      expect(fits({ ...trashed, ...sent })).toBe(true);
      store.set("one", { ...trashed, ...sent });
      expect(store.get("one")).toEqual(trashed);
    }
  });
  it("keeps the others where one is too large or its row is gone, and answers which it did not", async () => {
    const { store, calls } = fixture([
      { written: 1, cleared: 0, skipped: ["gone"] },
    ]);
    store.set("ok", agreement);
    store.set("gone", agreement);
    const large = { ...agreement, link: agreedLink("x".repeat(17_000)) };
    store.set("large", large);
    const unkept = await store.keep(["ok", "gone", "large"], () => undefined);
    expect([...unkept].sort()).toEqual(["gone", "large"]);
    expect(calls).toHaveLength(1);
    expect(store.get("gone")).toBeUndefined();
    expect(store.get("large")).toEqual(large);
  });
  it.each([
    undefined,
    {},
    { written: 1, cleared: 0, skipped: ["outside"] },
    { written: 1, cleared: 0, skipped: ["one", "one"] },
    { written: 1, cleared: 0, skipped: ["one"] },
    { written: 1, cleared: 1, skipped: [] },
    { written: 1, cleared: -1, skipped: [] },
    { written: 1.5, cleared: 0, skipped: [] },
  ])("retains pending intent after a malformed response %j", async (result) => {
    const { store, calls } = fixture([
      result,
      { written: 1, cleared: 0, skipped: [] },
    ]);
    store.set("one", agreement);
    await expect(store.flush()).rejects.toThrow(
      "invalid agreement acknowledgment",
    );
    await store.flush();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.set.map((x) => x.item_id)).toEqual(["one"]);
  });
  it("retains only the unacknowledged batch after a later batch fails", async () => {
    const { store, calls } = fixture([
      { written: 500, cleared: 0, skipped: [] },
      new Error("cut"),
      { written: 1, cleared: 0, skipped: [] },
    ]);
    for (let i = 0; i < 501; i++) store.set(String(i), agreement);
    await expect(store.flush()).rejects.toThrow("cut");
    await store.flush();
    expect(calls.map((x) => x.set.length)).toEqual([500, 1, 1]);
  });
  it("does not acknowledge a replacement made while the request was pending", async () => {
    let answer!: (result: unknown) => void;
    let calls = 0;
    const store = new Store(
      {
        writeAgreements: () => {
          calls++;
          return calls === 1
            ? new Promise((resolve) => {
                answer = resolve;
              })
            : Promise.resolve({ written: 1, cleared: 0, skipped: [] });
        },
      } as unknown as Marfa,
      "connector",
      "process",
    );
    store.set("one", agreement);
    const flushing = store.flush();
    store.set("one", { ...agreement, vendor: { title: "replacement" } });
    answer({ written: 1, cleared: 0, skipped: [] });
    await flushing;
    await store.flush();
    expect(calls).toBe(2);
  });
});

it("accepts exactly 16 KiB, retaining one byte over without a clear", async () => {
  const agreement: Agreement = {
    vendor: {},
    marfa: {},
    state: "active",
    link: agreedLink(""),
  };
  const padding = 16 * 1024 - Buffer.byteLength(JSON.stringify(agreement));
  const calls: string[][] = [];
  const store = new Store(
    {
      writeAgreements: (
        _id: string,
        _process: string,
        set: { item_id: string }[],
      ) => {
        calls.push(set.map((entry) => entry.item_id));
        return Promise.resolve({
          written: set.length,
          cleared: 0,
          skipped: [],
        });
      },
    } as unknown as Marfa,
    "connector",
    "process",
  );
  store.set("boundary", {
    ...agreement,
    link: agreedLink("x".repeat(padding)),
  });
  await store.flush();
  store.set("over", {
    ...agreement,
    link: agreedLink("x".repeat(padding + 1)),
  });
  expect(await store.flush()).toEqual(new Set(["over"]));
  expect(calls).toEqual([["boundary"]]);
});
