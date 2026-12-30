import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { portVariable } from "@withmarfa/apple-bridge/port";
import { BridgeRelay } from "../../../scripts/proof/apple-bridge-stub.js";
import { withdrawnBytes } from "../../../kit/dist/store.js";
import {
  confirmation,
  fileRow,
  folderRow,
  noteRow,
  ok,
  problems,
  tagsOf,
  targets,
} from "./helpers.js";
import { fileType, folderType, noteType, world, type World } from "./world.js";
import { newMemory } from "../src/memory.js";
import { quietMs } from "../src/write.js";

let w: World;

beforeEach(async () => {
  w = await world();
});

afterEach(async () => {
  await w.close();
});

const blobRef = (bytes: Buffer): string =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

describe("the first run", () => {
  it("reads every folder, note and file, with their fields, tags, pin, folder, links and nesting", async () => {
    const recipes = w.bridge.folder("Recipes");
    const baking = w.bridge.folder("Baking", { parent: recipes.id });
    const pie = w.bridge.note(
      baking,
      "Apple pie",
      "Preheat the oven.\n\n- [x] Apples",
      {
        tags: ["baking"],
        pinned: true,
      },
    );
    const crust = w.bridge.note(recipes, "Crust", "Cold butter.", {
      links: [pie.id, "0000-not-served", pie.id],
    });
    w.bridge.edit(pie.id, { links: [crust.id] });
    const photo = Buffer.from("not really a photo");
    const image = w.bridge.attach(pie, "IMG_0001.jpeg", photo, "image/jpeg");
    await ok(w);

    const folder = folderRow(w, baking.id);
    expect(folder.type).toBe(folderType);
    expect(folder.properties).toMatchObject({
      folder_id: baking.id,
      title: "Baking",
      shared: false,
      account_name: "iCloud",
    });
    // The nested folder's edge is the shipped `parent-of`, drawn from the parent.
    expect(targets(w, folderRow(w, recipes.id).id, "parent-of")).toEqual([
      folder.id,
    ]);

    const row = noteRow(w, pie.id);
    expect(row.type).toBe(noteType);
    expect(row.properties).toMatchObject({
      note_id: pie.id,
      title: "Apple pie",
      body: "Preheat the oven.\n\n- [x] Apples",
      folder_id: baking.id,
      folder: "Baking",
      account_name: "iCloud",
      apple_notes_created_at: pie.created,
      apple_notes_updated_at: pie.modified,
      locked: false,
      shared: false,
    });
    expect(tagsOf(w, row.id)).toEqual(["baking", "favorite"]);
    expect(targets(w, row.id, "in-collection")).toEqual([folder.id]);
    expect(targets(w, row.id, "references")).toEqual([noteRow(w, crust.id).id]);
    // A link to a note the bridge does not serve draws nothing.
    expect(targets(w, noteRow(w, crust.id).id, "references")).toEqual([row.id]);

    const file = fileRow(w, image.id);
    expect(file.type).toBe(fileType);
    expect(file.properties).toMatchObject({
      attachment_id: image.id,
      title: "IMG_0001.jpeg",
      note_id: pie.id,
      blob_ref: blobRef(photo),
      mime_type: "image/jpeg",
    });
    expect(targets(w, file.id, "attached-to")).toEqual([row.id]);
    expect(w.marfa.blobs.get(blobRef(photo))?.bytes.equals(photo)).toBe(true);
  });

  it("reads a library of several pages, and reads again when a snapshot expires", async () => {
    const folder = w.bridge.folder("Many");
    const all = Array.from({ length: 7 }, (_, at) =>
      w.bridge.note(folder, `Note ${String(at)}`, `Body ${String(at)}`),
    );
    w.bridge.pageSize = 3;
    w.bridge.expireNextPage = true;
    await ok(w);
    expect(w.bridge.libraryReads).toBe(2);
    for (const one of all)
      expect(noteRow(w, one.id).properties["body"]).toBe(
        `Body ${String(all.indexOf(one))}`,
      );
  });
});

describe("a note whose text is empty or whose first line is blank", () => {
  it("has no body, and a title when it has none", async () => {
    const folder = w.bridge.folder("Notes");
    const bare = w.bridge.note(folder, "Only a title", "");
    const blank = w.bridge.note(folder, "", "Text");
    await ok(w);
    expect(noteRow(w, bare.id).properties["body"]).toBeUndefined();
    expect(noteRow(w, blank.id).properties["title"]).toBe("Untitled note");
  });
});

const gone = (id: string): boolean =>
  !w.marfa.rows.some((one) => one.source_id === `note:${id}`);

const holding = (text: string): boolean =>
  w.marfa.rows.some((one) => JSON.stringify(one.properties).includes(text));

const underKey = (id: string) =>
  w.marfa.rows.filter((one) => one.properties["note_id"] === id);

