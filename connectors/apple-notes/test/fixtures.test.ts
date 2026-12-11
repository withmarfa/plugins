import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { AppleNotesStub } from "../../../scripts/proof/apple-notes-stub.js";
import {
  Malformed,
  accountOf,
  attachmentOf,
  folderOf,
  noteOf,
} from "../src/library.js";

const example = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "fixtures/library.json"), "utf8"),
) as {
  accounts: Record<string, unknown>[];
  attachments: Record<string, unknown>[];
  folders: Record<string, unknown>[];
  notes: Record<string, unknown>[];
};

const first = <T extends readonly unknown[]>(list: T): T[number] => {
  const one = list[0];
  if (one === undefined) throw new Error("the example holds none");
  return one;
};

describe("the protocol's example library", () => {
  it("is read in full", () => {
    expect(accountOf(first(example.accounts))).toEqual({
      id: "0F8E4B2A-6C1D-4E7A-9B30-5A1C2D3E4F50",
      active: true,
      kind: "icloud",
      name: "iCloud",
    });
    expect(folderOf(first(example.folders))).toMatchObject({
      name: "Recipes",
      parent: null,
      shared: false,
    });
    expect(noteOf(first(example.notes))).toMatchObject({
      title: "Apple pie",
      body: "Preheat the oven.\n\n- [x] Apples",
      tags: ["baking"],
      links: [],
      unreadable: [],
      locked: false,
      pinned: false,
    });
    expect(attachmentOf(first(example.attachments))).toMatchObject({
      name: "IMG_0001.jpeg",
      mimeType: "image/jpeg",
      size: 48213,
    });
  });

  it("is served by the stub with the same fields", () => {
    const stub = new AppleNotesStub();
    const account = stub.account("iCloud");
    const folder = stub.folder("Recipes", { account: account.id });
    const note = stub.note(folder, "Apple pie", "Preheat the oven.", {
      tags: ["baking"],
    });
    stub.attach(note, "IMG_0001.jpeg", Buffer.from("x"), "image/jpeg");
    const served = {
      accounts: stub.accounts,
      attachments: [...stub.attachments.values()].map((one) =>
        stub.servedAttachment(one),
      ),
      folders: [...stub.folders.values()].map((one) => stub.servedFolder(one)),
      notes: [...stub.notes.values()].map((one) => stub.servedNote(one)),
    };
    for (const part of ["accounts", "attachments", "folders", "notes"] as const)
      expect(Object.keys(first(served[part])).sort(), part).toEqual(
        Object.keys(first(example[part])).sort(),
      );
  });
});

describe("a shape the connector does not read", () => {
  it.each([
    [
      "a note without its folder",
      () => noteOf({ ...first(example.notes), folder: undefined }),
    ],
    [
      "a note with a body that is not text",
      () => noteOf({ ...first(example.notes), body: 3 }),
    ],
    [
      "a note whose tags are not a list",
      () => noteOf({ ...first(example.notes), tags: "baking" }),
    ],
    [
      "a folder that says nothing of sharing",
      () => folderOf({ ...first(example.folders), shared: undefined }),
    ],
    ["an account that is not an object", () => accountOf("iCloud")],
    [
      "an attachment with a hash that is not 64 hexadecimal digits",
      () => attachmentOf({ ...first(example.attachments), sha256: "ABC" }),
    ],
    [
      "an attachment with a negative size",
      () => attachmentOf({ ...first(example.attachments), size: -1 }),
    ],
  ])("refuses %s", (_, read) => {
    expect(read).toThrow(Malformed);
  });
});
