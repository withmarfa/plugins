import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stubKey } from "../../../scripts/proof/apple-bridge-stub.js";
import { connectorWith } from "../src/definition.js";
import { fileRow, noteRow, ok } from "./helpers.js";
import { world, type World } from "./world.js";

let w: World;

beforeEach(async () => {
  w = await world();
});

afterEach(async () => {
  await w.close();
});

describe("a file", () => {
  it("is uploaded once, and again only when Notes holds other bytes for it", async () => {
    const folder = w.bridge.folder("Notes");
    const note = w.bridge.note(folder, "Scan", "Pages");
    const file = w.bridge.attach(
      note,
      "scan.pdf",
      Buffer.from("first"),
      "application/pdf",
    );
    await ok(w);
    expect(w.marfa.uploads).toBe(1);
    await ok(w);
    expect(w.marfa.uploads).toBe(1);

    file.bytes = Buffer.from("second, and longer");
    w.bridge.edit(note.id, { body: "Pages, again" });
    await ok(w);
    expect(w.marfa.uploads).toBe(2);
    expect(
      w.marfa.blobs.get(String(fileRow(w, file.id).properties["blob_ref"]))
        ?.bytes,
    ).toEqual(file.bytes);
  });

  it("waits with its row when Notes will not give the bytes, and lands once it does", async () => {
    const folder = w.bridge.folder("Notes");
    const note = w.bridge.note(folder, "Scan", "Pages");
    const file = w.bridge.attach(note, "a.txt", Buffer.from("a"), "text/plain");
    const served = file.bytes;
    // The library names a file whose bytes then change: the read refuses them.
    w.bridge.afterLibrary = () => {
      w.bridge.afterLibrary = undefined;
      file.bytes = Buffer.from("changed");
    };
    await ok(w);
    expect(noteRow(w, note.id).state).toBe("active");
    expect(
      w.marfa.rows.some((one) => one.source_id === `file:${file.id}`),
    ).toBe(false);
    file.bytes = served;
    await ok(w);
    expect(fileRow(w, file.id).properties["blob_ref"]).toBeDefined();
  });
});

describe("the vendor-change check", () => {
  it("says Notes changed only after a scheduled run's read", async () => {
    const folder = w.bridge.folder("Notes");
    const note = w.bridge.note(folder, "Plan", "First");
    const built = connectorWith(w.memory)();
    const ask = (): Promise<boolean> | undefined =>
      built.changed?.({
        env: {
          apple_bridge_key: stubKey,
          apple_bridge_port: w.bridge.port,
          apple_notes_confirm_accounts: undefined,
          apple_notes_confirm_archives: undefined,
          apple_notes_confirm_deletes: undefined,
          apple_notes_read_only: false,
        },
        accessToken: () => Promise.reject(new Error("no sign-in")),
        signal: new AbortController().signal,
        log: { info: () => undefined, warn: () => undefined },
      });
    expect(await ask()).toBe(true);
    await ok(w);
    expect(await ask()).toBe(false);
    w.bridge.edit(note.id, { body: "Second" });
    expect(await ask()).toBe(true);
    await ok(w);
    expect(await ask()).toBe(false);
  });
});
