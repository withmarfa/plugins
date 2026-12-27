import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { portVariable } from "@withmarfa/apple-bridge/port";
import {
  BridgeRelay,
  stubKey,
} from "../../../scripts/proof/apple-bridge-stub.js";
import { connectorWith } from "../src/definition.js";
import {
  folderType,
  recordingType,
  rowOf,
  world,
  type World,
} from "./world.js";

let w: World;

beforeEach(async () => {
  w = await world();
});

afterEach(async () => {
  await w.close();
});

const recordingRow = (id: string) => rowOf(w, `recording:${id}`);
const folderRow = (id: string) => rowOf(w, `folder:${id}`);

async function ok(settings?: Record<string, unknown>): Promise<void> {
  const code = await w.once(settings);
  expect(
    code,
    `${JSON.stringify(w.harness.lastRun())}\n${w.harness.lines.join("\n")}`,
  ).toBe(0);
}

const problems = (): Record<string, string> => w.harness.problems();

const targets = (from: string): string[] =>
  w.marfa.edges
    .filter((one) => one.from_id === from && one.edge_type === "in-collection")
    .map((one) => one.to_id);

const copies = () =>
  w.marfa.rows.filter((one) =>
    (w.marfa.tags.get(one.id) ?? []).includes("conflicted-copy"),
  );

describe("the first run", () => {
  it("reads every folder and recording, with their fields, dates and folder edge", async () => {
    const legacy = w.bridge.folder("Legacy");
    w.bridge.folder("Empty");
    const talk = w.bridge.recording(legacy, "Team talk", {
      state: "present",
      transcript: "Hello there.",
      locale: "en-GB",
      duration: 1467.2,
    });
    const loose = w.bridge.recording(null, "", { state: "none" });
    await ok();

    expect(folderRow(legacy.id).type).toBe(folderType);
    expect(folderRow(legacy.id).properties).toMatchObject({
      folder_id: legacy.id,
      title: "Legacy",
    });
    expect(w.marfa.rows.filter((one) => one.type === folderType)).toHaveLength(
      2,
    );

    const row = recordingRow(talk.id);
    expect(row.type).toBe(recordingType);
    expect(row.properties).toMatchObject({
      recording_id: talk.id,
      title: "Team talk",
      body: "Hello there.",
      recorded_at: talk.recorded,
      duration_seconds: 1467.2,
      folder_id: legacy.id,
      folder: "Legacy",
      transcript_state: "present",
      transcript_language: "en-GB",
    });
    expect(row.occurred_at).toBe(talk.recorded);
    expect(targets(row.id)).toEqual([folderRow(legacy.id).id]);

    const bare = recordingRow(loose.id);
    expect(bare.properties["title"]).toBe("Untitled recording");
    expect(bare.properties["folder_id"]).toBeUndefined();
    expect(targets(bare.id)).toEqual([]);
    expect(problems()).toEqual({});

    await ok();
    expect(recordingRow(talk.id).id).toBe(row.id);
  });

  it("reads a library of several pages, and reads again when a snapshot expires", async () => {
    const folder = w.bridge.folder("Many");
    const all = Array.from({ length: 7 }, (_, at) =>
      w.bridge.recording(folder, `Recording ${String(at)}`, {
        state: "present",
        transcript: `Words ${String(at)}`,
      }),
    );
    w.bridge.pageSize = 3;
    w.bridge.expireNextPage = true;
    await ok();
    expect(w.bridge.libraryReads).toBe(2);
    for (const [at, one] of all.entries())
      expect(recordingRow(one.id).properties["body"]).toBe(
        `Words ${String(at)}`,
      );
  });
});