describe("a locked note", () => {
  it("comes in by title and dates only", async () => {
    const folder = w.bridge.folder("Private");
    const note = w.bridge.note(folder, "Diary", "Dear diary", {
      locked: true,
    });
    await ok(w);
    const row = noteRow(w, note.id);
    expect(row.properties).toMatchObject({ title: "Diary", locked: true });
    expect(row.properties["body"]).toBeUndefined();
    expect(row.read_only_reason).toBe("The note is locked in Notes.");
    await ok(w);
    expect(noteRow(w, note.id).id).toBe(row.id);
    expect(problems(w)).toEqual({});
  });

  it("has its row purged with its files once locked, and comes back as a new row with its title only", async () => {
    const folder = w.bridge.folder("Private");
    const other0 = w.bridge.note(folder, "Elsewhere", "Linked");
    const note = w.bridge.note(folder, "Diary", "Dear diary", {
      tags: ["secret"],
      links: [other0.id],
    });
    const scan = w.bridge.attach(
      note,
      "scan.pdf",
      Buffer.from("pdf"),
      "application/pdf",
    );
    // Another file stays, since a batch that takes every file is held.
    const other = w.bridge.note(folder, "Shopping", "Milk");
    const list = w.bridge.attach(
      other,
      "list.txt",
      Buffer.from("milk"),
      "text/plain",
    );
    await ok(w);
    const old = noteRow(w, note.id);
    expect(old.properties["body"]).toBe("Dear diary");
    expect(targets(w, old.id, "references")).toEqual([
      noteRow(w, other0.id).id,
    ]);
    expect(old.read_only_reason ?? null).toBeNull();
    const file = fileRow(w, scan.id).id;

    w.bridge.edit(note.id, { locked: true });
    // The purge comes after the lock, so only the kit's own purge lets the
    // locked note in before it changes again.
    w.marfa.advance(86_400_000);
    await ok(w);
    expect(gone(note.id)).toBe(true);
    expect(w.marfa.rows.some((one) => one.id === file)).toBe(false);
    expect(fileRow(w, list.id).state).toBe("active");
    expect(holding("Dear diary")).toBe(false);
    expect(w.harness.lastRun().summary).toContain("purged 1");

    await ok(w);
    const row = noteRow(w, note.id);
    expect(row.id).not.toBe(old.id);
    expect(row.properties).toMatchObject({ title: "Diary", locked: true });
    expect(row.properties["body"]).toBeUndefined();
    expect(row.read_only_reason).toBe("The note is locked in Notes.");
    expect(tagsOf(w, row.id)).toEqual([]);
    expect(targets(w, row.id, "references")).toEqual([]);
    await ok(w);
    expect(noteRow(w, note.id).id).toBe(row.id);
    expect(problems(w)).toEqual({});
  });

  it("keeps out a file that waited when Notes locked it", async () => {
    const folder = w.bridge.folder("Private");
    const note = w.bridge.note(folder, "Diary", "Dear diary");
    const scan = w.bridge.attach(
      note,
      "scan.pdf",
      Buffer.from("pdf"),
      "application/pdf",
    );
    const other = w.bridge.note(folder, "Shopping", "Milk");
    w.bridge.attach(other, "list.txt", Buffer.from("milk"), "text/plain");
    const id = `file:${scan.id}`;
    w.marfa.entryRefusals.set(id, {
      status: 400,
      code: "invalid_properties",
      message: "too long",
    });
    await ok(w);
    expect(w.marfa.connectorState?.["waitingRows"]).toHaveLength(1);

    w.bridge.edit(note.id, { locked: true });
    w.marfa.advance(86_400_000);
    w.marfa.entryRefusals.clear();
    for (let runs = 0; runs < 2; runs += 1) await ok(w);
    expect(w.marfa.rows.some((row) => row.source_id === id)).toBe(false);
    expect(noteRow(w, note.id).properties["locked"]).toBe(true);
    expect(problems(w)).toEqual({});
  });

  it("has the row of a note with files and no text purged once locked", async () => {
    const folder = w.bridge.folder("Private");
    const photo = w.bridge.note(folder, "Photo", "");
    const image = w.bridge.attach(
      photo,
      "photo.jpg",
      Buffer.from("jpg"),
      "image/jpeg",
    );
    for (const at of ["a", "b", "c"]) {
      const spare = w.bridge.note(folder, `Spare ${at}`, "Text");
      w.bridge.attach(spare, `${at}.txt`, Buffer.from(at), "text/plain");
    }
    await ok(w);
    const file = fileRow(w, image.id).id;
    w.bridge.edit(photo.id, { locked: true });
    await ok(w);
    expect(gone(photo.id)).toBe(true);
    expect(w.marfa.rows.some((one) => one.id === file)).toBe(false);
    await ok(w);
    expect(noteRow(w, photo.id).properties).toMatchObject({
      title: "Photo",
      locked: true,
    });
  });

  it("turns the row of a note with no text and no files into the locked note's row", async () => {
    const folder = w.bridge.folder("Private");
    const empty = w.bridge.note(folder, "Empty", "");
    w.bridge.note(folder, "Spare", "Text");
    await ok(w);
    const old = noteRow(w, empty.id);
    w.bridge.edit(empty.id, { locked: true });
    await ok(w);
    const row = noteRow(w, empty.id);
    expect(row.id).toBe(old.id);
    expect(row.properties).toMatchObject({ title: "Empty", locked: true });
    expect(row.read_only_reason).toBe("The note is locked in Notes.");
    expect(w.harness.lastRun().summary).not.toContain("purged");
  });

  it("brings the note and its files back once Notes unlocks it after the purge", async () => {
    const folder = w.bridge.folder("Private");
    const note = w.bridge.note(folder, "Diary", "Dear diary");
    const scan = w.bridge.attach(
      note,
      "scan.pdf",
      Buffer.from("pdf"),
      "application/pdf",
    );
    const other = w.bridge.note(folder, "Shopping", "Milk");
    w.bridge.attach(other, "list.txt", Buffer.from("milk"), "text/plain");
    w.bridge.note(folder, "Spare", "Milk");
    await ok(w);
    const file = fileRow(w, scan.id).id;
    w.bridge.edit(note.id, { locked: true });
    w.marfa.advance(86_400_000);
    await ok(w);
    expect(w.marfa.rows.some((one) => one.id === file)).toBe(false);
    await ok(w);
    const locked = noteRow(w, note.id);
    expect(locked.properties).toMatchObject({ locked: true });

    w.bridge.edit(note.id, { locked: false, body: "Dear diary, open" });
    await ok(w);
    const row = noteRow(w, note.id);
    expect(row.id).toBe(locked.id);
    expect(row.properties).toMatchObject({
      body: "Dear diary, open",
      locked: false,
    });
    const back = fileRow(w, scan.id);
    expect(back.id).not.toBe(file);
    expect(back.state).toBe("active");
    expect(targets(w, back.id, "attached-to")).toEqual([row.id]);
    expect(problems(w)).toEqual({});
  });

  it("brings back every file of a note with many files once Notes unlocks it", async () => {
    const folder = w.bridge.folder("Private");
    const note = w.bridge.note(folder, "Scans", "Receipts");
    const scans = Array.from({ length: 150 }, (_, at) =>
      w.bridge.attach(
        note,
        `scan ${String(at)}.pdf`,
        Buffer.from(`pdf ${String(at)}`),
        "application/pdf",
      ),
    );
    const other = w.bridge.note(folder, "Shopping", "Milk");
    w.bridge.attach(other, "list.txt", Buffer.from("milk"), "text/plain");
    await ok(w);
    const files = scans.map((scan) => fileRow(w, scan.id).id);
    w.bridge.edit(note.id, { locked: true });
    w.marfa.advance(86_400_000);
    await ok(w);
    expect(w.marfa.rows.some((one) => files.includes(one.id))).toBe(false);
    await ok(w);
    const locked = noteRow(w, note.id);
    expect(locked.properties).toMatchObject({ locked: true });

    w.bridge.edit(note.id, { locked: false });
    await ok(w);
    const row = noteRow(w, note.id);
    expect(row.properties).toMatchObject({ body: "Receipts", locked: false });
    for (const scan of scans) {
      const back = fileRow(w, scan.id);
      expect(back.state).toBe("active");
      expect(targets(w, back.id, "attached-to")).toEqual([row.id]);
    }
    expect(w.harness.lastRun().summary).not.toContain("purged in Marfa");
    expect(problems(w)).toEqual({});
  });

  it("puts a row a person changed in the bin, says so once, keeps the locked note out, and after the owner purges it until it changes in Notes", async () => {
    const folder = w.bridge.folder("Private");
    const diary = w.bridge.note(folder, "Diary", "Dear diary");
    w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    await ok(w);
    const old = noteRow(w, diary.id);
    w.marfa.edit(old.id, { body: "Dear diary\n\nMore" });
    await ok(w);
    w.bridge.edit(diary.id, { locked: true });
    await ok(w);
    expect(w.marfa.byId(old.id).state).toBe("trashed");
    expect(problems(w)[`purge-refused:${old.id}`]).toBeDefined();
    await ok(w);
    expect(w.marfa.byId(old.id).state).toBe("trashed");
    expect(problems(w)).toEqual({});
    expect(underKey(diary.id)).toHaveLength(1);

    // The owner's purge comes after the lock in Notes.
    w.marfa.advance(86_400_000);
    w.marfa.purgeById(old.id);
    await ok(w);
    expect(gone(diary.id)).toBe(true);
    expect(w.harness.lastRun().summary).toContain(
      "1 entry names a row purged in Marfa",
    );

    w.harness.clock.advance(2 * 86_400_000);
    w.bridge.edit(diary.id, { title: "Diary, locked" });
    await ok(w);
    expect(noteRow(w, diary.id).properties).toMatchObject({
      title: "Diary, locked",
      locked: true,
    });
  });

  it("brings back the row it put in the bin for a locked note once Notes unlocks the note", async () => {
    const folder = w.bridge.folder("Private");
    const diary = w.bridge.note(folder, "Diary", "Dear diary");
    w.bridge.note(folder, "Spare a", "Text");
    await ok(w);
    const { id } = noteRow(w, diary.id);
    w.marfa.edit(id, { body: "Dear diary\n\nMore" });
    await ok(w);
    w.bridge.edit(diary.id, { locked: true });
    await ok(w);
    await ok(w);
    expect(w.marfa.byId(id).state).toBe("trashed");
    w.bridge.edit(diary.id, { locked: false });
    await ok(w);
    expect(w.marfa.byId(id).state).toBe("active");
    expect(problems(w)[`revived:${id}`]).toContain("it was brought back");
  });

  it("puts in the bin a row a person moved before the note was locked, and says its purge was refused", async () => {
    const folder = w.bridge.folder("Private");
    const diary = w.bridge.note(folder, "Diary", "Dear diary");
    const plain = w.bridge.note(folder, "Plain", "Plain text");
    w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    await ok(w);
    const moved = noteRow(w, diary.id);
    const untouched = noteRow(w, plain.id);
    w.marfa.transition(moved.id, "archived");
    w.marfa.transition(moved.id, "active");
    await ok(w);

    w.bridge.edit(diary.id, { locked: true });
    w.bridge.edit(plain.id, { locked: true });
    await ok(w);

    expect(w.marfa.byId(moved.id).state).toBe("trashed");
    expect(problems(w)[`purge-refused:${moved.id}`]).toBeDefined();
    expect(gone(plain.id)).toBe(true);
    expect(w.marfa.rows.some((one) => one.id === untouched.id)).toBe(false);
  });

  describe("a row edited in Marfa while its note stays locked", () => {
    const copies = () =>
      w.marfa.rows.filter((one) =>
        (w.marfa.tags.get(one.id) ?? []).includes("conflicted-copy"),
      );

    // A row a person kept after the lock, in a note locked under its own id.
    const kept = async () => {
      const folder = w.bridge.folder("Private");
      const diary = w.bridge.note(folder, "Diary", "Dear diary");
      w.bridge.note(folder, "Spare a", "Text");
      w.bridge.note(folder, "Spare b", "Text");
      await ok(w);
      const row = noteRow(w, diary.id);
      w.marfa.edit(row.id, { body: "Dear diary\n\nMore" });
      await ok(w);
      w.bridge.edit(diary.id, { locked: true });
      await ok(w);
      w.marfa.restore(row.id);
      await ok(w);
      return { diary, row };
    };

    it("is kept as one conflicted copy holding the latest edit once Notes unlocks it", async () => {
      const { diary, row } = await kept();
      const sent = w.bridge.writes().length;

      w.marfa.edit(row.id, { body: "Dear diary\n\nMore\n\nFirst edit" });
      await ok(w);
      w.marfa.edit(row.id, { body: "Dear diary\n\nMore\n\nSecond edit" });
      await ok(w);
      await ok(w);
      expect(w.bridge.writes().slice(sent)).toEqual([]);
      expect(copies()).toEqual([]);
      expect(problems(w)).toEqual({});

      w.harness.clock.advance(60_000);
      w.bridge.edit(diary.id, { locked: false, body: "Dear diary, open" });
      await ok(w);

      expect(w.marfa.byId(row.id).properties["body"]).toBe("Dear diary, open");
      expect(copies().map((one) => one.properties["body"])).toEqual([
        "Dear diary\n\nMore\n\nSecond edit",
      ]);
      await ok(w);
      expect(copies()).toHaveLength(1);
      expect(w.bridge.writes().slice(sent)).toEqual([]);
    });

    it("makes no copy when Notes unlocks it and nothing was edited", async () => {
      const { diary, row } = await kept();

      w.harness.clock.advance(60_000);
      w.bridge.edit(diary.id, { locked: false, body: "Dear diary, open" });
      await ok(w);

      expect(w.marfa.byId(row.id).properties["body"]).toBe("Dear diary, open");
      expect(copies()).toEqual([]);
    });

    it("sends the edit to Notes, with no copy, when Notes unlocks it with its text as it was", async () => {
      const { diary, row } = await kept();
      const sent = w.bridge.writes().length;
      w.marfa.edit(row.id, { body: "Dear diary\n\nMore\n\nWhile locked" });
      await ok(w);
      expect(w.bridge.writes().slice(sent)).toEqual([]);

      w.harness.clock.advance(3 * 60_000);
      w.bridge.edit(diary.id, { locked: false });
      await ok(w);
      await ok(w);

      expect(w.bridge.notes.get(diary.id)?.body).toBe(
        "Dear diary\n\nMore\n\nWhile locked",
      );
      expect(w.marfa.byId(row.id).properties["body"]).toBe(
        "Dear diary\n\nMore\n\nWhile locked",
      );
      expect(copies()).toEqual([]);
      expect(problems(w)).toEqual({});
    });

    it("leaves a tag added while it is locked unsent and unagreed, and sends it once Notes unlocks it", async () => {
      const { diary, row } = await kept();
      const sent = w.bridge.writes().length;
      w.marfa.setTags(row.id, ["private"]);
      await ok(w);
      await ok(w);
      expect(w.bridge.writes().slice(sent)).toEqual([]);
      expect(problems(w)).toEqual({});

      w.bridge.edit(diary.id, { locked: false });
      await ok(w);
      await ok(w);

      expect(w.bridge.notes.get(diary.id)?.tags).toEqual(["private"]);
      expect(tagsOf(w, row.id)).toEqual(["private"]);
      expect(problems(w)).toEqual({});
    });

    it("keeps its copy and its place through a run where another write is refused", async () => {
      const { diary, row } = await kept();
      const spare = noteRow(
        w,
        [...w.bridge.notes.values()].find((one) => one.title === "Spare a")
          ?.id ?? "",
      );
      w.marfa.edit(row.id, { body: "Dear diary\n\nMore\n\nLast edit" });
      await ok(w);

      w.bridge.edit(spare.properties["note_id"] as string, {
        body: "Text, changed",
      });
      w.harness.clock.advance(60_000);
      w.bridge.edit(diary.id, { locked: false, body: "Dear diary, open" });
      w.marfa.refuseWhere(
        `PATCH /items/${spare.id}`,
        () => true,
        400,
        "validation_error",
      );
      await w.once();
      w.marfa.stopRefusing();
      await ok(w);
      await ok(w);

      expect(w.marfa.byId(row.id).properties["body"]).toBe("Dear diary, open");
      expect(copies().map((one) => one.properties["body"])).toEqual([
        "Dear diary\n\nMore\n\nLast edit",
      ]);
    });
  });

  it("keeps a row a person restored from the bin, with their text, though another write of the run failed, and carries nothing of it to Notes", async () => {
    const folder = w.bridge.folder("Private");
    const diary = w.bridge.note(folder, "Diary", "Dear diary");
    const spare = w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    await ok(w);
    const spareRow = noteRow(w, spare.id).id;
    const old = noteRow(w, diary.id);
    // A version a person wrote keeps the purge from Marfa.
    w.marfa.edit(old.id, { body: "Dear diary\n\nMore" });
    await ok(w);
    expect(w.bridge.notes.get(diary.id)?.body).toBe("Dear diary\n\nMore");
    w.bridge.edit(diary.id, { locked: true });
    // A write of the same run that doesn't land keeps the run's state unsaved.
    w.bridge.edit(spare.id, { body: "Text, changed" });
    w.marfa.refuseWhere(
      `PATCH /items/${spareRow}`,
      () => true,
      400,
      "validation_error",
    );
    await w.once();
    expect(w.marfa.byId(old.id).state).toBe("trashed");
    w.marfa.stopRefusing();
    await ok(w);

    w.marfa.restore(old.id);
    const sent = w.bridge.writes().length;
    await ok(w);
    await ok(w);
    expect(w.bridge.writes().slice(sent)).toEqual([]);
    const row = w.marfa.byId(old.id);
    expect(row.state).toBe("active");
    expect(row.properties["body"]).toBe("Dear diary\n\nMore");
    expect(underKey(diary.id)).toHaveLength(1);
    expect(w.bridge.notes.get(diary.id)?.body).toBe("Dear diary\n\nMore");
    expect(problems(w)).toEqual({});

    // An edit to it stays in Marfa, with no copy and nothing sent.
    w.marfa.edit(old.id, { body: "Dear diary\n\nMore\n\nAnd more" });
    await ok(w);
    await ok(w);
    expect(w.bridge.writes().slice(sent)).toEqual([]);
    expect(w.marfa.byId(old.id).properties["body"]).toBe(
      "Dear diary\n\nMore\n\nAnd more",
    );
    expect(underKey(diary.id)).toHaveLength(1);
    expect(problems(w)).toEqual({});

    // Once Notes holds it unlocked again, the row syncs as before.
    w.bridge.edit(diary.id, { locked: false, body: "Dear diary, again" });
    await ok(w);
    expect(w.marfa.byId(old.id).properties["body"]).toBe("Dear diary, again");
  });

  it("keeps a restored row whole through a run a look between runs starts for an edit to it", async () => {
    const folder = w.bridge.folder("Private");
    const diary = w.bridge.note(folder, "Diary", "Dear diary");
    w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    await ok(w);
    const old = noteRow(w, diary.id);
    w.marfa.edit(old.id, { body: "Dear diary\n\nMore" });
    await ok(w);
    w.bridge.edit(diary.id, { locked: true });
    await ok(w);
    w.marfa.restore(old.id);
    await ok(w);
    await ok(w);
    const sent = w.bridge.writes().length;
    const runs = w.marfa.runs.length;

    const exit = w.every();
    await w.harness.clock.sleeping(10_000);
    expect(w.marfa.runs).toHaveLength(runs + 1);
    w.marfa.edit(old.id, { body: "Dear diary\n\nMore\n\nAnd more" });
    await w.harness.clock.wake(10_000);
    await w.harness.clock.sleeping(10_000);
    // The witness: the look started a run of its own for the edit.
    expect(w.marfa.runs).toHaveLength(runs + 2);
    w.harness.stop();
    expect(await exit).toBe(0);
    expect(w.bridge.writes().slice(sent)).toEqual([]);
    const row = w.marfa.byId(old.id);
    expect(row.state).toBe("active");
    expect(row.properties).toMatchObject({
      body: "Dear diary\n\nMore\n\nAnd more",
      locked: false,
    });
    expect(underKey(diary.id)).toHaveLength(1);
    expect(problems(w)).toEqual({});
  });

  it("leaves a row a person put back in the bin, and sends nothing of it to Notes", async () => {
    const folder = w.bridge.folder("Private");
    const diary = w.bridge.note(folder, "Diary", "Dear diary");
    w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    await ok(w);
    const old = noteRow(w, diary.id);
    w.marfa.edit(old.id, { body: "Dear diary\n\nMore" });
    await ok(w);
    w.bridge.edit(diary.id, { locked: true });
    await ok(w);
    w.marfa.restore(old.id);
    await ok(w);
    const sent = w.bridge.writes().length;
    w.marfa.transition(old.id, "trashed");
    await ok(w);
    await ok(w);
    expect(w.bridge.writes().slice(sent)).toEqual([]);
    expect(w.marfa.byId(old.id).state).toBe("trashed");
    expect(w.bridge.notes.has(diary.id)).toBe(true);
    expect(underKey(diary.id)).toHaveLength(1);
    expect(problems(w)).toEqual({});
  });

  it("leaves a note made in Marfa alone once Notes locks it", async () => {
    const work = w.bridge.folder("Work");
    w.bridge.note(work, "Spare a", "Text");
    w.bridge.note(work, "Spare b", "Text");
    await ok(w);
    const made = w.marfa.insert(
      undefined,
      { title: "Groceries", body: "For the week" },
      noteType,
      "person",
    );
    w.marfa.drawEdge(made.id, folderRow(w, work.id).id, "in-collection");
    await ok(w);
    await ok(w);
    const link = String(w.marfa.byId(made.id).properties["note_id"]);
    expect(w.bridge.notes.has(link)).toBe(true);

    w.bridge.edit(link, { locked: true });
    const sent = w.bridge.writes().length;
    await ok(w);
    await ok(w);
    expect(w.marfa.byId(made.id)).toMatchObject({ state: "active" });
    expect(w.marfa.byId(made.id).properties["body"]).toBe("For the week");
    expect(underKey(link)).toHaveLength(1);
    expect(problems(w)).toEqual({});

    w.marfa.edit(made.id, { body: "For the week\n\nMilk" });
    await ok(w);
    await ok(w);
    expect(w.bridge.writes().slice(sent)).toEqual([]);
    expect(w.marfa.byId(made.id).properties["body"]).toBe(
      "For the week\n\nMilk",
    );
    expect(problems(w)).toEqual({});
  });
});

