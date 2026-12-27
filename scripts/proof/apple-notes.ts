import { createClient, type MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  edit,
  hostMintedKey,
  item,
  moved,
  purge,
  registration,
  restore,
  rowsOf,
  setTags,
  tagsOf,
  trash,
  type Item,
} from "./connector.js";
import { AppleNotesStub } from "./apple-notes-stub.js";
import { stubKey } from "./apple-bridge-stub.js";

const noteType = "apple.notes.note";
const folderType = "apple.notes.folder";
const fileType = "apple.notes.file";
const source = "apple-notes";

export async function proveAppleNotes(
  marfa: MarfaClient,
  url: string,
): Promise<void> {
  const bridge = await new AppleNotesStub().start();
  try {
    const key = await hostMintedKey(url, "apple-notes");
    const own = createClient({ baseUrl: url, credential: key.key });
    const runner = new ConnectorUnderProof("apple-notes", url, key.key, {
      apple_bridge_key: stubKey,
      MARFA_APPLE_BRIDGE_PORT: bridge.port,
    });
    const once = async (): Promise<void> => {
      const { code, output } = await runner.once();
      if (code !== 0)
        throw new Error(`the run exited ${String(code)}: ${output}`);
    };
    const notes = (): Promise<Map<string, Item>> =>
      rowsOf(marfa, noteType, source);
    const folders = (): Promise<Map<string, Item>> =>
      rowsOf(marfa, folderType, source);
    const files = (): Promise<Map<string, Item>> =>
      rowsOf(marfa, fileType, source);
    const must = <T>(value: T | undefined, what: string): T => {
      if (value === undefined) throw new Error(`no ${what}`);
      return value;
    };
    const targets = async (from: Item, type: string): Promise<string[]> => {
      const { data, error } = await marfa.GET("/items/{id}/edges", {
        params: { path: { id: from.id }, query: { edge_type: type } },
      });
      if (data === undefined)
        throw new Error(`the edges were refused: ${JSON.stringify(error)}`);
      return data.data
        .filter((edge) => edge.from_id === from.id)
        .map((edge) => edge.to_id);
    };
    const connect = async (
      from: Item,
      to: Item,
      type: string,
    ): Promise<void> => {
      const { error, response } = await marfa.POST("/edges", {
        body: { from_id: from.id, to_id: to.id, edge_type: type },
      });
      if (!response.ok)
        throw new Error(`the edge was refused: ${JSON.stringify(error)}`);
    };
    const unlink = async (from: Item, type: string): Promise<void> => {
      const { data, error } = await marfa.GET("/items/{id}/edges", {
        params: { path: { id: from.id }, query: { edge_type: type } },
      });
      if (data === undefined)
        throw new Error(`the edges were refused: ${JSON.stringify(error)}`);
      for (const edge of data.data.filter((one) => one.from_id === from.id)) {
        const { response } = await marfa.DELETE("/edges/{id}", {
          params: { path: { id: edge.id } },
        });
        if (!response.ok) throw new Error("the edge was not removed");
      }
    };
    const gone = async (item: Item, what: string): Promise<void> => {
      const { response } = await marfa.GET("/items/{id}", {
        params: { path: { id: item.id }, query: { state: "any" } },
      });
      if (response.status !== 404)
        throw new Error(`${what} answers ${String(response.status)}`);
    };
    const bytesOf = async (item: Item): Promise<Buffer> => {
      const result = await marfa.GET("/blobs/{hash}", {
        params: { path: { hash: String(item.properties["blob_ref"]) } },
        parseAs: "arrayBuffer",
      });
      if (result.data === undefined)
        throw new Error(`no blob: ${JSON.stringify(result.error)}`);
      return Buffer.from(result.data);
    };

    bridge.account("iCloud");
    const recipes = bridge.folder("Recipes");
    const baking = bridge.folder("Baking", { parent: recipes.id });
    const shared = bridge.folder("Family", { shared: true });
    const bread = bridge.note(
      baking,
      "Sourdough",
      "Feed the starter.\n\n- 500 g flour\n- 350 g water",
      { pinned: true, tags: ["baking", "weekend"] },
    );
    const cake = bridge.note(baking, "Lemon cake", "See [[Sourdough]].", {
      links: [bread.id],
    });
    const plans = bridge.note(shared, "Holiday plans", "Book the ferry.");
    const secret = bridge.note(recipes, "Secret recipe", "Hidden", {
      locked: true,
    });
    const photo = Buffer.from("not really a photo, but some bytes");
    const scan = bridge.attach(bread, "starter.jpg", photo, "image/jpeg");
    for (let at = 0; at < 20; at += 1)
      bridge.note(recipes, `Scrap ${String(at)}`, `Scrap body ${String(at)}`);

    await check(
      "apple-notes: the first run reads every folder, note and file, with the title, body, tags, pin, folder, links, nesting, the locked note by title only and the file's bytes",
      async () => {
        await once();
        const rows = await notes();
        const folderRows = await folders();
        const fileRows = await files();
        const breadRow = must(rows.get(`note:${bread.id}`), "the sourdough");
        const cakeRow = must(rows.get(`note:${cake.id}`), "the cake");
        const secretRow = must(rows.get(`note:${secret.id}`), "the secret");
        const bakingRow = must(folderRows.get(`folder:${baking.id}`), "Baking");
        const recipesRow = must(
          folderRows.get(`folder:${recipes.id}`),
          "Recipes",
        );
        const fileRow = must(fileRows.get(`file:${scan.id}`), "the scan");
        const problems: string[] = [];
        const expect = (what: string, got: unknown, want: unknown): void => {
          if (JSON.stringify(got) !== JSON.stringify(want))
            problems.push(
              `${what} is ${JSON.stringify(got)}, not ${JSON.stringify(want)}`,
            );
        };
        expect("the title", breadRow.properties["title"], "Sourdough");
        expect(
          "the body",
          breadRow.properties["body"],
          "Feed the starter.\n\n- 500 g flour\n- 350 g water",
        );
        expect("the tags", await tagsOf(marfa, breadRow.id), [
          "baking",
          "favorite",
          "weekend",
        ]);
        expect("the folder", await targets(breadRow, "in-collection"), [
          bakingRow.id,
        ]);
        expect("the link", await targets(cakeRow, "references"), [breadRow.id]);
        expect("the nesting", await targets(recipesRow, "parent-of"), [
          bakingRow.id,
        ]);
        expect(
          "the locked title",
          secretRow.properties["title"],
          "Secret recipe",
        );
        expect("the locked body", secretRow.properties["body"] ?? null, null);
        expect("the locked flag", secretRow.properties["locked"], true);
        expect(
          "the locked mark",
          secretRow.read_only_reason,
          "The note is locked in Notes.",
        );
        expect("the file's note", await targets(fileRow, "attached-to"), [
          breadRow.id,
        ]);
        if (!(await bytesOf(fileRow)).equals(photo))
          problems.push("the file's bytes differ");
        expect(
          "the file's type",
          fileRow.properties["mime_type"],
          "image/jpeg",
        );
        expect(
          "the dates",
          [
            breadRow.properties["apple_notes_created_at"],
            breadRow.properties["apple_notes_updated_at"],
          ],
          [bread.created, bread.modified],
        );
        expect("the notes", rows.size, 24);
        if (problems.length > 0) throw new Error(problems.join("; "));
        return `${String(rows.size)} notes, ${String(folderRows.size)} folders and ${String(fileRows.size)} file read`;
      },
    );

    await check(
      "apple-notes: a second run with nothing new moves no row",
      async () => {
        const before = { notes: await notes(), files: await files() };
        await once();
        const changed = [
          ...moved(before.notes, await notes()),
          ...moved(before.files, await files()),
        ];
        if (changed.length > 0) throw new Error(`moved ${changed.join(", ")}`);
        return "no row moved";
      },
    );

    await check(
      "apple-notes: a note edited in Notes changes its title and body on the same row",
      async () => {
        const row = must(
          (await notes()).get(`note:${plans.id}`),
          "the holiday plans",
        );
        bridge.edit(plans.id, {
          title: "Holiday plans 2031",
          body: "Book the ferry.\n\nPack.",
        });
        await once();
        const after = must(
          (await notes()).get(`note:${plans.id}`),
          "the holiday plans",
        );
        if (
          after.id !== row.id ||
          after.properties["title"] !== "Holiday plans 2031" ||
          after.properties["body"] !== "Book the ferry.\n\nPack."
        )
          throw new Error(
            `the row holds ${JSON.stringify(after.properties["title"])} and ${JSON.stringify(after.properties["body"])}`,
          );
        return "the same row holds the new title and body";
      },
    );

    await check(
      "apple-notes: a body the bridge cannot read keeps the last body, and a note that cannot list its files keeps its file",
      async () => {
        bridge.edit(bread.id, { unreadable: ["body", "attachments"] });
        await once();
        const rows = await notes();
        const row = must(rows.get(`note:${bread.id}`), "the sourdough");
        const file = must((await files()).get(`file:${scan.id}`), "the scan");
        if (
          row.properties["body"] !==
            "Feed the starter.\n\n- 500 g flour\n- 350 g water" ||
          file.state !== "active"
        )
          throw new Error(
            `the body is ${JSON.stringify(row.properties["body"])} and the file ${file.state}`,
          );
        bridge.edit(bread.id, { unreadable: [] });
        await once();
        return "the body and the file stayed";
      },
    );

    await check(
      "apple-notes: a note deleted in Notes is archived, and one that returns comes back active",
      async () => {
        const row = must((await notes()).get(`note:${cake.id}`), "the cake");
        const removed = { ...cake };
        bridge.deleteOnPhone(cake.id);
        await once();
        const gone = must((await notes()).get(`note:${cake.id}`), "the cake");
        bridge.notes.set(cake.id, removed);
        await once();
        const back = must((await notes()).get(`note:${cake.id}`), "the cake");
        if (
          gone.state !== "archived" ||
          back.state !== "active" ||
          back.id !== row.id
        )
          throw new Error(
            `gone ${gone.state}, back ${back.state}, same row ${String(back.id === row.id)}`,
          );
        return "archived while gone, and the same row active again";
      },
    );

    await check(
      "apple-notes: a note that Notes locks under a new identifier has its row purged with its file, and the locked note comes in at the next run",
      async () => {
        const diary = bridge.note(recipes, "Diary", "Dear diary", {
          tags: ["private"],
        });
        const page = bridge.attach(diary, "page.jpg", photo, "image/jpeg");
        await once();
        const before = must(
          (await notes()).get(`note:${diary.id}`),
          "the diary",
        );
        const file = must(
          (await files()).get(`file:${page.id}`),
          "the diary's file",
        );
        if (before.properties["body"] !== "Dear diary")
          throw new Error("the diary was not read");
        bridge.deleteOnPhone(diary.id);
        const locked = bridge.note(recipes, "Diary", "", { locked: true });
        await once();
        const after = await notes();
        if (after.has(`note:${diary.id}`) || after.has(`note:${locked.id}`))
          throw new Error(
            `the old row is ${String(after.get(`note:${diary.id}`)?.state)}, the locked one ${String(after.get(`note:${locked.id}`)?.state)}`,
          );
        await gone(before, "the old row");
        await gone(file, "the file's row");
        await once();
        const now = must(
          (await notes()).get(`note:${locked.id}`),
          "the locked diary",
        );
        if (
          now.state !== "active" ||
          now.properties["locked"] !== true ||
          now.properties["body"] !== undefined ||
          now.read_only_reason !== "The note is locked in Notes."
        )
          throw new Error(
            `the locked row is ${now.state}, marked ${JSON.stringify(now.read_only_reason)}`,
          );
        return "the old row and its file are purged, and the locked note is active and read only at the next run";
      },
    );

    await check(
      "apple-notes: a note that Notes locks in place has its row purged with its file, and comes back at the next run as a new row with its title only",
      async () => {
        const letters = bridge.note(recipes, "Letters", "Dear Ann", {
          tags: ["private"],
        });
        const page = bridge.attach(letters, "letter.jpg", photo, "image/jpeg");
        await once();
        const before = must(
          (await notes()).get(`note:${letters.id}`),
          "the letters",
        );
        const file = must(
          (await files()).get(`file:${page.id}`),
          "the letter's file",
        );
        if (before.properties["body"] !== "Dear Ann")
          throw new Error("the letters were not read");
        bridge.edit(letters.id, { locked: true });
        await once();
        await gone(before, "the unlocked row");
        await gone(file, "the file's row");
        if ((await notes()).has(`note:${letters.id}`))
          throw new Error("the locked note came in with its old row purging");
        await once();
        const now = must(
          (await notes()).get(`note:${letters.id}`),
          "the locked letters",
        );
        if (
          now.id === before.id ||
          now.state !== "active" ||
          now.properties["locked"] !== true ||
          now.properties["body"] !== undefined ||
          now.read_only_reason !== "The note is locked in Notes."
        )
          throw new Error(
            `the locked row is ${now.state}, holds ${JSON.stringify(now.properties["body"])}, marked ${JSON.stringify(now.read_only_reason)}`,
          );
        return "the row and its file are purged, and a new read-only row holds the title";
      },
    );

    await check(
      "apple-notes: the row of a note locked under a new identifier that a person changed in Marfa stays in the bin, said once, until the owner purges it, and the locked note comes in after",
      async () => {
        const journal = bridge.note(recipes, "Journal", "Day one", {
          tags: ["private"],
        });
        await once();
        const row = must(
          (await notes()).get(`note:${journal.id}`),
          "the journal",
        );
        await setTags(marfa, row.id, ["private", "kept"]);
        await once();
        bridge.deleteOnPhone(journal.id);
        const locked = bridge.note(recipes, "Journal", "", { locked: true });
        await once();
        const binned = must(
          (await notes()).get(`note:${journal.id}`),
          "the binned journal",
        );
        const refused = (await registration(own, key.id)).problems[
          `purge-refused:${row.id}`
        ];
        if (binned.state !== "trashed" || refused === undefined)
          throw new Error(
            `the row is ${binned.state}, and the run raised ${JSON.stringify(refused)}`,
          );
        await once();
        const again = (await registration(own, key.id)).problems;
        if (
          (await notes()).get(`note:${journal.id}`)?.state !== "trashed" ||
          (await notes()).has(`note:${locked.id}`) ||
          Object.keys(again).some((one) => one.endsWith(row.id))
        )
          throw new Error(`the run after raised ${JSON.stringify(again)}`);
        await purge(marfa, row.id);
        await once();
        const after = (await registration(own, key.id)).problems;
        const now = (await notes()).get(`note:${locked.id}`);
        if (
          (await notes()).has(`note:${journal.id}`) ||
          after[`purge-refused:${row.id}`] !== undefined ||
          now?.properties["locked"] !== true
        )
          throw new Error(
            `the run still raised ${JSON.stringify(after)}, and the locked note is ${String(now?.state)}`,
          );
        return `in the bin with ${JSON.stringify(refused)} at one run only, gone once the owner purges it, and the locked note comes in`;
      },
    );

    await check(
      "apple-notes: a row that the owner restores from the bin after its note was locked under a new identifier keeps its text and an edit to it, nothing of it goes to Notes, and the locked note stays out",
      async () => {
        const log = bridge.note(recipes, "Log", "Day one", {
          tags: ["private"],
        });
        await once();
        const row = must((await notes()).get(`note:${log.id}`), "the log");
        await setTags(marfa, row.id, ["private", "kept"]);
        await once();
        bridge.deleteOnPhone(log.id);
        const locked = bridge.note(recipes, "Log", "", { locked: true });
        await once();
        const binned = must(
          (await notes()).get(`note:${log.id}`),
          "the binned log",
        );
        if (binned.state !== "trashed")
          throw new Error(`the row is ${binned.state}, not in the bin`);
        const sent = bridge.writes().length;
        await restore(marfa, row.id);
        await once();
        await once();
        const after = must(
          (await notes()).get(`note:${log.id}`),
          "the restored log",
        );
        const problems = (await registration(own, key.id)).problems;
        const raised = Object.keys(problems).filter((one) =>
          one.endsWith(row.id),
        );
        if (
          after.state !== "active" ||
          after.properties["body"] !== binned.properties["body"] ||
          !String(after.properties["body"]).startsWith("Day one") ||
          bridge.writes().length !== sent ||
          bridge.notes.has(log.id) ||
          raised.length > 0 ||
          (await notes()).has(`note:${locked.id}`)
        )
          throw new Error(
            `the row is ${after.state} with ${JSON.stringify(after.properties["body"])}, ${String(bridge.writes().length - sent)} writes, and the run raised ${JSON.stringify(raised)}`,
          );
        await edit(marfa, after, { body: "Day one\n\nDay two" });
        await once();
        await once();
        const edited = must(
          (await notes()).get(`note:${log.id}`),
          "the edited log",
        );
        const later = Object.keys(
          (await registration(own, key.id)).problems,
        ).filter((one) => one.endsWith(row.id));
        if (
          edited.state !== "active" ||
          edited.properties["body"] !== "Day one\n\nDay two" ||
          bridge.writes().length !== sent ||
          later.length > 0 ||
          (await notes()).has(`note:${locked.id}`)
        )
          throw new Error(
            `after the edit the row is ${edited.state} with ${JSON.stringify(edited.properties["body"])}, ${String(bridge.writes().length - sent)} writes, and the run raised ${JSON.stringify(later)}`,
          );
        return "the restored row is active with its text and the edit, no write reached Notes, and the locked note stays out";
      },
    );

    await check(
      "apple-notes: a note locked in place whose row a person changed goes to the bin, said once; restored, it keeps its text and an edit to it, nothing of it goes to Notes, and the locked note stays out",
      async () => {
        const memo = bridge.note(recipes, "Memo", "Call Ann", {
          tags: ["private"],
        });
        await once();
        const row = must((await notes()).get(`note:${memo.id}`), "the memo");
        await setTags(marfa, row.id, ["private", "kept"]);
        await once();
        bridge.edit(memo.id, { locked: true });
        await once();
        const binned = must(
          (await notes()).get(`note:${memo.id}`),
          "the binned memo",
        );
        const refused = (await registration(own, key.id)).problems[
          `purge-refused:${row.id}`
        ];
        if (binned.state !== "trashed" || refused === undefined)
          throw new Error(
            `the row is ${binned.state}, and the run raised ${JSON.stringify(refused)}`,
          );
        await once();
        const sent = bridge.writes().length;
        await restore(marfa, row.id);
        await once();
        const restored = must(
          (await notes()).get(`note:${memo.id}`),
          "the restored memo",
        );
        await edit(marfa, restored, { body: "Call Ann\n\nAnd Bo" });
        await once();
        await once();
        const after = await item(marfa, row.id);
        const raised = Object.keys(
          (await registration(own, key.id)).problems,
        ).filter((one) => one.endsWith(row.id));
        const under = [...(await notes()).values()].filter(
          (one) => one.properties["note_id"] === memo.id,
        );
        if (
          after.state !== "active" ||
          after.properties["body"] !== "Call Ann\n\nAnd Bo" ||
          bridge.writes().length !== sent ||
          bridge.notes.get(memo.id)?.locked !== true ||
          raised.length > 0 ||
          under.length !== 1
        )
          throw new Error(
            `the row is ${after.state} with ${JSON.stringify(after.properties["body"])}, ${String(bridge.writes().length - sent)} writes, ${String(under.length)} rows under the note, and the run raised ${JSON.stringify(raised)}`,
          );
        return "in the bin once, then active with the person's text and edit, no write to Notes, and one row under the note";
      },
    );

    await check(
      "apple-notes: a note purged when Notes locked it in place comes back with its text and its file once Notes unlocks it",
      async () => {
        const cards = bridge.note(recipes, "Postcards", "From Rome", {
          tags: ["private"],
        });
        const card = bridge.attach(cards, "rome.jpg", photo, "image/jpeg");
        await once();
        const before = must(
          (await notes()).get(`note:${cards.id}`),
          "the postcards",
        );
        const file = must(
          (await files()).get(`file:${card.id}`),
          "the postcard's file",
        );
        bridge.edit(cards.id, { locked: true });
        await once();
        await gone(before, "the unlocked row");
        await gone(file, "the file's row");
        await once();
        const locked = must(
          (await notes()).get(`note:${cards.id}`),
          "the locked postcards",
        );
        bridge.edit(cards.id, { locked: false, body: "From Rome and Oslo" });
        await once();
        const open = must(
          (await notes()).get(`note:${cards.id}`),
          "the unlocked postcards",
        );
        const back = must(
          (await files()).get(`file:${card.id}`),
          "the postcard's file back",
        );
        if (
          open.id !== locked.id ||
          open.state !== "active" ||
          open.properties["body"] !== "From Rome and Oslo" ||
          open.properties["locked"] !== false ||
          back.state !== "active" ||
          back.id === file.id ||
          JSON.stringify(await targets(back, "attached-to")) !==
            JSON.stringify([open.id]) ||
          !(await bytesOf(back)).equals(photo)
        )
          throw new Error(
            `the note is ${open.state} with ${JSON.stringify(open.properties["body"])}, the file ${back.state}`,
          );
        return "the locked row takes the text again, and the file is a new row attached to it with its bytes";
      },
    );

    await check(
      "apple-notes: tags, the pin and the folder set in Marfa reach Notes one write each, and the runs after send nothing more",
      async () => {
        const scrap = must(
          [...bridge.notes.values()].find((one) => one.title === "Scrap 0"),
          "the scrap",
        );
        const row = must((await notes()).get(`note:${scrap.id}`), "the scrap");
        const bakingRow = must(
          (await folders()).get(`folder:${baking.id}`),
          "Baking",
        );
        await setTags(marfa, row.id, ["favorite", "bread"]);
        await unlink(row, "in-collection");
        await connect(row, bakingRow, "in-collection");
        const sent = bridge.writes().length;
        await once();
        await once();
        await once();
        const routes = bridge
          .writes()
          .slice(sent)
          .map((one) => one.target.split("/").pop())
          .sort();
        const held = bridge.notes.get(scrap.id);
        if (
          JSON.stringify(routes) !== JSON.stringify(["move", "pin", "tags"]) ||
          held?.pinned !== true ||
          held.folder !== baking.id ||
          JSON.stringify(held.tags) !== JSON.stringify(["bread"])
        )
          throw new Error(
            `the writes were ${JSON.stringify(routes)}, and Notes holds ${JSON.stringify(held)}`,
          );
        return "one tag, one pin and one move, and nothing after";
      },
    );

    await check(
      "apple-notes: an edit to a note in a shared folder is put back with a copy kept, and the bridge is not asked",
      async () => {
        const row = must(
          (await notes()).get(`note:${plans.id}`),
          "the holiday plans",
        );
        const sent = bridge.writes().length;
        await edit(marfa, row, { title: "Our holiday" });
        await once();
        const after = must(
          (await notes()).get(`note:${plans.id}`),
          "the holiday plans",
        );
        const { data } = await marfa.GET("/items", {
          params: { query: { type: noteType, tags: "conflicted-copy" } },
        });
        const copies = (data?.data ?? [])
          .map((row) => ("item" in row ? row.item : row))
          .filter((one) => one.properties["title"] === "Our holiday");
        if (
          bridge.writes().length !== sent ||
          after.properties["title"] !== "Holiday plans 2031" ||
          after.read_only_reason !== "The folder is shared in Notes." ||
          copies.length !== 1
        )
          throw new Error(
            `${String(bridge.writes().length - sent)} writes, the row holds "${String(after.properties["title"])}", and ${String(copies.length)} copies`,
          );
        return "no write, the row holds its title again, and one copy holds the edit";
      },
    );

    await check(
      "apple-notes: a trash moves the note to Recently Deleted, and a restore brings the same note back",
      async () => {
        const scrap = must(
          [...bridge.notes.values()].find((one) => one.title === "Scrap 1"),
          "the scrap",
        );
        const row = must((await notes()).get(`note:${scrap.id}`), "the scrap");
        await trash(marfa, row.id);
        await once();
        const deleted =
          bridge.deleted.has(scrap.id) && !bridge.notes.has(scrap.id);
        await restore(marfa, row.id);
        await once();
        await once();
        const after = must(
          (await notes()).get(`note:${scrap.id}`),
          "the scrap",
        );
        if (
          !deleted ||
          !bridge.notes.has(scrap.id) ||
          after.state !== "active" ||
          after.id !== row.id
        )
          throw new Error(
            `deleted ${String(deleted)}, back ${String(bridge.notes.has(scrap.id))}, the row ${after.state}`,
          );
        return "in Recently Deleted, then the same note back on the same row";
      },
    );

    await check(
      "apple-notes: text added in Marfa waits until the row has been still, and nothing is sent meanwhile",
      async () => {
        const row = must(
          (await notes()).get(`note:${bread.id}`),
          "the sourdough",
        );
        const sent = bridge.writes().length;
        await edit(marfa, row, {
          body: "Feed the starter.\n\n- 500 g flour\n- 350 g water\n\nBake at 250.",
        });
        const { output } = await runner.once();
        const after = must(
          (await notes()).get(`note:${bread.id}`),
          "the sourdough",
        );
        if (
          bridge.writes().length !== sent ||
          !String(after.properties["body"]).endsWith("Bake at 250.") ||
          !output.includes("left alone")
        )
          throw new Error(
            `${String(bridge.writes().length - sent)} writes, and the row holds ${JSON.stringify(after.properties["body"])}`,
          );
        return "no write yet, and the row keeps the text";
      },
    );

    await check(
      "apple-notes: a run with the bridge unavailable fails and archives nothing",
      async () => {
        const archivedCount = async (): Promise<number> =>
          [...(await notes()).values()].filter(
            (one) => one.state === "archived",
          ).length;
        const before = await archivedCount();
        bridge.unavailable = "full_disk_access";
        const { code } = await runner.once();
        bridge.unavailable = undefined;
        const archived = (await archivedCount()) - before;
        if (code === 0 || archived > 0)
          throw new Error(
            `the run exited ${String(code)} and ${String(archived)} rows were archived`,
          );
        return `the run exited ${String(code)} and nothing was archived`;
      },
    );
  } finally {
    await bridge.close();
  }
}
