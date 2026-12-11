import type { MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  edit,
  hostMintedKey,
  moved,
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
    const { key } = await hostMintedKey(url, "apple-notes");
    const runner = new ConnectorUnderProof("apple-notes", url, key, {
      apple_bridge_key: stubKey,
      apple_bridge_port: bridge.port,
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
      "apple-notes: a note that Notes locks under a new identifier loses the text Marfa held, and is archived",
      async () => {
        const diary = bridge.note(recipes, "Diary", "Dear diary", {
          tags: ["private"],
        });
        await once();
        const before = must(
          (await notes()).get(`note:${diary.id}`),
          "the diary",
        );
        if (before.properties["body"] !== "Dear diary")
          throw new Error("the diary was not read");
        bridge.deleteOnPhone(diary.id);
        const locked = bridge.note(recipes, "Diary", "", { locked: true });
        await once();
        const rows = await notes();
        const old = must(rows.get(`note:${diary.id}`), "the old diary");
        const now = must(rows.get(`note:${locked.id}`), "the locked diary");
        const tags = await tagsOf(marfa, old.id);
        if (
          old.state !== "archived" ||
          old.properties["body"] !== undefined ||
          tags.length > 0 ||
          now.state !== "active" ||
          now.properties["locked"] !== true ||
          now.properties["body"] !== undefined
        )
          throw new Error(
            `the old row is ${old.state} with ${JSON.stringify(old.properties["body"])} and ${JSON.stringify(tags)}, the new row ${now.state}`,
          );
        return "the old row is archived with no text, and the locked note is active";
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
          after.properties["editable"] !== false ||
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