describe("a recording's transcript", () => {
  it("is the body when present, and nothing when it is empty or the audio holds none", async () => {
    const said = w.bridge.recording(null, "Said", {
      state: "present",
      transcript: "Some words",
    });
    const silent = w.bridge.recording(null, "Silent", {
      state: "present",
      transcript: "",
    });
    const none = w.bridge.recording(null, "None", { state: "none" });
    await ok();
    expect(recordingRow(said.id).properties["body"]).toBe("Some words");
    expect(recordingRow(silent.id).properties["body"]).toBeUndefined();
    expect(recordingRow(silent.id).properties["transcript_state"]).toBe(
      "present",
    );
    expect(recordingRow(none.id).properties["body"]).toBeUndefined();
    expect(recordingRow(none.id).properties["transcript_state"]).toBe("none");
  });

  it("is written once Voice Memos makes it, after the recording came in without one", async () => {
    const one = w.bridge.recording(null, "Later", { state: "unknown" });
    await ok();
    expect(recordingRow(one.id).properties["body"]).toBeUndefined();
    expect(recordingRow(one.id).properties["transcript_state"]).toBe("unknown");

    w.bridge.edit(one.id, {
      state: "present",
      transcript: "Now it is here.",
      locale: "en-US",
      changed: "2026-12-06T10:00:00.000Z",
    });
    await ok();
    expect(recordingRow(one.id).properties).toMatchObject({
      body: "Now it is here.",
      transcript_state: "present",
      transcript_language: "en-US",
    });
  });

  it.each(["unknown", "unreadable"] as const)(
    "keeps the body Marfa holds when the state turns %s, and never blanks it",
    async (state) => {
      const one = w.bridge.recording(null, "Kept", {
        state: "present",
        transcript: "Held words",
        locale: "en-GB",
      });
      await ok();
      w.bridge.edit(one.id, { state });
      await ok();
      expect(recordingRow(one.id).properties).toMatchObject({
        body: "Held words",
        transcript_state: state,
      });
      expect(recordingRow(one.id).properties["transcript_language"]).toBe(
        undefined,
      );
      await ok();
      expect(recordingRow(one.id).properties["body"]).toBe("Held words");
      expect(problems()["transcript-unreadable"] !== undefined).toBe(
        state === "unreadable",
      );
    },
  );

  it.each(["unknown", "unreadable"] as const)(
    "keeps a templated body when the state turns %s, and takes the rest of the recording",
    async (state) => {
      w.marfa.mapping.version = 1;
      w.marfa.mapping.kinds["recording"] = {
        enabled: true,
        target_type: "core.note",
        tier: "feed",
        fields: {
          title: { from: "title" },
          body: { template: "{{ body }} (voice)" },
        },
      };
      w.marfa.saveMapping();
      const note = () => {
        const row = w.marfa.rows.find((one) => one.type === "core.note");
        if (row === undefined) throw new Error("no note");
        return row;
      };
      const talk = w.bridge.recording(null, "Talk", {
        state: "present",
        transcript: "Hello there.",
      });
      await ok();
      w.bridge.edit(talk.id, { state, transcript: "", title: "Talk, again" });
      await ok();
      await ok();
      expect(note().properties).toMatchObject({
        title: "Talk, again",
        body: "Hello there. (voice)",
      });

      w.bridge.edit(talk.id, { state: "present", transcript: "Hello again." });
      await ok();
      expect(note().properties["body"]).toBe("Hello again. (voice)");

      w.bridge.edit(talk.id, { state: "none", transcript: "" });
      await ok();
      expect(note().properties["body"]).toBe(" (voice)");
    },
  );

  it("writes a new recording's templated body with no text, and the text once it can be read", async () => {
    w.marfa.mapping.version = 1;
    w.marfa.mapping.kinds["recording"] = {
      enabled: true,
      target_type: "core.note",
      tier: "feed",
      fields: {
        title: { from: "title" },
        body: { template: "{{ body }} (voice)" },
      },
    };
    w.marfa.saveMapping();
    const talk = w.bridge.recording(null, "Talk", { state: "unknown" });
    await ok();
    const note = () => w.marfa.rows.find((one) => one.type === "core.note");
    expect(note()?.properties["body"]).toBe(" (voice)");

    w.bridge.edit(talk.id, { state: "present", transcript: "Hello there." });
    await ok();
    expect(note()?.properties["body"]).toBe("Hello there. (voice)");
    expect(problems()).toEqual({});
  });

  it("leaves a binned recording binned when its transcript can't be read", async () => {
    const one = w.bridge.recording(null, "Binned", {
      state: "present",
      transcript: "Words",
    });
    await ok();
    const row = recordingRow(one.id);
    w.marfa.trash(row.id);
    w.bridge.edit(one.id, { state: "unknown" });
    await ok();
    expect(recordingRow(one.id).state).toBe("trashed");
  });

  it("is cleared when the audio then holds none", async () => {
    const one = w.bridge.recording(null, "Cleared", {
      state: "present",
      transcript: "Words",
    });
    await ok();
    w.bridge.edit(one.id, { state: "none" });
    await ok();
    expect(recordingRow(one.id).properties["body"]).toBeUndefined();
  });

  it("keeps the body of an archived recording that returns without its transcript", async () => {
    const one = w.bridge.recording(null, "Away", {
      state: "present",
      transcript: "Held words",
    });
    w.bridge.recording(null, "Other");
    await ok();
    w.bridge.trash(one.id);
    await ok();
    expect(recordingRow(one.id).state).toBe("archived");
    w.bridge.recover(one.id);
    w.bridge.edit(one.id, { state: "unknown" });
    await ok();
    expect(recordingRow(one.id)).toMatchObject({
      state: "active",
      properties: { body: "Held words", transcript_state: "unknown" },
    });
  });
});