describe("a note that Notes locks under a new identifier", () => {
  // Locking a note may give it a new `ZIDENTIFIER`: the unlocked note vanishes
  // from the library and a locked one with the same title appears beside it.
  const lockedAnew = (
    folder: ReturnType<World["bridge"]["folder"]>,
    title: string,
  ) => w.bridge.note(folder, title, "", { locked: true });

  it("purges the row Marfa held of the note that vanished, and brings in the locked note at the next run", async () => {
    const folder = w.bridge.folder("Private");
    const linked = w.bridge.note(folder, "Elsewhere", "Linked");
    const diary = w.bridge.note(folder, "Diary", "Dear diary", {
      tags: ["secret"],
      links: [linked.id],
    });
    const scan = w.bridge.attach(
      diary,
      "scan.pdf",
      Buffer.from("pdf"),
      "application/pdf",
    );
    for (const at of ["a", "b", "c"]) {
      const spare = w.bridge.note(folder, `Spare ${at}`, "Text");
      w.bridge.attach(spare, `${at}.txt`, Buffer.from(at), "text/plain");
    }
    await ok(w);
    const old = noteRow(w, diary.id);
    expect(old.properties["body"]).toBe("Dear diary");
    const file = fileRow(w, scan.id).id;

    w.bridge.deleteOnPhone(diary.id);
    const locked = lockedAnew(folder, "Diary");
    await ok(w);

    expect(gone(diary.id)).toBe(true);
    expect(
      w.marfa.tombstones.has(`apple.notes.note\u0000link:${diary.id}`),
    ).toBe(true);
    expect(w.marfa.edges.some((one) => one.from_id === old.id)).toBe(false);
    expect(w.harness.lastRun().summary).toContain("purged 1");
    expect(w.marfa.rows.some((one) => one.id === file)).toBe(false);
    expect(holding("Dear diary")).toBe(false);
    expect(gone(locked.id)).toBe(true);

    await ok(w);
    const now = noteRow(w, locked.id);
    expect(now.state).toBe("active");
    expect(now.properties).toMatchObject({ title: "Diary", locked: true });
    expect(now.properties["body"]).toBeUndefined();
    expect(now.read_only_reason).toBe("The note is locked in Notes.");
    await ok(w);
    expect(problems(w)).toEqual({});
  });

  it("purges the row of a note with no title the same way", async () => {
    const folder = w.bridge.folder("Private");
    const bare = w.bridge.note(folder, "", "Only a body line");
    w.bridge.note(folder, "Stays", "Text");
    w.bridge.note(folder, "Stays too", "Text");
    await ok(w);
    w.bridge.deleteOnPhone(bare.id);
    lockedAnew(folder, "");
    await ok(w);
    expect(gone(bare.id)).toBe(true);
  });

  it("holds the purge with a large batch of archives, keeps it across a run that saved no state, and purges once the owner confirms", async () => {
    const folder = w.bridge.folder("Private");
    const all = Array.from({ length: 30 }, (_, at) =>
      w.bridge.note(folder, `Note ${String(at)}`, `Text ${String(at)}`),
    );
    await ok(w);
    for (const one of all.slice(0, 25)) w.bridge.deleteOnPhone(one.id);
    const locked = lockedAnew(folder, "Note 0");
    // A row the instance refuses keeps the run's state from being saved.
    const refused = w.bridge.note(folder, "Refused", "Text").id;
    w.marfa.entryRefusals.set(`note:${refused}`, {
      status: 400,
      code: "invalid_properties",
      message: "refused",
    });
    await ok(w);
    const first = noteRow(w, all[0]?.id ?? "");
    expect(first.state).toBe("active");
    expect(first.properties["body"]).toBe("Text 0");
    expect(problems(w)["archives-held"]).toContain("purge");
    expect(gone(locked.id)).toBe(true);
    expect(gone(refused)).toBe(true);

    w.marfa.entryRefusals.clear();
    await ok(w);
    expect(gone(locked.id)).toBe(true);
    expect(problems(w)["archives-held"]).toContain("purge");

    const value = confirmation(
      w,
      "archives-held",
      "apple_notes_confirm_archives",
    );
    await ok(w, { apple_notes_confirm_archives: value });
    expect(gone(all[0]?.id ?? "")).toBe(true);
    expect(noteRow(w, all[1]?.id ?? "").state).toBe("archived");
    expect(noteRow(w, all[1]?.id ?? "").properties["body"]).toBe("Text 1");
    await ok(w);
    expect(noteRow(w, locked.id).state).toBe("active");
  });

  it("names a purge again at a later run while the kit has no room for it, and purges it then", async () => {
    const folder = w.bridge.folder("Private");
    const diary = w.bridge.note(folder, "Diary", "Dear diary");
    w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    await ok(w);
    const kept = w.marfa.states.get("apple-notes");
    if (kept === undefined) throw new Error("no state");
    kept["withdrawn"] = Array.from(
      { length: Math.ceil(withdrawnBytes / 39) },
      (_, at) => `0190a000-0000-7000-9000-${String(at).padStart(12, "0")}`,
    );
    w.bridge.deleteOnPhone(diary.id);
    const locked = lockedAnew(folder, "Diary");
    await ok(w);
    expect(noteRow(w, diary.id).state).toBe("active");
    expect(problems(w)["purges-waiting"]).toContain("no room");

    await ok(w);
    expect(noteRow(w, diary.id).state).toBe("active");
    expect(gone(locked.id)).toBe(true);
    expect(problems(w)["purges-waiting"]).toContain("no room");

    // The witness: with room again, the run after purges it.
    const after = w.marfa.states.get("apple-notes");
    if (after !== undefined) after["withdrawn"] = [];
    await ok(w);
    expect(gone(diary.id)).toBe(true);
    expect(problems(w)["purges-waiting"]).toBeUndefined();
    await ok(w);
    expect(noteRow(w, locked.id).state).toBe("active");
  });

  it("purges past the kit's 1,000 a run over the runs after", async () => {
    const folder = w.bridge.folder("Private");
    const all = Array.from({ length: 1_200 }, (_, at) =>
      w.bridge.note(folder, `Note ${String(at)}`, `Text ${String(at)}`),
    );
    await ok(w);
    const anew = all.map((one) => {
      w.bridge.deleteOnPhone(one.id);
      return lockedAnew(folder, one.title);
    });
    await ok(w);
    const value = confirmation(
      w,
      "archives-held",
      "apple_notes_confirm_archives",
    );
    await ok(w, { apple_notes_confirm_archives: value });
    expect(w.harness.lastRun().summary).toContain("purged 1000");
    expect(problems(w)["purges-waiting"]).toMatch(
      /^200 rows .* at most 1000$/u,
    );
    await ok(w);
    expect(all.every((one) => gone(one.id))).toBe(true);
    expect(problems(w)["purges-waiting"]).toBeUndefined();
    await ok(w);
    expect(anew.every((one) => !gone(one.id))).toBe(true);
    expect(w.marfa.rows.filter((one) => one.type === noteType)).toHaveLength(
      1_200,
    );
  });

  it("puts a row a person changed in the bin, says so once, keeps the locked note out, and brings it in once the owner purges the row", async () => {
    const folder = w.bridge.folder("Private");
    const diary = w.bridge.note(folder, "Diary", "Dear diary");
    w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    await ok(w);
    const old = noteRow(w, diary.id);
    w.marfa.edit(old.id, { body: "Dear diary, more" });
    w.bridge.deleteOnPhone(diary.id);
    const locked = lockedAnew(folder, "Diary");
    await ok(w, { apple_notes_read_only: true });
    expect(w.marfa.byId(old.id).state).toBe("trashed");
    expect(problems(w)[`purge-refused:${old.id}`]).toBeDefined();

    await ok(w, { apple_notes_read_only: true });
    expect(w.marfa.byId(old.id).state).toBe("trashed");
    expect(problems(w)).toEqual({});
    expect(gone(locked.id)).toBe(true);

    w.marfa.purgeById(old.id);
    await ok(w, { apple_notes_read_only: true });
    expect(noteRow(w, locked.id).properties).toMatchObject({ locked: true });
    expect(problems(w)).toEqual({});
  });

  it("purges the row of a note with files and no text", async () => {
    const folder = w.bridge.folder("Private");
    const photo = w.bridge.note(folder, "Photo", "");
    const image = w.bridge.attach(
      photo,
      "photo.jpg",
      Buffer.from("jpg"),
      "image/jpeg",
    );
    for (const at of ["a", "b", "c"]) {
      const spare = w.bridge.note(folder, `Spare ${at}`, "Text");
      w.bridge.attach(spare, `${at}.txt`, Buffer.from(at), "text/plain");
    }
    await ok(w);
    const file = fileRow(w, image.id).id;
    w.bridge.deleteOnPhone(photo.id);
    lockedAnew(folder, "Photo");
    await ok(w);
    expect(gone(photo.id)).toBe(true);
    expect(w.marfa.rows.some((one) => one.id === file)).toBe(false);
  });

  it("keeps a row a person restored from the bin, with their text, restores nothing in Notes, and keeps the locked note out while the row stands", async () => {
    const folder = w.bridge.folder("Private");
    const diary = w.bridge.note(folder, "Diary", "Dear diary");
    w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    await ok(w);
    const old = noteRow(w, diary.id);
    w.marfa.edit(old.id, { body: "Dear diary\n\nMore" });
    await ok(w);
    w.bridge.deleteOnPhone(diary.id);
    const locked = lockedAnew(folder, "Diary");
    await ok(w);
    expect(w.marfa.byId(old.id).state).toBe("trashed");

    w.marfa.restore(old.id);
    const sent = w.bridge.writes().length;
    await ok(w);
    await ok(w);
    expect(w.bridge.writes().slice(sent)).toEqual([]);
    const row = w.marfa.byId(old.id);
    expect(row.state).toBe("active");
    expect(row.properties["body"]).toBe("Dear diary\n\nMore");
    expect(gone(locked.id)).toBe(true);
    expect(problems(w)).toEqual({});

    // An edit to it stays in Marfa, with no copy and nothing sent.
    w.marfa.edit(old.id, { body: "Dear diary\n\nMore\n\nAnd more" });
    await ok(w);
    await ok(w);
    expect(w.bridge.writes().slice(sent)).toEqual([]);
    expect(w.marfa.byId(old.id)).toMatchObject({ state: "active" });
    expect(w.marfa.byId(old.id).properties["body"]).toBe(
      "Dear diary\n\nMore\n\nAnd more",
    );
    expect(problems(w)).toEqual({});
  });

  it("settles an edit made as Notes locks the note, and says nothing of it", async () => {
    const folder = w.bridge.folder("Private");
    const diary = w.bridge.note(folder, "Diary", "Dear diary");
    w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    await ok(w);
    const old = noteRow(w, diary.id);
    w.marfa.edit(old.id, { body: "Dear diary, more" });
    w.bridge.deleteOnPhone(diary.id);
    lockedAnew(folder, "Diary");
    const sent = w.bridge.writes().length;
    await ok(w);
    expect(w.marfa.byId(old.id).state).toBe("trashed");
    expect(w.bridge.writes().slice(sent)).toEqual([]);
    await ok(w);
    expect(problems(w)).toEqual({});
  });

  describe("once Notes unlocks it", () => {
    const copies = () =>
      w.marfa.rows.filter((one) =>
        (w.marfa.tags.get(one.id) ?? []).includes("conflicted-copy"),
      );

    // A row a person kept, which stands for the note locked anew.
    const standing = async () => {
      const folder = w.bridge.folder("Private");
      const diary = w.bridge.note(folder, "Diary", "Dear diary");
      w.bridge.note(folder, "Spare a", "Text");
      w.bridge.note(folder, "Spare b", "Text");
      await ok(w);
      const row = noteRow(w, diary.id);
      w.marfa.edit(row.id, { body: "Dear diary\n\nMore" });
      await ok(w);
      // Notes locks a copy of the note, which holds its text, and puts the note in Recently Deleted.
      w.bridge.deleteOnPhone(diary.id);
      const locked = w.bridge.note(folder, "Diary", "Dear diary\n\nMore", {
        locked: true,
      });
      await ok(w);
      expect(w.marfa.byId(row.id).state).toBe("trashed");
      w.marfa.restore(row.id);
      await ok(w);
      return { locked, row };
    };

    it("matches the row that stood for it to the note, and keeps an edit made while locked as a conflicted copy", async () => {
      const { locked, row } = await standing();
      const sent = w.bridge.writes().length;
      w.marfa.edit(row.id, { body: "Dear diary\n\nWhile locked" });
      await ok(w);
      expect(w.bridge.writes().slice(sent)).toEqual([]);
      expect(problems(w)).toEqual({});

      w.harness.clock.advance(3 * 60_000);
      w.bridge.edit(locked.id, { locked: false, body: "Dear diary, open" });
      await ok(w);

      expect(w.marfa.byId(row.id)).toMatchObject({ state: "active" });
      expect(w.marfa.byId(row.id).properties).toMatchObject({
        note_id: locked.id,
        body: "Dear diary, open",
        locked: false,
      });
      expect(underKey(locked.id)).toHaveLength(1);
      expect(copies().map((one) => one.properties["body"])).toEqual([
        "Dear diary\n\nWhile locked",
      ]);

      await ok(w);
      await ok(w);
      expect(w.marfa.byId(row.id).state).toBe("active");
      expect(copies()).toHaveLength(1);
      expect(w.bridge.writes().slice(sent)).toEqual([]);
      expect(Object.keys(problems(w))).toEqual([
        `conflicted-copy:${copies()[0]?.id ?? ""}`,
      ]);
    });

    it("sends an edit made while locked to the note when its text is as it was", async () => {
      const { locked, row } = await standing();
      w.marfa.edit(row.id, { body: "Dear diary\n\nMore\n\nWhile locked" });
      await ok(w);

      w.harness.clock.advance(3 * 60_000);
      w.bridge.edit(locked.id, { locked: false });
      await ok(w);
      await ok(w);

      expect(w.bridge.notes.get(locked.id)?.body).toBe(
        "Dear diary\n\nMore\n\nWhile locked",
      );
      expect(w.marfa.byId(row.id).properties).toMatchObject({
        note_id: locked.id,
        body: "Dear diary\n\nMore\n\nWhile locked",
      });
      expect(underKey(locked.id)).toHaveLength(1);
      expect(copies()).toEqual([]);
      expect(problems(w)).toEqual({});
    });

    describe("after the row is edited and archived while locked", () => {
      const archived = async () => {
        const { locked, row } = await standing();
        const edit = "Dear diary\n\nMore\n\nWhile locked";
        w.marfa.edit(row.id, { body: edit });
        w.marfa.transition(row.id, "archived");
        await ok(w);
        expect(w.marfa.byId(row.id).state).toBe("archived");
        expect(problems(w)).toEqual({});
        return { locked, row, edit };
      };

      it("keeps the edit as one conflicted copy, and the row archived, when Notes unlocks it with other text", async () => {
        const { locked, row, edit } = await archived();
        const sent = w.bridge.writes().length;
        w.harness.clock.advance(3 * 60_000);
        w.bridge.edit(locked.id, { locked: false, body: "Dear diary, open" });
        await ok(w);
        await ok(w);

        expect(w.marfa.byId(row.id)).toMatchObject({ state: "archived" });
        expect(w.marfa.byId(row.id).properties).toMatchObject({
          note_id: locked.id,
          body: "Dear diary, open",
        });
        expect(underKey(locked.id)).toHaveLength(1);
        expect(copies().map((one) => one.properties["body"])).toEqual([edit]);
        expect(w.bridge.writes().slice(sent)).toEqual([]);
      });

      it("sends the edit to Notes, with no copy, and keeps the row archived, when Notes unlocks it with its text as it was", async () => {
        const { locked, row, edit } = await archived();
        w.harness.clock.advance(3 * 60_000);
        w.bridge.edit(locked.id, { locked: false });
        await ok(w);
        await ok(w);

        expect(w.bridge.notes.get(locked.id)?.body).toBe(edit);
        expect(w.marfa.byId(row.id)).toMatchObject({ state: "archived" });
        expect(w.marfa.byId(row.id).properties).toMatchObject({
          note_id: locked.id,
          body: edit,
        });
        expect(underKey(locked.id)).toHaveLength(1);
        expect(copies()).toEqual([]);
        expect(problems(w)).toEqual({});
      });
    });

    it("matches the row though the connector started again while the note was locked", async () => {
      const { locked, row } = await standing();
      Object.assign(w.memory, newMemory());
      w.harness.clock.advance(3 * 60_000);
      w.bridge.edit(locked.id, { locked: false, body: "Dear diary, open" });
      await ok(w);
      expect(w.marfa.byId(row.id).properties).toMatchObject({
        note_id: locked.id,
        body: "Dear diary, open",
      });
      expect(underKey(locked.id)).toHaveLength(1);
    });
  });

  it("restores nothing from Recently Deleted for a row restored after a run in which another write was refused", async () => {
    const folder = w.bridge.folder("Private");
    const diary = w.bridge.note(folder, "Diary", "Dear diary");
    const spare = w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    await ok(w);
    const row = noteRow(w, diary.id);
    const spareRow = noteRow(w, spare.id);
    w.marfa.edit(row.id, { body: "Dear diary\n\nMore" });
    await ok(w);

    w.bridge.deleteOnPhone(diary.id);
    const locked = w.bridge.note(folder, "Diary", "Dear diary\n\nMore", {
      locked: true,
    });
    w.bridge.edit(spare.id, { body: "Text, changed" });
    w.marfa.refuseWhere(
      `PATCH /items/${spareRow.id}`,
      () => true,
      400,
      "validation_error",
    );
    await w.once();
    w.marfa.stopRefusing();
    expect(w.harness.lastRun().summary).toContain("the state is held");
    expect(w.marfa.byId(row.id).state).toBe("trashed");

    const sent = w.bridge.writes().length;
    w.marfa.restore(row.id);
    await ok(w);
    await ok(w);

    // Witness: with no pair kept, the restore brings the note back from Recently Deleted.
    expect(w.bridge.writes().slice(sent)).toEqual([]);
    expect(w.bridge.deleted.has(diary.id)).toBe(true);
    expect(
      [...w.bridge.notes.values()]
        .filter((one) => one.title === "Diary")
        .map((one) => one.id),
    ).toEqual([locked.id]);
    expect(w.marfa.byId(row.id).state).toBe("active");
  });

  it("restores nothing from Recently Deleted for a row restored after Notes unlocks the note and before the next run", async () => {
    const folder = w.bridge.folder("Private");
    const diary = w.bridge.note(folder, "Diary", "Dear diary");
    w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    await ok(w);
    const row = noteRow(w, diary.id);
    w.marfa.edit(row.id, { body: "Dear diary\n\nMore" });
    await ok(w);

    w.bridge.deleteOnPhone(diary.id);
    const locked = w.bridge.note(folder, "Diary", "Dear diary\n\nMore", {
      locked: true,
    });
    await ok(w);
    expect(w.marfa.byId(row.id).state).toBe("trashed");
    expect(problems(w)[`purge-refused:${row.id}`]).toBeDefined();

    const sent = w.bridge.writes().length;
    w.bridge.edit(locked.id, { locked: false });
    w.marfa.restore(row.id);
    await ok(w);
    await ok(w);

    expect(w.bridge.writes().slice(sent)).toEqual([]);
    expect(w.bridge.deleted.has(diary.id)).toBe(true);
    expect(
      [...w.bridge.notes.values()]
        .filter((one) => one.title === "Diary")
        .map((one) => one.id),
    ).toEqual([locked.id]);
    expect(w.marfa.byId(row.id)).toMatchObject({ state: "active" });
    expect(w.marfa.byId(row.id).properties["note_id"]).toBe(locked.id);
    expect(
      w.marfa.rows.filter(
        (one) =>
          one.type === noteType &&
          one.state === "active" &&
          one.properties["title"] === "Diary",
      ),
    ).toHaveLength(1);
  });

  it("restores nothing from Recently Deleted for a row restored after Notes unlocked the note while the row was in the bin", async () => {
    const folder = w.bridge.folder("Private");
    const diary = w.bridge.note(folder, "Diary", "Dear diary");
    w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    await ok(w);
    const row = noteRow(w, diary.id);
    w.marfa.edit(row.id, { body: "Dear diary\n\nMore" });
    await ok(w);

    w.bridge.deleteOnPhone(diary.id);
    const locked = w.bridge.note(folder, "Diary", "Dear diary\n\nMore", {
      locked: true,
    });
    await ok(w);
    expect(w.marfa.byId(row.id).state).toBe("trashed");

    w.bridge.edit(locked.id, { locked: false });
    await ok(w);
    const unlocked = noteRow(w, locked.id);
    expect(unlocked.id).not.toBe(row.id);

    const sent = w.bridge.writes().length;
    w.marfa.restore(row.id);
    await ok(w);
    expect(problems(w)[`declined:${row.id}`]).toContain(
      "Notes unlocked it under a new identifier while it was in the bin",
    );
    // A row that stays is archived as any note gone from Notes, with its text.
    expect(w.marfa.byId(row.id)).toMatchObject({ state: "archived" });
    w.marfa.transition(row.id, "active");
    await ok(w);
    await ok(w);

    expect(w.bridge.writes().slice(sent)).toEqual([]);
    expect(w.bridge.deleted.has(diary.id)).toBe(true);
    expect(
      [...w.bridge.notes.values()]
        .filter((one) => one.title === "Diary")
        .map((one) => one.id),
    ).toEqual([locked.id]);
    expect(w.marfa.byId(row.id)).toMatchObject({ state: "archived" });
    expect(w.marfa.byId(row.id).properties["body"]).toBe("Dear diary\n\nMore");
    expect(w.marfa.byId(unlocked.id)).toMatchObject({ state: "active" });
  });

  it("archives the row of a note deleted on the phone, and purges nothing, when the locked note of the same title is not new", async () => {
    const folder = w.bridge.folder("Private");
    const ledger = w.bridge.note(folder, "Ledger", "", { locked: true });
    const note = w.bridge.note(folder, "Ledger", "Money text");
    w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    w.bridge.note(folder, "Spare c", "Text");
    await ok(w);
    // The owner purges the locked note's row, so it stays out until it changes.
    const purged = noteRow(w, ledger.id).id;
    w.marfa.advance(86_400_000);
    w.marfa.trash(purged);
    w.marfa.purgeById(purged);
    await ok(w);
    expect(gone(ledger.id)).toBe(true);

    w.bridge.deleteOnPhone(note.id);
    await ok(w);
    const row = noteRow(w, note.id);
    expect(row.state).toBe("archived");
    expect(row.properties["body"]).toBe("Money text");
  });

  it("archives as usual, keeping the text, when two new locked notes share the title", async () => {
    const folder = w.bridge.folder("Private");
    const diary = w.bridge.note(folder, "Diary", "Dear diary");
    w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    await ok(w);
    w.bridge.deleteOnPhone(diary.id);
    lockedAnew(folder, "Diary");
    lockedAnew(folder, "Diary");
    await ok(w);
    const old = noteRow(w, diary.id);
    expect(old.state).toBe("archived");
    expect(old.properties["body"]).toBe("Dear diary");
  });

  it("archives as usual when two notes vanished that one new locked note could replace", async () => {
    const folder = w.bridge.folder("Private");
    const one = w.bridge.note(folder, "Diary", "First");
    const two = w.bridge.note(folder, "Diary", "Second");
    w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    w.bridge.note(folder, "Spare c", "Text");
    await ok(w);
    w.bridge.deleteOnPhone(one.id);
    w.bridge.deleteOnPhone(two.id);
    lockedAnew(folder, "Diary");
    await ok(w);
    expect(noteRow(w, one.id).properties["body"]).toBe("First");
    expect(noteRow(w, two.id).properties["body"]).toBe("Second");
    expect(noteRow(w, one.id).state).toBe("archived");
  });

  it("archives as usual when the locked note has another title, another folder, or was already held", async () => {
    const folder = w.bridge.folder("Private");
    const elsewhere = w.bridge.folder("Elsewhere");
    const gone = w.bridge.note(folder, "Diary", "Dear diary");
    const goneToo = w.bridge.note(folder, "Plans", "Plan text");
    const heldLocked = w.bridge.note(folder, "Ledger", "Money", {
      locked: true,
    });
    const goneThree = w.bridge.note(folder, "Ledger", "Money text");
    w.bridge.note(folder, "Spare a", "Text");
    w.bridge.note(folder, "Spare b", "Text");
    w.bridge.note(folder, "Spare c", "Text");
    await ok(w);
    expect(heldLocked.locked).toBe(true);
    w.bridge.deleteOnPhone(gone.id);
    w.bridge.deleteOnPhone(goneToo.id);
    w.bridge.deleteOnPhone(goneThree.id);
    lockedAnew(folder, "Diary entries");
    lockedAnew(elsewhere, "Plans");
    await ok(w);
    expect(noteRow(w, gone.id).properties["body"]).toBe("Dear diary");
    expect(noteRow(w, goneToo.id).properties["body"]).toBe("Plan text");
    expect(noteRow(w, goneThree.id).properties["body"]).toBe("Money text");
    expect(noteRow(w, goneThree.id).state).toBe("archived");
  });
});