describe("a change in Voice Memos", () => {
  it("moves a recording to another folder, and renames it and the folder", async () => {
    const first = w.bridge.folder("First");
    const second = w.bridge.folder("Second");
    const one = w.bridge.recording(first, "Old title");
    await ok();
    const row = recordingRow(one.id);
    expect(targets(row.id)).toEqual([folderRow(first.id).id]);

    w.bridge.edit(one.id, { title: "New title", folder: second.id });
    await ok();
    expect(recordingRow(one.id).id).toBe(row.id);
    expect(recordingRow(one.id).properties).toMatchObject({
      title: "New title",
      folder_id: second.id,
      folder: "Second",
    });
    expect(targets(row.id)).toEqual([folderRow(second.id).id]);

    const renamed = w.bridge.folders.get(second.id);
    if (renamed !== undefined) renamed.name = "Renamed";
    w.bridge.edit(one.id, {});
    await ok();
    expect(folderRow(second.id).properties["title"]).toBe("Renamed");
    expect(recordingRow(one.id).properties["folder"]).toBe("Renamed");
  });

  it("is told by the revision, which holds still between runs", async () => {
    const one = w.bridge.recording(null, "Plan");
    const built = connectorWith(w.memory)();
    const ask = (): Promise<boolean> | undefined =>
      built.changed?.({
        env: {
          apple_bridge_key: stubKey,
          apple_voice_memos_confirm_archives: undefined,
        },
        accessToken: () => Promise.reject(new Error("no sign-in")),
        signal: new AbortController().signal,
        log: { info: () => undefined, warn: () => undefined },
      });
    expect(await ask()).toBe(true);
    await ok();
    expect(await ask()).toBe(false);
    w.bridge.edit(one.id, { state: "present", transcript: "Said" });
    expect(await ask()).toBe(true);
    await ok();
    expect(await ask()).toBe(false);
  });
});