describe("a note whose text the bridge cannot read", () => {
  it("keeps the body Marfa held, says so, and takes the text again once it reads", async () => {
    const folder = w.bridge.folder("Notes");
    const note = w.bridge.note(folder, "Plan", "First draft");
    await ok(w);

    w.bridge.edit(note.id, { title: "Plan v2", unreadable: ["body"] });
    await ok(w);
    expect(noteRow(w, note.id).properties).toMatchObject({
      title: "Plan v2",
      body: "First draft",
    });
    expect(problems(w)["body-unreadable"]).toContain("1 note has a body");

    w.bridge.edit(note.id, { body: "Second draft", unreadable: [] });
    await ok(w);
    expect(noteRow(w, note.id).properties["body"]).toBe("Second draft");
    expect(problems(w)["body-unreadable"]).toBeUndefined();
  });

  it("keeps the body of an archived note that returns with its text unreadable", async () => {
    const folder = w.bridge.folder("Notes");
    const note = w.bridge.note(folder, "Plan", "First draft");
    w.bridge.note(folder, "Other", "Text");
    await ok(w);

    w.bridge.deleteOnPhone(note.id);
    await ok(w);
    expect(noteRow(w, note.id).state).toBe("archived");

    w.bridge.notes.set(note.id, { ...note, unreadable: ["body"] });
    await ok(w);
    expect(noteRow(w, note.id).state).toBe("active");
    expect(noteRow(w, note.id).properties["body"]).toBe("First draft");
    expect(problems(w)["body-unreadable"]).toContain("1 note has a body");
  });

  it("keeps a templated body, and takes the rest of the note", async () => {
    w.marfa.mapping.version = 1;
    w.marfa.mapping.kinds["note"] = {
      enabled: true,
      target_type: "core.note",
      tier: "feed",
      fields: {
        title: { from: "title" },
        body: { template: "{{ body }} (note)" },
      },
    };
    w.marfa.saveMapping();
    const folder = w.bridge.folder("Notes");
    const note = w.bridge.note(folder, "Plan", "First draft");
    await ok(w);
    const row = () => {
      const found = w.marfa.rows.find((one) => one.type === "core.note");
      if (found === undefined) throw new Error("no note");
      return found;
    };

    w.bridge.edit(note.id, { title: "Plan v2", unreadable: ["body"] });
    await ok(w);
    await ok(w);
    expect(row().properties).toMatchObject({
      title: "Plan v2",
      body: "First draft (note)",
    });

    w.bridge.edit(note.id, { body: "Second draft", unreadable: [] });
    await ok(w);
    expect(row().properties["body"]).toBe("Second draft (note)");
  });

  it("has no body to keep when Marfa never held one, and does not blank the rest", async () => {
    const folder = w.bridge.folder("Notes");
    const note = w.bridge.note(folder, "New", "Text", {
      unreadable: ["body"],
      tags: ["a"],
    });
    await ok(w);
    const row = noteRow(w, note.id);
    expect(row.properties["body"]).toBeUndefined();
    expect(row.properties["title"]).toBe("New");
    expect(tagsOf(w, row.id)).toEqual(["a"]);
  });
});

describe("a note whose attachments the bridge cannot read", () => {
  it("keeps its files, and archives one only once the bridge reads the note's files and one is gone", async () => {
    const folder = w.bridge.folder("Notes");
    const note = w.bridge.note(folder, "Holiday", "Photos");
    const one = w.bridge.attach(note, "one.png", Buffer.from("1"), "image/png");
    const two = w.bridge.attach(note, "two.png", Buffer.from("2"), "image/png");
    await ok(w);

    w.bridge.edit(note.id, { unreadable: ["attachments"] });
    await ok(w);
    expect(fileRow(w, one.id).state).toBe("active");
    expect(fileRow(w, two.id).state).toBe("active");
    expect(problems(w)["attachments-unreadable"]).toContain(
      "1 note has an attachment",
    );

    w.bridge.edit(note.id, { unreadable: [] });
    w.bridge.attachments.delete(two.id);
    await ok(w);
    expect(fileRow(w, one.id).state).toBe("active");
    expect(fileRow(w, two.id).state).toBe("archived");
    expect(problems(w)["attachments-unreadable"]).toBeUndefined();
  });
});

describe("a note gone from the library", () => {
  it("is archived with its files, and comes back active when Notes serves it again", async () => {
    const folder = w.bridge.folder("Notes");
    const gone = w.bridge.note(folder, "Gone", "Soon");
    const file = w.bridge.attach(gone, "a.txt", Buffer.from("a"), "text/plain");
    const stays = w.bridge.note(folder, "Stays", "Here");
    // Another file stays, since a batch that takes every file is held.
    w.bridge.attach(stays, "b.txt", Buffer.from("b"), "text/plain");
    await ok(w);

    w.bridge.deleteOnPhone(gone.id);
    await ok(w);
    expect(noteRow(w, gone.id).state).toBe("archived");
    expect(fileRow(w, file.id).state).toBe("archived");

    w.bridge.notes.set(gone.id, gone);
    w.bridge.attachments.set(file.id, file);
    await ok(w);
    expect(noteRow(w, gone.id).state).toBe("active");
    expect(fileRow(w, file.id).state).toBe("active");
  });

  it("is never taken for gone while the bridge cannot answer", async () => {
    const folder = w.bridge.folder("Notes");
    const note = w.bridge.note(folder, "Kept", "Text");
    await ok(w);
    for (const reason of ["full_disk_access", "store_shape", "no_account"]) {
      w.bridge.unavailable = reason;
      expect(await w.once()).not.toBe(0);
      expect(noteRow(w, note.id).state).toBe("active");
      expect(folderRow(w, folder.id).state).toBe("active");
    }
  });

  it("holds a large batch of archives until the owner confirms it", async () => {
    const folder = w.bridge.folder("Notes");
    const all = Array.from({ length: 30 }, (_, at) =>
      w.bridge.note(folder, `Note ${String(at)}`, "Text"),
    );
    await ok(w);
    for (const one of all.slice(0, 25)) w.bridge.deleteOnPhone(one.id);
    await ok(w);
    expect(noteRow(w, all[0]?.id ?? "").state).toBe("active");
    const held = problems(w)["archives-held"] ?? "";
    const value = /apple_notes_confirm_archives=(\S+) for one run/.exec(
      held,
    )?.[1];
    expect(value, held).toBeDefined();
    await ok(w, { apple_notes_confirm_archives: value });
    expect(noteRow(w, all[0]?.id ?? "").state).toBe("archived");
    expect(noteRow(w, all[29]?.id ?? "").state).toBe("active");
  });

  it("archives no note that is back while an edit of it is not finished", async () => {
    const folder = w.bridge.folder("Notes");
    const all = Array.from({ length: 30 }, (_, at) =>
      w.bridge.note(folder, `Note ${String(at)}`, "Text"),
    );
    await ok(w);
    for (const one of all.slice(0, 25)) w.bridge.deleteOnPhone(one.id);
    await ok(w);
    for (const one of all) w.bridge.notes.set(one.id, one);
    const id = all[0]?.id ?? "";
    w.memory.unfinished.set(id, {
      wanted: "Text",
      agreed: "Before",
      steps: [],
      landed: 0,
      body: "Text",
      unsure: false,
    });
    await ok(w);
    expect(noteRow(w, id).state).toBe("active");
    expect(problems(w)["archives-held"]).toBeUndefined();
  });
});