describe("a recording or folder that leaves the library", () => {
  it("is archived in Recently Deleted, and comes back restored", async () => {
    const folder = w.bridge.folder("Home");
    const one = w.bridge.recording(folder, "Gone", {
      state: "present",
      transcript: "Words",
    });
    w.bridge.recording(folder, "Stays");
    await ok();
    const id = recordingRow(one.id).id;

    w.bridge.trash(one.id);
    await ok();
    expect(recordingRow(one.id)).toMatchObject({ id, state: "archived" });

    w.bridge.recover(one.id);
    await ok();
    expect(recordingRow(one.id)).toMatchObject({ id, state: "active" });
    expect(recordingRow(one.id).properties["body"]).toBe("Words");
    expect(problems()).toEqual({});
  });

  it("archives a folder that is gone, and brings it back when it returns", async () => {
    const keep = w.bridge.folder("Keep");
    const drop = w.bridge.folder("Drop");
    w.bridge.recording(keep, "One");
    await ok();
    w.bridge.folders.delete(drop.id);
    await ok();
    expect(folderRow(drop.id).state).toBe("archived");
    expect(folderRow(keep.id).state).toBe("active");
    w.bridge.folders.set(drop.id, drop);
    await ok();
    expect(folderRow(drop.id).state).toBe("active");
  });

  it("changes nothing when the bridge cannot read Voice Memos, and archives once it can", async () => {
    const one = w.bridge.recording(null, "Safe");
    w.bridge.recording(null, "Other");
    await ok();
    w.bridge.trash(one.id);
    w.bridge.unavailable = "full_disk_access";
    expect(await w.once()).not.toBe(0);
    expect(recordingRow(one.id).state).toBe("active");

    w.bridge.unavailable = undefined;
    await ok();
    expect(recordingRow(one.id).state).toBe("archived");
  });

  it("reads three times when every snapshot expires, then fails and changes nothing", async () => {
    const folder = w.bridge.folder("Home");
    const all = Array.from({ length: 6 }, (_, at) =>
      w.bridge.recording(folder, `Recording ${String(at)}`),
    );
    await ok();
    const before = JSON.stringify(w.marfa.rows);
    w.bridge.trash(all[0]?.id ?? "");
    w.bridge.pageSize = 2;
    w.bridge.expireEveryPage = true;
    w.bridge.libraryReads = 0;
    expect(await w.once()).not.toBe(0);
    expect(w.bridge.libraryReads).toBe(3);
    expect(JSON.stringify(w.marfa.rows)).toBe(before);
  });

  it.each(["unavailable", "malformed"] as const)(
    "archives and writes nothing when a page after the first is %s",
    async (failure) => {
      const folder = w.bridge.folder("Home");
      const all = Array.from({ length: 6 }, (_, at) =>
        w.bridge.recording(folder, `Recording ${String(at)}`),
      );
      await ok();
      const before = JSON.stringify(w.marfa.rows);
      w.bridge.trash(all[0]?.id ?? "");
      w.bridge.edit(all[1]?.id ?? "", { title: "Renamed" });
      w.bridge.pageSize = 2;
      w.bridge.failLaterPages = failure;
      expect(await w.once()).not.toBe(0);
      expect(JSON.stringify(w.marfa.rows)).toBe(before);

      w.bridge.failLaterPages = undefined;
      await ok();
      expect(recordingRow(all[0]?.id ?? "").state).toBe("archived");
      expect(recordingRow(all[1]?.id ?? "").properties["title"]).toBe(
        "Renamed",
      );
    },
  );

  it("waits out a busy answer and reads the library again", async () => {
    const one = w.bridge.recording(null, "Busy");
    w.bridge.busyReads = 1;
    // The connector asks the wall clock for the deadline, the kit's wait counts the harness's.
    vi.setSystemTime(w.harness.clock.now());
    try {
      const running = w.once();
      await w.harness.clock.sleeping(10_000);
      await w.harness.clock.wake(10_000);
      expect(await running, JSON.stringify(w.harness.lastRun())).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(w.bridge.libraryReads).toBe(1);
    expect(recordingRow(one.id).state).toBe("active");
  });

  it("holds a large batch of archives until the owner confirms it", async () => {
    const folder = w.bridge.folder("Home");
    const all = Array.from({ length: 40 }, (_, at) =>
      w.bridge.recording(folder, `Recording ${String(at)}`),
    );
    await ok();
    for (const one of all.slice(0, 30)) w.bridge.trash(one.id);
    await ok();
    const held = problems()["archives-held"] ?? "";
    expect(held).toContain("apple_voice_memos_confirm_archives");
    for (const one of all) expect(recordingRow(one.id).state).toBe("active");

    const value = /apple_voice_memos_confirm_archives=(\S+) for one run/.exec(
      held,
    )?.[1];
    expect(value).toBeDefined();
    await ok({ apple_voice_memos_confirm_archives: value });
    for (const [at, one] of all.entries())
      expect(recordingRow(one.id).state).toBe(at < 30 ? "archived" : "active");
  });

  it("holds a large batch of folder archives until the owner confirms it", async () => {
    const all = Array.from({ length: 40 }, (_, at) =>
      w.bridge.folder(`Folder ${String(at)}`),
    );
    await ok();
    for (const one of all.slice(0, 30)) w.bridge.folders.delete(one.id);
    await ok();
    const held = problems()["archives-held"] ?? "";
    expect(held).toContain("apple_voice_memos_confirm_archives");
    for (const one of all) expect(folderRow(one.id).state).toBe("active");

    const value = /apple_voice_memos_confirm_archives=(\S+) for one run/.exec(
      held,
    )?.[1];
    expect(value).toBeDefined();
    await ok({ apple_voice_memos_confirm_archives: value });
    for (const [at, one] of all.entries())
      expect(folderRow(one.id).state).toBe(at < 30 ? "archived" : "active");
  });

  it("archives a small batch at once", async () => {
    const folder = w.bridge.folder("Home");
    const all = Array.from({ length: 40 }, (_, at) =>
      w.bridge.recording(folder, `Recording ${String(at)}`),
    );
    await ok();
    for (const one of all.slice(0, 5)) w.bridge.trash(one.id);
    await ok();
    expect(problems()["archives-held"]).toBeUndefined();
    for (const [at, one] of all.entries())
      expect(recordingRow(one.id).state).toBe(at < 5 ? "archived" : "active");
  });
});

describe("a change made in Marfa", () => {
  it("is put back, with a condition naming the field, and no conflicted copy is kept", async () => {
    const one = w.bridge.recording(null, "Title", {
      state: "present",
      transcript: "Words",
    });
    await ok();
    const id = recordingRow(one.id).id;
    w.marfa.edit(id, { title: "Mine" });
    await ok();
    expect(recordingRow(one.id).properties["title"]).toBe("Title");
    expect(problems()[`put-back:${id}`]).toContain("title");

    w.marfa.edit(id, { body: "My own notes" });
    w.bridge.edit(one.id, { transcript: "Words, and more" });
    await ok();
    expect(recordingRow(one.id).properties["body"]).toBe("Words, and more");
    expect(copies()).toEqual([]);
  });
});

describe("favorites", () => {
  const tags = (id: string): string[] => [...(w.marfa.tags.get(id) ?? [])];
  const writes = () =>
    w.marfa.requests.filter(
      (one) =>
        one.path === "/items/bulk" ||
        (["PUT", "PATCH"].includes(one.method) &&
          one.path.startsWith("/items")),
    );

  it("comes in as the favorite tag, and goes when the recording is unfavorited", async () => {
    const liked = w.bridge.recording(null, "Liked", { favorite: true });
    const plain = w.bridge.recording(null, "Plain");
    await ok();
    expect(tags(recordingRow(liked.id).id)).toEqual(["favorite"]);
    expect(tags(recordingRow(plain.id).id)).toEqual([]);

    w.bridge.edit(liked.id, { favorite: false });
    w.bridge.edit(plain.id, { favorite: true });
    await ok();
    expect(tags(recordingRow(liked.id).id)).toEqual([]);
    expect(tags(recordingRow(plain.id).id)).toEqual(["favorite"]);
  });

  it("writes nothing on a run where nothing changed", async () => {
    w.bridge.recording(null, "Liked", { favorite: true });
    await ok();
    const sent = writes().length;
    expect(sent).toBeGreaterThan(0);
    await ok();
    expect(writes().slice(sent)).toEqual([]);
  });

  it("puts back a favorite a person removed in Marfa, and keeps one they added", async () => {
    const liked = w.bridge.recording(null, "Liked", { favorite: true });
    const plain = w.bridge.recording(null, "Plain");
    await ok();
    w.marfa.setTags(recordingRow(liked.id).id, []);
    w.marfa.setTags(recordingRow(plain.id).id, ["favorite", "mine"]);
    await ok();
    expect(tags(recordingRow(liked.id).id)).toEqual(["favorite"]);
    expect(tags(recordingRow(plain.id).id).sort()).toEqual([
      "favorite",
      "mine",
    ]);

    w.bridge.edit(plain.id, { favorite: true });
    w.bridge.edit(plain.id, { favorite: false });
    await ok();
    expect(tags(recordingRow(plain.id).id).sort()).toEqual([
      "favorite",
      "mine",
    ]);
    expect(copies()).toEqual([]);
  });

  it("leaves the tag as it is when the bridge does not report favorites", async () => {
    const liked = w.bridge.recording(null, "Liked", { favorite: true });
    const plain = w.bridge.recording(null, "Plain");
    await ok();
    w.marfa.setTags(recordingRow(plain.id).id, ["favorite"]);
    w.bridge.omitFavorite = true;
    w.bridge.edit(plain.id, { title: "Plain, renamed" });
    await ok();
    expect(tags(recordingRow(liked.id).id)).toEqual(["favorite"]);
    expect(tags(recordingRow(plain.id).id)).toEqual(["favorite"]);
    expect(recordingRow(plain.id).properties["title"]).toBe("Plain, renamed");
  });
});

it("reads only from the bridge's own port, whatever port a stored setting names", async () => {
  w.bridge.recording(null, "Plan");
  const relay = await new BridgeRelay(w.bridge.port).start();
  try {
    await ok({ apple_bridge_port: relay.port });
    expect(relay.answers).toEqual([]);
    // The relay would have been taken for the bridge.
    process.env[portVariable] = String(relay.port);
    await ok();
    expect(relay.answers).not.toEqual([]);
  } finally {
    await relay.close();
  }
});