describe("the bridge not answering", () => {
  it("waits out a busy answer and reads the library again", async () => {
    const folder = w.bridge.folder("Notes");
    const note = w.bridge.note(folder, "Busy", "Text");
    w.bridge.busyReads = 1;
    // The connector asks the wall clock for the deadline, the kit's wait counts the harness's.
    vi.setSystemTime(w.harness.clock.now());
    try {
      const running = w.once();
      await w.harness.clock.sleeping(20_000);
      await w.harness.clock.wake(20_000);
      expect(await running, JSON.stringify(w.harness.lastRun())).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(w.bridge.libraryReads).toBe(1);
    expect(noteRow(w, note.id).properties["body"]).toBe("Text");
  });

  it("reads three times when every snapshot expires, then fails and archives nothing", async () => {
    const folder = w.bridge.folder("Notes");
    const all = Array.from({ length: 6 }, (_, at) =>
      w.bridge.note(folder, `Note ${String(at)}`, "Text"),
    );
    await ok(w);
    const before = JSON.stringify(w.marfa.rows);
    w.bridge.deleteOnPhone(all[0]?.id ?? "");
    w.bridge.pageSize = 2;
    w.bridge.expireEveryPage = true;
    w.bridge.libraryReads = 0;
    expect(await w.once()).not.toBe(0);
    expect(w.bridge.libraryReads).toBe(3);
    expect(JSON.stringify(w.marfa.rows)).toBe(before);
  });

  for (const [what, fail] of [
    [
      "unreachable",
      async (world: World) => {
        await world.bridge.close();
      },
    ],
    [
      "not the bridge",
      (world: World) => {
        world.bridge.impostor = true;
      },
    ],
  ] as const) {
    it(`fails the run and archives nothing when it is ${what}`, async () => {
      const folder = w.bridge.folder("Notes");
      const note = w.bridge.note(folder, "Kept", "Text");
      await ok(w);
      await fail(w);
      expect(await w.once()).not.toBe(0);
      expect(noteRow(w, note.id).state).toBe("active");
    });
  }
});

describe("the accounts", () => {
  it("reads nothing when the accounts change, until the owner confirms", async () => {
    const other = w.bridge.account("Work");
    const theirs = w.bridge.folder("Work notes", { account: other.id });
    const one = w.bridge.note(theirs, "At work", "Text");
    const home = w.bridge.folder("Home");
    w.bridge.note(home, "At home", "Text");
    await ok(w);
    other.active = false;
    expect(await w.once()).toBe(4);
    expect(noteRow(w, one.id).state).toBe("active");
    const value = /apple_notes_confirm_accounts=(\S+) for one run/.exec(
      w.harness.lastRun().error ?? "",
    )?.[1];
    expect(value).toBeDefined();
    await ok(w, { apple_notes_confirm_accounts: value });
    expect(noteRow(w, one.id).state).toBe("archived");
    expect(folderRow(w, theirs.id).state).toBe("archived");
  });
});

describe("what a person changes in Marfa while Notes is kept read only", () => {
  it("is put back from Notes, and nothing is sent to the bridge", async () => {
    const folder = w.bridge.folder("Notes");
    const note = w.bridge.note(folder, "Mine", "Original", {
      tags: ["baking"],
    });
    await ok(w);
    const row = noteRow(w, note.id);
    w.marfa.edit(row.id, { body: "Edited in Marfa", title: "Retitled" });
    w.marfa.setTags(row.id, ["added"]);
    await ok(w, { apple_notes_read_only: true });
    expect(noteRow(w, note.id).properties).toMatchObject({
      title: "Mine",
      body: "Original",
    });
    // A tag a person added stays, and one the vendor holds comes back.
    expect(tagsOf(w, row.id)).toEqual(["added", "baking"]);
    expect(w.bridge.requests.every((one) => one.method === "GET")).toBe(true);
  });
});

describe.each([
  { lock: "under its own identifier", anew: false },
  { lock: "under a new identifier", anew: true },
])(
  "an edit kept from a note Notes locks $lock, on a row put in the bin and restored",
  ({ anew }) => {
    const copies = () =>
      w.marfa.rows.filter((one) =>
        (w.marfa.tags.get(one.id) ?? []).includes("conflicted-copy"),
      );

    // Locks the note, and answers the note Notes holds locked.
    const lock = (id: string) => {
      if (!anew) return w.bridge.edit(id, { locked: true });
      const note = w.bridge.notes.get(id);
      if (note === undefined) throw new Error(`no note ${id}`);
      const folder = w.bridge.folders.get(note.folder);
      if (folder === undefined) throw new Error(`no folder ${note.folder}`);
      w.bridge.deleteOnPhone(id);
      return w.bridge.note(folder, note.title, note.body, { locked: true });
    };

    // The connector's clock past the quiet time after the row's last edit,
    // which the unlock's own write to the row starts again.
    const quietOver = (id: string) => {
      w.clock.at = Date.parse(w.marfa.byId(id).updated_at) + 10 * quietMs;
    };

    const synced = async () => {
      const folder = w.bridge.folder("Private");
      const diary = w.bridge.note(folder, "Diary", "Dear diary");
      w.bridge.note(folder, "Spare a", "Text");
      w.bridge.note(folder, "Spare b", "Text");
      await ok(w);
      return { diary, row: noteRow(w, diary.id) };
    };

    // An edit made in Marfa and not yet sent when Notes locks the note.
    const unsent = async () => {
      const { diary, row } = await synced();
      w.marfa.edit(row.id, { body: "Dear diary\n\nThe edit" });
      w.clock.at = Date.parse(w.marfa.byId(row.id).updated_at) + 10_000;
      await ok(w);
      expect(w.bridge.notes.get(diary.id)?.body).toBe("Dear diary");
      const locked = lock(diary.id);
      await ok(w);
      expect(w.marfa.byId(row.id).state).toBe("trashed");
      w.marfa.restore(row.id);
      await ok(w);
      return { locked, row, edit: "Dear diary\n\nThe edit" };
    };

    // An edit made while the note is locked, then the row put in the bin and restored.
    const whileLocked = async () => {
      const { diary, row } = await synced();
      w.marfa.edit(row.id, { body: "Dear diary\n\nSent" });
      await ok(w);
      expect(w.bridge.notes.get(diary.id)?.body).toBe("Dear diary\n\nSent");
      const locked = lock(diary.id);
      await ok(w);
      w.marfa.restore(row.id);
      await ok(w);
      const edit = "Dear diary\n\nSent\n\nThe edit";
      w.marfa.edit(row.id, { body: edit });
      await ok(w);
      w.marfa.trash(row.id);
      await ok(w);
      w.marfa.restore(row.id);
      await ok(w);
      return { locked, row, edit };
    };

    describe.each([
      { made: "before the lock and not yet sent", setup: unsent },
      { made: "while locked", setup: whileLocked },
    ])("made $made", ({ setup }) => {
      it("is sent to Notes when Notes unlocks the note with its text as it was", async () => {
        const { locked, row, edit } = await setup();
        expect(w.marfa.byId(row.id).properties["body"]).toBe(edit);
        expect(problems(w)).toEqual({});

        // Notes takes a write to a note it made only once the note settles.
        w.harness.clock.advance(3 * 60_000);
        quietOver(row.id);
        w.bridge.edit(locked.id, { locked: false });
        await ok(w);
        await ok(w);

        expect(w.bridge.notes.get(locked.id)?.body).toBe(edit);
        expect(w.marfa.byId(row.id).properties).toMatchObject({
          note_id: locked.id,
          body: edit,
        });
        expect(copies()).toEqual([]);
        expect(problems(w)).toEqual({});
      });

      it("is kept as one conflicted copy when Notes unlocks the note with other text", async () => {
        const { locked, row, edit } = await setup();

        quietOver(row.id);
        w.harness.clock.advance(60_000);
        w.bridge.edit(locked.id, { locked: false, body: "Dear diary, open" });
        await ok(w);
        await ok(w);

        expect(w.marfa.byId(row.id).properties).toMatchObject({
          note_id: locked.id,
          body: "Dear diary, open",
        });
        expect(copies().map((one) => one.properties["body"])).toEqual([edit]);
        expect(w.bridge.notes.get(locked.id)?.body).toBe("Dear diary, open");
      });
    });
  },
);

it("reads only from the bridge's own port, whatever port a stored setting names", async () => {
  w.bridge.note(w.bridge.folder("Recipes"), "Crust", "Cold butter.");
  const relay = await new BridgeRelay(w.bridge.port).start();
  try {
    await ok(w, { apple_bridge_port: relay.port });
    expect(relay.answers).toEqual([]);
    // The relay would have been taken for the bridge.
    process.env[portVariable] = String(relay.port);
    await ok(w);
    expect(relay.answers).not.toEqual([]);
  } finally {
    await relay.close();
  }
});
