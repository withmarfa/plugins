import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  create,
  edit,
  hostMintedKey,
  mapKind,
  purge,
  restore,
  rowsOf,
  trash,
  type Item,
} from "./connector.js";
import { installerKeyAt, installTypes } from "./install.js";
import {
  png,
  RaindropStub,
  type StubBookmark,
  type StubCollection,
} from "./raindrop-stub.js";

const token = "raindrop-proof-token";

export async function proveRaindrop(
  marfa: MarfaClient,
  url: string,
): Promise<void> {
  const raindrop = await new RaindropStub(token).start();
  try {
    const entry = resolve(
      import.meta.dirname,
      "../../proof/raindrop-connector.ts",
    );
    const shipped = JSON.parse(
      await readFile(
        resolve(
          import.meta.dirname,
          "../../../connectors/raindrop/plugin/plugin.json",
        ),
        "utf8",
      ),
    ) as { connector: { kinds: { type: string }[]; edge_types?: string[] } };
    const { key } = await hostMintedKey(url, "raindrop", {
      entry,
      types: shipped.connector.kinds.map((kind) => kind.type),
      edges: shipped.connector.edge_types ?? [],
    });
    const runner = new ConnectorUnderProof(
      "raindrop",
      url,
      key,
      {
        raindrop_token: token,
        raindrop_api_url: raindrop.url,
      },
      entry,
    );
    const once = async (): Promise<void> => {
      const { code, output } = await runner.once();
      if (code !== 0)
        throw new Error(`the run exited ${String(code)}: ${output}`);
    };
    const bookmarks = (): Promise<Map<string, Item>> =>
      rowsOf(marfa, "raindrop.bookmark", "raindrop");
    const collections = (): Promise<Map<string, Item>> =>
      rowsOf(marfa, "raindrop.collection", "raindrop");
    const highlights = (): Promise<Map<string, Item>> =>
      rowsOf(marfa, "raindrop.highlight", "raindrop");
    const keyOf = (bookmark: StubBookmark): string =>
      `bookmark:${String(bookmark._id)}`;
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
    const must = <T>(value: T | undefined, what: string): T => {
      if (value === undefined) throw new Error(`no ${what}`);
      return value;
    };

    const reading = raindrop.collection("Reading");
    const papers = raindrop.collection("Papers", {
      parent: { $id: reading._id },
    });
    const library = Array.from({ length: 130 }, (_, at) =>
      raindrop.bookmark(`Bookmark ${String(at)}`, {
        ...(at % 3 === 0 && { collection: { $id: papers._id } }),
      }),
    );
    const article = must(library[0], "bookmark");
    const loose = must(library[1], "bookmark");
    const binned = raindrop.bookmark("Binned", { collection: { $id: -99 } });
    const passage = raindrop.highlight(article._id, "A passage", "teal");
    // A second highlight, so deleting the article's does not empty the kind,
    // which the archive hold would keep until confirmed.
    raindrop.highlight(loose._id, "Another passage");

    await check(
      "raindrop: a first import stopped partway takes up its read a page early and ends with every bookmark once",
      async () => {
        const reached = raindrop.hold(/^raindrops\/0\?.*&page=2$/);
        const stopped = await runner.stopped(["--once"], () => reached);
        const before = raindrop.pages();
        const partway = (await bookmarks()).size;
        await once();
        const after = raindrop.pages().slice(before.length);
        const rows = await bookmarks();
        if (before.join() !== "0:0,0:1,0:2" || after.join() !== "0:1,0:2,-99:0")
          throw new Error(
            `read ${before.join(" ")}, then ${after.join(" ")} (exit ${String(stopped.code)})`,
          );
        if (rows.size !== 131)
          throw new Error(`${String(rows.size)} bookmark rows, not 131`);
        return `stopped with ${String(partway)} written after pages ${before.join(" ")}, then read ${after.join(" ")} and holds ${String(rows.size)} rows`;
      },
    );

    await check(
      "raindrop: the import nests collections, files bookmarks in them with none for Unsorted, archives Trash and points highlights at their bookmark",
      async () => {
        const held = await collections();
        const top = must(
          held.get(`collection:${String(reading._id)}`),
          "Reading",
        );
        const nested = must(
          held.get(`collection:${String(papers._id)}`),
          "Papers",
        );
        const rows = await bookmarks();
        const articleRow = must(rows.get(keyOf(article)), "article");
        const looseRow = must(rows.get(keyOf(loose)), "loose bookmark");
        const binnedRow = must(rows.get(keyOf(binned)), "binned bookmark");
        const mark = must(
          (await highlights()).get(`highlight:${passage._id}`),
          "highlight",
        );
        const problems: string[] = [];
        if (!(await targets(top, "parent-of")).includes(nested.id))
          problems.push("Papers is not under Reading");
        if ((await targets(articleRow, "in-collection")).join() !== nested.id)
          problems.push("the article is not in Papers");
        if ((await targets(looseRow, "in-collection")).length !== 0)
          problems.push("the Unsorted bookmark is in a collection");
        if (
          binnedRow.state !== "archived" ||
          binnedRow.properties["in_trash"] !== true
        )
          problems.push(`the binned bookmark is ${binnedRow.state}`);
        if ((await targets(mark, "excerpt-of")).join() !== articleRow.id)
          problems.push("the highlight does not point at its bookmark");
        if (
          mark.properties["raindrop_color"] !== "teal" ||
          mark.properties["color"] !== undefined
        )
          problems.push(
            `the highlight's colors are ${JSON.stringify(mark.properties)}`,
          );
        if (problems.length > 0) throw new Error(problems.join("; "));
        return "Papers under Reading, the article in Papers, the Unsorted one in none, Trash archived, a teal highlight on its bookmark";
      },
    );

    await check(
      "raindrop: an edit, a move, a move to Trash and a deletion for good reach Marfa on the next run, the deletion with its highlight",
      async () => {
        const edited = must(library[2], "bookmark");
        const moved = must(library[4], "bookmark");
        const toTrash = must(library[5], "bookmark");
        raindrop.edit(edited._id, { title: "Renamed in Raindrop" });
        raindrop.move(moved._id, reading._id);
        raindrop.toTrash(toTrash._id);
        raindrop.remove(article._id);
        await once();
        const rows = await bookmarks();
        const top = must(
          (await collections()).get(`collection:${String(reading._id)}`),
          "Reading",
        );
        const editedRow = must(rows.get(keyOf(edited)), "edited");
        const movedRow = must(rows.get(keyOf(moved)), "moved");
        const trashRow = must(rows.get(keyOf(toTrash)), "trashed");
        const goneRow = must(rows.get(keyOf(article)), "deleted");
        const mark = must(
          (await highlights()).get(`highlight:${passage._id}`),
          "highlight",
        );
        const problems: string[] = [];
        if (editedRow.properties["title"] !== "Renamed in Raindrop")
          problems.push(
            `the title is ${String(editedRow.properties["title"])}`,
          );
        if ((await targets(movedRow, "in-collection")).join() !== top.id)
          problems.push("the moved bookmark is not in Reading");
        if (
          trashRow.state !== "archived" ||
          trashRow.properties["in_trash"] !== true
        )
          problems.push(`the bookmark in Trash is ${trashRow.state}`);
        if (
          goneRow.state !== "archived" ||
          goneRow.properties["in_trash"] === true
        )
          problems.push(`the deleted bookmark is ${goneRow.state}`);
        if (mark.state !== "archived")
          problems.push(`its highlight is ${mark.state}`);
        if (problems.length > 0) throw new Error(problems.join("; "));
        return "renamed, moved to Reading, archived as in Trash, and archived with its highlight once deleted";
      },
    );

    await check(
      "raindrop: a bookmark made and one edited a moment ago, which Raindrop's search does not find yet, reach Marfa on the next run, read from the front of each listing by its last change",
      async () => {
        raindrop.indexSearch();
        const made = raindrop.bookmark("Made a moment ago");
        const edited = must(library[7], "bookmark");
        raindrop.edit(edited._id, { title: "Edited a moment ago" });
        const from = raindrop.requests.length;
        await once();
        const listings = raindrop.requests
          .slice(from)
          .filter((one) => one.path.startsWith("raindrops/"));
        const rows = await bookmarks();
        const problems: string[] = [];
        if (rows.get(keyOf(made))?.properties["title"] !== "Made a moment ago")
          problems.push("the bookmark made is not in Marfa");
        if (
          rows.get(keyOf(edited))?.properties["title"] !== "Edited a moment ago"
        )
          problems.push("the edit is not in Marfa");
        // The stand-in stamps each change a minute after the last, so its
        // clock runs ahead of this one and the read reaches further back.
        const asked = listings.map(
          (one) =>
            `${one.path}?sort=${one.query["sort"] ?? ""}${one.query["search"] === undefined ? "" : "&search"}`,
        );
        const spaces = [...new Set(listings.map((one) => one.path))];
        if (
          asked.some((one) => !one.endsWith("?sort=-lastUpdate")) ||
          spaces.join() !== "raindrops/0,raindrops/-99"
        )
          problems.push(`the run listed ${asked.join(" ")}`);
        if (problems.length > 0) throw new Error(problems.join("; "));
        return `both in Marfa after listing ${asked.join(" ")}`;
      },
    );

    await check(
      "raindrop: a sweep while bookmarks are added, deleted and moved to Trash archives only what Raindrop says is gone or in Trash, and writes each bookmark once",
      async () => {
        const first = must(library[6], "bookmark");
        raindrop.remove(first._id);
        const later = must(library[120], "bookmark");
        const late = must(library[125], "bookmark");
        let added: StubBookmark[] = [];
        raindrop.beforePage = (space, page) => {
          if (space !== 0 || page !== 1 || added.length > 0) return;
          raindrop.remove(later._id);
          raindrop.toTrash(late._id);
          added = [raindrop.bookmark("New one"), raindrop.bookmark("New two")];
        };
        const before = raindrop.pages().length;
        await once();
        raindrop.beforePage = undefined;
        const read = raindrop.pages().slice(before);
        const rows = await bookmarks();
        const state = (one: StubBookmark): string =>
          must(rows.get(keyOf(one)), keyOf(one)).state;
        const problems: string[] = [];
        if (!read.includes("0:2")) problems.push(`it read ${read.join(" ")}`);
        for (const one of [first, later, late])
          if (state(one) !== "archived")
            problems.push(`${keyOf(one)} is ${state(one)}`);
        for (const one of added)
          if (state(one) !== "active")
            problems.push(`${keyOf(one)} is ${state(one)}`);
        const wrongly = [...rows.values()].filter((row) => {
          const held = raindrop.bookmarks.get(
            Number(row.properties["raindrop_id"]),
          );
          return (
            row.state !== "active" &&
            held !== undefined &&
            held.collection.$id !== -99
          );
        });
        if (wrongly.length > 0)
          problems.push(
            `archived though Raindrop holds them: ${wrongly.map((row) => String(row.source_id)).join(", ")}`,
          );
        if (rows.size !== 134)
          problems.push(`${String(rows.size)} rows, not 134`);
        if (problems.length > 0) throw new Error(problems.join("; "));
        return `read ${read.join(" ")}; two added, three archived, none archived wrongly, ${String(rows.size)} rows`;
      },
    );

    await check(
      "raindrop: a permanent copy and an uploaded file land attached to their bookmarks, and the token goes to Raindrop's API alone",
      async () => {
        const saved = raindrop.bookmark("Saved page");
        const paper = raindrop.bookmark("Paper");
        const page = Buffer.from(
          `<html><body>${"a saved page ".repeat(40)}</body></html>`,
        );
        const pdf = Buffer.from("%PDF-1.4 the paper, as uploaded");
        raindrop.copy(saved._id, page, "2026-11-01T10:00:00.000Z");
        raindrop.upload(paper._id, "paper.pdf", pdf);
        await once();
        const rows = await bookmarks();
        const copy = must(
          (await rowsOf(marfa, "raindrop.copy", "raindrop")).get(
            `copy:${String(saved._id)}`,
          ),
          "copy",
        );
        const file = must(
          (await rowsOf(marfa, "raindrop.file", "raindrop")).get(
            `file:${String(paper._id)}`,
          ),
          "file",
        );
        const bytes = async (item: Item): Promise<Buffer> => {
          const result = await marfa.GET("/blobs/{hash}", {
            params: { path: { hash: String(item.properties["blob_ref"]) } },
            parseAs: "arrayBuffer",
          });
          if (result.data === undefined)
            throw new Error(`no blob: ${JSON.stringify(result.error)}`);
          return Buffer.from(result.data);
        };
        const problems: string[] = [];
        if (!(await bytes(copy)).equals(page))
          problems.push("the copy's bytes differ");
        if (!(await bytes(file)).equals(pdf))
          problems.push("the file's bytes differ");
        if (copy.properties["copied_at"] !== "2026-11-01T10:00:00.000Z")
          problems.push(`copied_at is ${String(copy.properties["copied_at"])}`);
        if (file.properties["file_name"] !== "paper.pdf")
          problems.push(`file_name is ${String(file.properties["file_name"])}`);
        if (
          (await targets(copy, "attached-to")).join() !==
          must(rows.get(keyOf(saved)), "bookmark").id
        )
          problems.push("the copy is not attached to its bookmark");
        if (
          (await targets(file, "attached-to")).join() !==
          must(rows.get(keyOf(paper)), "bookmark").id
        )
          problems.push("the file is not attached to its bookmark");
        if (raindrop.storageRequests.length !== 1)
          problems.push(
            `${String(raindrop.storageRequests.length)} requests to storage, not 1`,
          );
        if (
          raindrop.storageRequests.some(
            (one) => one.authorization !== undefined,
          )
        )
          problems.push("the token was sent to the storage host");
        const before = raindrop.storageRequests.length;
        raindrop.edit(paper._id, { tags: ["read-later"] });
        await once();
        if (raindrop.storageRequests.length !== before)
          problems.push("an edit fetched the copy again");
        if (problems.length > 0) throw new Error(problems.join("; "));
        return "both landed with their bytes and attached, the storage host was sent no token, and an edit fetched nothing again";
      },
    );

    await check(
      "raindrop: a thumbnail lands from the cover address and is not fetched again by a later run or an edit",
      async () => {
        raindrop.covers.set("cover.png", { body: png(32, 24) });
        const covered = raindrop.bookmark("Covered", {
          cover: raindrop.coverUrl("cover.png"),
        });
        await once();
        const thumbnail = async (): Promise<unknown> =>
          must(
            [...(await bookmarks()).values()].find(
              (row) => row.properties["raindrop_id"] === String(covered._id),
            ),
            "covered bookmark",
          ).properties["thumbnail"];
        const made = await thumbnail();
        await once();
        raindrop.edit(covered._id, { title: "Covered, renamed" });
        await once();
        const problems: string[] = [];
        if (typeof made !== "string" || !made.startsWith("data:image/"))
          problems.push(`the thumbnail is ${String(made).slice(0, 40)}`);
        if ((await thumbnail()) !== made)
          problems.push("the thumbnail changed");
        if (raindrop.coverRequests.join() !== "cover.png")
          problems.push(`covers fetched: ${raindrop.coverRequests.join(", ")}`);
        if (problems.length > 0) throw new Error(problems.join("; "));
        return "one thumbnail, fetched once, kept through a run and an edit";
      },
    );

    await check(
      "raindrop: tags and the favorite flag land as Marfa tags and follow an edit",
      async () => {
        const tagged = raindrop.bookmark("Tagged", {
          tags: ["reading", "to-do"],
          important: true,
        });
        await once();
        const tagsOf = async (): Promise<string[]> => {
          const row = must(
            [...(await bookmarks()).values()].find(
              (one) => one.properties["raindrop_id"] === String(tagged._id),
            ),
            "tagged bookmark",
          );
          const { data, error } = await marfa.GET("/items/{id}", {
            params: { path: { id: row.id } },
          });
          if (data === undefined)
            throw new Error(`the item was refused: ${JSON.stringify(error)}`);
          return [...data.metadata.tags].sort();
        };
        const first = await tagsOf();
        raindrop.edit(tagged._id, { tags: ["reading"], important: false });
        await once();
        const second = await tagsOf();
        if (
          first.join() !== "favorite,reading,to-do" ||
          second.join() !== "reading"
        )
          throw new Error(
            `the tags were ${first.join()} and then ${second.join()}`,
          );
        return "favorite, reading and to-do, then reading alone after the edit";
      },
    );

    const item = async (id: string): Promise<Item> => {
      const { data, error } = await marfa.GET("/items/{id}", {
        params: { path: { id } },
      });
      if (data === undefined)
        throw new Error(`the item was refused: ${JSON.stringify(error)}`);
      return data.item;
    };
    const connect = async (
      from: Item,
      to: Item,
      edgeType: string,
    ): Promise<void> => {
      const { error, response } = await marfa.POST("/edges", {
        body: { from_id: from.id, to_id: to.id, edge_type: edgeType },
      });
      if (!response.ok)
        throw new Error(`the edge was refused: ${JSON.stringify(error)}`);
    };
    const disconnect = async (from: Item, edgeType: string): Promise<void> => {
      const { data, error } = await marfa.GET("/items/{id}/edges", {
        params: { path: { id: from.id }, query: { edge_type: edgeType } },
      });
      if (data === undefined)
        throw new Error(`the edges were refused: ${JSON.stringify(error)}`);
      for (const edge of data.data.filter((one) => one.from_id === from.id)) {
        const { error: refused, response } = await marfa.DELETE("/edges/{id}", {
          params: { path: { id: edge.id } },
        });
        if (!response.ok)
          throw new Error(`the edge was kept: ${JSON.stringify(refused)}`);
      }
    };
    const setTags = async (row: Item, tags: string[]): Promise<void> => {
      const { error, response } = await marfa.PUT("/items/{id}/tags", {
        params: { path: { id: row.id } },
        body: { tags },
      });
      if (!response.ok)
        throw new Error(`the tags were refused: ${JSON.stringify(error)}`);
    };
    const transition = async (row: Item, state: "active"): Promise<void> => {
      const { error, response } = await marfa.POST("/items/{id}/transition", {
        params: { path: { id: row.id } },
        body: { state },
      });
      if (!response.ok)
        throw new Error(`the transition was refused: ${JSON.stringify(error)}`);
    };
    const sentDuring = async (act: () => Promise<void>): Promise<string[]> => {
      const before = raindrop.writes().length;
      await act();
      return raindrop.writes().slice(before);
    };
    const withLink = (link: string): StubBookmark[] =>
      [...raindrop.bookmarks.values()].filter((one) => one.link === link);
    const bookmarkRow = async (bookmark: StubBookmark): Promise<Item> =>
      must((await bookmarks()).get(keyOf(bookmark)), keyOf(bookmark));
    const collectionRow = async (id: number): Promise<Item> =>
      must(
        (await collections()).get(`collection:${String(id)}`),
        `collection ${String(id)}`,
      );

    await check(
      "raindrop: a bookmark made in Marfa is made once in its collection with its tags and favorite and linked, and its edits, tags, favorite and move reach Raindrop under Raindrop's own names",
      async () => {
        const readingRow = await collectionRow(reading._id);
        const papersRow = await collectionRow(papers._id);
        const link = "https://example.org/made-in-marfa";
        const row = await create(marfa, "raindrop.bookmark", {
          url: link,
          title: "Made in Marfa",
          notes: "Mine",
        });
        await connect(row, readingRow, "in-collection");
        await setTags(await item(row.id), ["kept", "favorite"]);
        const made = await sentDuring(once);
        const [held, ...more] = withLink(link);
        const problems: string[] = [];
        if (
          made.filter((one) => one === "POST raindrop").length !== 1 ||
          made.some((one) => one.startsWith("PUT"))
        )
          problems.push(`it sent ${made.join(", ")}`);
        if (held === undefined || more.length > 0)
          problems.push(`${String(more.length + 1)} bookmarks hold the link`);
        if (held !== undefined) {
          if (held.collection.$id !== reading._id)
            problems.push(`it is in ${String(held.collection.$id)}`);
          if (held.note !== "Mine") problems.push(`its note is ${held.note}`);
          if (held.tags.join() !== "kept")
            problems.push(`it was made with the tags ${held.tags.join()}`);
          if (!held.important) problems.push("it was not made important");
          if (
            (await item(row.id)).properties["raindrop_id"] !== String(held._id)
          )
            problems.push("the row is not linked to it");
        }
        const linked = await item(row.id);
        await edit(marfa, linked, {
          title: "Made, renamed",
          description: "About it",
        });
        await setTags(await item(row.id), ["proof", "favorite"]);
        await disconnect(linked, "in-collection");
        await connect(linked, papersRow, "in-collection");
        const changed = await sentDuring(once);
        const after =
          held === undefined ? undefined : raindrop.bookmarks.get(held._id);
        if (after?.title !== "Made, renamed")
          problems.push(`the title is ${String(after?.title)}`);
        if (after?.excerpt !== "About it")
          problems.push(`the excerpt is ${String(after?.excerpt)}`);
        if (after?.tags.join() !== "proof")
          problems.push(`the tags are ${String(after?.tags.join())}`);
        if (after?.important !== true) problems.push("it is not important");
        if (after?.collection.$id !== papers._id)
          problems.push(`it is in ${String(after?.collection.$id)}`);
        if (changed.some((one) => one.startsWith("POST")))
          problems.push(`the edits sent ${changed.join(", ")}`);
        if (problems.length > 0) throw new Error(problems.join("; "));
        return `made once in Reading, tagged kept and important, with ${made.join(", ")}; then renamed, described, tagged proof, made important and moved to Papers with ${changed.join(", ")}`;
      },
    );

    await check(
      "raindrop: a create whose answer was lost is matched to what it made on the next run, with no second bookmark and no second row",
      async () => {
        const link = "https://example.org/lost-answer";
        raindrop.lose(/^POST raindrop$/);
        const row = await create(marfa, "raindrop.bookmark", {
          url: link,
          title: "Lost answer",
        });
        const first = await runner.once();
        const unlinked = (await item(row.id)).properties["raindrop_id"];
        const again = await sentDuring(once);
        const held = withLink(link);
        const imported = [...(await bookmarks()).values()].filter(
          (one) => one.properties["url"] === link,
        );
        const problems: string[] = [];
        if (unlinked !== undefined)
          problems.push("the row was linked though the answer was lost");
        if (held.length !== 1)
          problems.push(`${String(held.length)} bookmarks hold the link`);
        if (again.includes("POST raindrop"))
          problems.push(`the next run sent ${again.join(", ")}`);
        if (
          (await item(row.id)).properties["raindrop_id"] !==
          String(held[0]?._id)
        )
          problems.push("the row is not linked to what was made");
        if (imported.length > 0)
          problems.push(`${String(imported.length)} rows were read in for it`);
        if (problems.length > 0) throw new Error(problems.join("; "));
        return `the lost run exited ${String(first.code)}; the next sent ${again.join(", ")}, linked the row to ${String(held[0]?._id)} and read in no second row`;
      },
    );

    await check(
      "raindrop: a trash in Marfa that overtakes a lost create deletes nothing, and what the create made comes in as a new item, whose own trash moves it to Raindrop's Trash",
      async () => {
        const link = "https://example.org/overtaken";
        raindrop.lose(/^POST raindrop$/);
        const row = await create(marfa, "raindrop.bookmark", {
          url: link,
          title: "Overtaken",
        });
        await runner.once();
        await trash(marfa, row.id);
        const sent = await sentDuring(once);
        await once();
        const left = withLink(link).map(({ collection }) => collection.$id);
        const imported = [...(await bookmarks()).values()].filter(
          (one) => one.properties["url"] === link && one.id !== row.id,
        );
        const [came] = imported;
        const problems: string[] = [];
        if (left.length !== 1 || left[0] === -99)
          problems.push(`the bookmarks left are in ${left.join(", ")}`);
        if (sent.some((one) => !one.startsWith("POST import/url/exists")))
          problems.push(`the trash sent ${sent.join(", ")}`);
        if (imported.length !== 1 || came === undefined)
          problems.push(`${String(imported.length)} rows were read in for it`);
        else {
          await trash(marfa, came.id);
          await once();
          const [last] = withLink(link);
          if (last?.collection.$id !== -99)
            problems.push(
              `its own trash left it in ${String(last?.collection.$id)}`,
            );
        }
        if (problems.length > 0) throw new Error(problems.join("; "));
        return `the first trash sent ${sent.join(", ")}, one row was read in, and its trash moved the bookmark to Raindrop's Trash`;
      },
    );

    await check(
      "raindrop: a trash, a purge and a restore made in Marfa reach Raindrop: one move to Trash and no DELETE, nothing for a bookmark already there or for a purge, and a restore after a deletion for good makes it again",
      async () => {
        const binnedHere = must(library[10], "bookmark");
        const purged = must(library[13], "bookmark");
        const lost = must(library[11], "bookmark");
        const problems: string[] = [];
        const binnedRow = await bookmarkRow(binnedHere);
        await trash(marfa, binnedRow.id);
        await trash(marfa, (await bookmarkRow(binned)).id);
        const trashed = await sentDuring(once);
        if (trashed.join() !== `PUT raindrop/${String(binnedHere._id)}`)
          problems.push(`the trashes sent ${trashed.join(", ")}`);
        if (raindrop.bookmarks.get(binnedHere._id)?.collection.$id !== -99)
          problems.push("the trashed bookmark is not in Raindrop's Trash");
        await restore(marfa, binnedRow.id);
        const restored = await sentDuring(once);
        if (raindrop.bookmarks.get(binnedHere._id)?.collection.$id !== -1)
          problems.push(
            `the restored bookmark is in ${String(raindrop.bookmarks.get(binnedHere._id)?.collection.$id)}`,
          );
        const purgedRow = await bookmarkRow(purged);
        await trash(marfa, purgedRow.id);
        await once();
        await purge(marfa, purgedRow.id);
        const purging = await sentDuring(once);
        if (purging.length > 0)
          problems.push(`the purge sent ${purging.join(", ")}`);
        if (raindrop.bookmarks.get(purged._id)?.collection.$id !== -99)
          problems.push("the purged bookmark left Raindrop's Trash");
        raindrop.remove(lost._id);
        await once();
        const lostRow = await bookmarkRow(lost);
        if (lostRow.state !== "archived")
          problems.push(`the deleted bookmark is ${lostRow.state}`);
        await transition(lostRow, "active");
        const remade = await sentDuring(once);
        const again = withLink(lost.link);
        if (
          remade.join() !== "POST import/url/exists,POST raindrop" ||
          again.length !== 1
        )
          problems.push(`the restore sent ${remade.join(", ")}`);
        if (
          (await item(lostRow.id)).properties["raindrop_id"] !==
          String(again[0]?._id)
        )
          problems.push("the restored row is not linked to the new bookmark");
        if (problems.length > 0) throw new Error(problems.join("; "));
        return `trash sent ${trashed.join(", ")}; restore sent ${restored.join(", ")}; purge sent nothing; the restore after a deletion for good sent ${remade.join(", ")} and linked ${String(again[0]?._id)}`;
      },
    );

    await check(
      "raindrop: a bookmark trashed in Marfa and then moved out of Raindrop's Trash comes back in Marfa",
      async () => {
        const back = must(library[12], "bookmark");
        const row = await bookmarkRow(back);
        await trash(marfa, row.id);
        await once();
        const problems: string[] = [];
        if (raindrop.bookmarks.get(back._id)?.collection.$id !== -99)
          problems.push("the trash did not reach Raindrop's Trash");
        raindrop.move(back._id, -1);
        await once();
        const after = await item(row.id);
        if (after.state !== "active")
          problems.push(`the row is ${after.state}`);
        if (after.properties["in_trash"] === true)
          problems.push("the row is still marked in_trash");
        if (problems.length > 0) throw new Error(problems.join("; "));
        return "trashed in Marfa, moved to Unsorted in Raindrop, and active again in Marfa";
      },
    );

    await check(
      "raindrop: a collection made, renamed and nested in Marfa is so in Raindrop, and one trashed in Marfa is deleted with its bookmarks left in Unsorted, and holds them again once restored, one nested in it too where Raindrop first fails to put its bookmark back, and without one taken out in Marfa just before",
      async () => {
        const readingRow = await collectionRow(reading._id);
        const row = await create(marfa, "raindrop.collection", {
          title: "Made collection",
        });
        await once();
        const id = Number((await item(row.id)).properties["collection_id"]);
        const problems: string[] = [];
        if (raindrop.collections.get(id)?.title !== "Made collection")
          problems.push("the collection was not made");
        await edit(marfa, await item(row.id), { title: "Renamed collection" });
        await connect(readingRow, await item(row.id), "parent-of");
        await once();
        const held = raindrop.collections.get(id);
        if (held?.title !== "Renamed collection")
          problems.push(`its title is ${String(held?.title)}`);
        if (held?.parent?.$id !== reading._id)
          problems.push(`its parent is ${String(held?.parent?.$id)}`);
        const inside = raindrop.bookmark("Inside", {
          collection: { $id: id },
        });
        const nested = raindrop.collection("Nested collection", {
          parent: { $id: id },
        });
        const deep = raindrop.bookmark("Deep", {
          collection: { $id: nested._id },
        });
        const takenOut = raindrop.bookmark("Taken out", {
          collection: { $id: id },
        });
        await once();
        const nestedRow = await collectionRow(nested._id);
        await disconnect(await bookmarkRow(takenOut), "in-collection");
        await trash(marfa, row.id);
        const sent = await sentDuring(once);
        await once();
        const insideRow = await bookmarkRow(inside);
        if (raindrop.collections.has(id))
          problems.push("the collection is still in Raindrop");
        if (raindrop.bookmarks.get(inside._id)?.collection.$id !== -1)
          problems.push("its bookmark is not in Unsorted");
        if (insideRow.state !== "active")
          problems.push(`its bookmark's row is ${insideRow.state}`);
        if ((await targets(insideRow, "in-collection")).length > 0)
          problems.push("its bookmark's row is still in a collection");
        await restore(marfa, row.id);
        let refills = 0;
        raindrop.beforeRequest = (method, path) => {
          if (method !== "PUT" || path !== "raindrops/-1") return;
          refills += 1;
          // The parent's own comes first.
          if (refills === 2) raindrop.refuse(/^PUT raindrops\/-1$/, 503);
        };
        const restoring = await sentDuring(once);
        raindrop.beforeRequest = undefined;
        if (raindrop.bookmarks.get(deep._id)?.collection.$id !== -1)
          problems.push("no failed refill was tried");
        await once();
        if (raindrop.bookmarks.get(takenOut._id)?.collection.$id !== -1)
          problems.push("the bookmark taken out in Marfa was put back");
        for (const [bookmark, holder] of [
          [inside, row],
          [deep, nestedRow],
        ] as const) {
          const link = (await item(holder.id)).properties["collection_id"];
          const space = raindrop.bookmarks.get(bookmark._id)?.collection.$id;
          if (space === -1 || String(space) !== link)
            problems.push(
              `${bookmark.title} is in ${String(space)}, not in ${String(link)}`,
            );
          const placed = await targets(
            await bookmarkRow(bookmark),
            "in-collection",
          );
          if (placed.join() !== holder.id)
            problems.push(`the row of ${bookmark.title} is not back`);
        }
        if (problems.length > 0) throw new Error(problems.join("; "));
        return `made, renamed and nested under Reading; the trash sent ${sent.join(", ")} and left its bookmark active in Unsorted; the restore sent ${restoring.join(", ")}`;
      },
    );

    await check(
      "raindrop: a collection moved in Raindrop just before the bin comes back under its new parent, and under the one it left where the new one is in the bin too",
      async () => {
        const [from, to] = ["From", "To"].map((title) =>
          raindrop.collection(title),
        ) as [StubCollection, StubCollection];
        const moved = raindrop.collection("Moved", {
          parent: { $id: from._id },
        });
        await once();
        const { id } = await collectionRow(moved._id);
        // The one that both sides have it under.
        const back = async (): Promise<string> => {
          await restore(marfa, id);
          await once();
          await once();
          const link = Number((await item(id)).properties["collection_id"]);
          const parent = raindrop.collections.get(link)?.parent?.$id;
          const over = [from, to].find(({ _id }) => _id === parent);
          if (over === undefined) return "neither";
          const nested = await targets(
            await collectionRow(over._id),
            "parent-of",
          );
          return nested.includes(id) ? over.title : `${over.title} alone`;
        };
        const held = raindrop.collections.get(moved._id);
        if (held === undefined) throw new Error("no collection");
        held.parent = { $id: to._id };
        await trash(marfa, id);
        await once();
        const first = await back();
        const again = raindrop.collections.get(
          Number((await item(id)).properties["collection_id"]),
        );
        if (again === undefined) throw new Error("it was not made again");
        again.parent = { $id: from._id };
        await trash(marfa, id);
        await once();
        await trash(marfa, (await collectionRow(from._id)).id);
        await once();
        const second = await back();
        if (first !== "To" || second !== "To")
          throw new Error(`under ${first}, then under ${second}`);
        return "under To, where it was moved, then under To again once From, where it was moved next, is in the bin";
      },
    );

    await check(
      "raindrop: a highlight made in Marfa is made on its bookmark and linked, a note and color edit never sends its text, and a trash removes it",
      async () => {
        const host = must(library[14], "bookmark");
        const row = await create(marfa, "raindrop.highlight", {
          text: "Made passage",
          note: "Why",
          color: "blue",
        });
        await connect(row, await bookmarkRow(host), "excerpt-of");
        await once();
        const problems: string[] = [];
        const made = raindrop.bookmarks
          .get(host._id)
          ?.highlights.find((one) => one.text === "Made passage");
        if (made === undefined) problems.push("the highlight was not made");
        if ((await item(row.id)).properties["highlight_id"] !== made?._id)
          problems.push("the row is not linked to it");
        const from = raindrop.requests.length;
        await edit(marfa, await item(row.id), {
          note: "Later",
          raindrop_color: "teal",
        });
        await once();
        const puts = raindrop.requests
          .slice(from)
          .filter((one) => one.method === "PUT");
        const body = JSON.stringify(puts.map((one) => one.body));
        if (puts.length !== 1 || body.includes("Made passage"))
          problems.push(`the edit sent ${body}`);
        const edited = raindrop.bookmarks
          .get(host._id)
          ?.highlights.find((one) => one._id === made?._id);
        if (edited?.note !== "Later" || edited.color !== "teal")
          problems.push(`it holds ${JSON.stringify(edited)}`);
        await trash(marfa, row.id);
        await once();
        if (
          raindrop.bookmarks
            .get(host._id)
            ?.highlights.some((one) => one._id === made?._id)
        )
          problems.push("the trashed highlight is still in Raindrop");
        if (problems.length > 0) throw new Error(problems.join("; "));
        return `made as ${String(made?._id)} and linked; the edit sent ${body}; the trash removed it`;
      },
    );

    await check(
      "raindrop: trashing 45 bookmarks in Marfa is held before Raindrop is changed, and the confirmation releases that batch once",
      async () => {
        const batch = library
          .slice(40, 120)
          .filter((_, at) => at % 3 !== 2)
          .slice(0, 45);
        for (const one of batch)
          await trash(marfa, (await bookmarkRow(one)).id);
        const before = raindrop.writes().length;
        const held = await runner.once();
        const heldWrites = raindrop.writes().slice(before);
        const value = /raindrop_confirm_deletes=(\S+) for one run/.exec(
          held.output,
        )?.[1];
        const problems: string[] = [];
        if (held.code === 0) problems.push("the held run exited 0");
        if (heldWrites.length > 0)
          problems.push(`the held run sent ${heldWrites.join(", ")}`);
        if (value === undefined)
          throw new Error(`no hold named: ${held.output}`);
        const released = await sentDuring(async () => {
          const ran = await runner.run(["--once"], {
            raindrop_confirm_deletes: value,
          });
          if (ran.code !== 0)
            throw new Error(
              `the confirmed run exited ${String(ran.code)}: ${ran.output}`,
            );
        });
        const moves = released.filter((one) => one.startsWith("PUT raindrop/"));
        if (moves.length !== batch.length)
          problems.push(
            `${String(moves.length)} moves to Trash, not ${String(batch.length)}`,
          );
        if (released.some((one) => one.startsWith("DELETE")))
          problems.push(`the confirmed run sent ${released.join(", ")}`);
        if (
          batch.some(
            (one) => raindrop.bookmarks.get(one._id)?.collection.$id !== -99,
          )
        )
          problems.push("a bookmark of the batch is not in Raindrop's Trash");
        if (problems.length > 0) throw new Error(problems.join("; "));
        return `held with exit ${String(held.code)} and nothing sent; ${value.split(":")[0] ?? ""} confirmed, then ${String(moves.length)} moves to Trash and no DELETE`;
      },
    );

    await check(
      "raindrop: a run whose read Raindrop keeps changing under sends an edit of a bookmark it didn't read, and keeps Raindrop's later note",
      async () => {
        const [changed, quiet] = [
          must(library[20], "bookmark"),
          must(library[21], "bookmark"),
        ];
        for (const one of [changed, quiet])
          await edit(marfa, await bookmarkRow(one), { notes: "From Marfa" });
        raindrop.edit(changed._id, { note: "From Raindrop, later" });
        raindrop.hidden = new Set([changed._id, quiet._id]);
        raindrop.beforePage = (space, page) => {
          if (space === 0 && page === 0) raindrop.bookmark("Added meanwhile");
        };
        const sent = await sentDuring(once);
        raindrop.beforePage = undefined;
        raindrop.hidden = new Set();
        const problems: string[] = [];
        if (sent.join() !== `PUT raindrop/${String(quiet._id)}`)
          problems.push(`it sent ${sent.join(", ") || "nothing"}`);
        const row = await bookmarkRow(changed);
        if (row.properties["notes"] !== "From Raindrop, later")
          problems.push(`Marfa holds ${String(row.properties["notes"])}`);
        if (problems.length > 0) throw new Error(problems.join("; "));
        return "the later note is on both sides, and the other edit went in the same run";
      },
    );

    await check(
      "raindrop: in read-only mode a change made in Marfa sends nothing to Raindrop",
      async () => {
        const quiet = must(library[16], "bookmark");
        const row = await bookmarkRow(quiet);
        await edit(marfa, row, { title: "Renamed while read only" });
        const sent = await sentDuring(async () => {
          const ran = await runner.run(["--once"], {
            raindrop_read_only: true,
          });
          if (ran.code !== 0)
            throw new Error(
              `the run exited ${String(ran.code)}: ${ran.output}`,
            );
        });
        const problems: string[] = [];
        if (sent.length > 0) problems.push(`it sent ${sent.join(", ")}`);
        if (raindrop.bookmarks.get(quiet._id)?.title !== quiet.title)
          problems.push("Raindrop's title changed");
        await edit(marfa, await item(row.id), { title: quiet.title });
        const later = await sentDuring(once);
        if (later.length > 0)
          problems.push(`a later run sent ${later.join(", ")}`);
        if (problems.length > 0) throw new Error(problems.join("; "));
        return "nothing sent in read-only mode, and nothing left to carry once the title was put back";
      },
    );

    await check(
      "raindrop: a token for another Raindrop account stops the run with exit 4 and writes nothing",
      async () => {
        const before = await bookmarks();
        raindrop.userId = 4_200_002;
        raindrop.bookmark("Another account's bookmark");
        const { code, output } = await runner.once();
        raindrop.userId = raindrop.account;
        const after = await bookmarks();
        if (code !== 4)
          throw new Error(`the run exited ${String(code)}: ${output}`);
        if (after.size !== before.size)
          throw new Error(
            `${String(after.size - before.size)} rows were written`,
          );
        if (output.includes(token)) throw new Error("the log names the token");
        return "exit 4, no row written, the token never logged";
      },
    );

    await check(
      "raindrop: a bookmark whose kind the owner maps onto core.bookmark goes back to its collection when it is restored from the bin",
      async () => {
        await mapKind(url, "raindrop", "bookmark", "core.bookmark", [
          "title",
          "url",
        ]);
        const kept = raindrop.bookmark("Mapped", {
          collection: { $id: reading._id },
        });
        await once();
        const mapped = (): Promise<Map<string, Item>> =>
          rowsOf(marfa, "core.bookmark", "raindrop");
        const row = must((await mapped()).get(keyOf(kept)), "mapped bookmark");
        await trash(marfa, row.id);
        await once();
        const binnedIn = kept.collection.$id;
        await restore(marfa, row.id);
        await once();
        await once();
        const into = await targets(row, "in-collection");
        const top = (await collections()).get(
          `collection:${String(reading._id)}`,
        );
        if (
          binnedIn !== -99 ||
          kept.collection.$id !== reading._id ||
          into.join() !== top?.id
        )
          throw new Error(
            `in the bin it was in ${String(binnedIn)}, and restored it is in ${String(kept.collection.$id)} in Raindrop and ${into.join() || "none"} in Marfa, not ${String(reading._id)}`,
          );
        return "in Raindrop's Trash while in the bin, then back in Reading on both sides";
      },
    );

    await check(
      "raindrop: where one save maps bookmarks back home and collections onto the type they leave, a collection renamed or binned meanwhile is so in Raindrop, and none is taken for a bookmark",
      async () => {
        const shared = "common.ticket.task";
        await installTypes(url, "tickets");
        const owner = createClient({
          baseUrl: url,
          credential: installerKeyAt(url),
        });
        const params = { path: { name: "raindrop" } };
        const map = async (kinds: Record<string, string>): Promise<void> => {
          const { data } = await owner.GET(
            "/plugins/{name}/connector/mapping",
            { params },
          );
          const { error } = await owner.PUT(
            "/plugins/{name}/connector/mapping",
            {
              params,
              body: {
                version: must(data, "mapping").version,
                kinds: Object.fromEntries(
                  Object.entries(kinds).map(([kind, type]) => [
                    kind,
                    {
                      enabled: true,
                      target_type: type,
                      fields: { title: { from: "title" } },
                    },
                  ]),
                ),
              },
            },
          );
          if (error !== undefined)
            throw new Error(
              `the mapping was refused: ${JSON.stringify(error)}`,
            );
          const asked = await owner.POST(
            "/plugins/{name}/connector/mapping/rewrite",
            { params, body: { kinds: Object.keys(kinds) } },
          );
          if (asked.error !== undefined)
            throw new Error(
              `the rewrite was refused: ${JSON.stringify(asked.error)}`,
            );
        };
        const renamed = raindrop.collection("To rename");
        const deleted = raindrop.collection("To delete");
        await map({ bookmark: shared });
        await once();
        await map({ bookmark: "raindrop.bookmark", collection: shared });
        await once();
        await edit(marfa, await collectionRow(renamed._id), {
          title: "Renamed",
        });
        await trash(marfa, (await collectionRow(deleted._id)).id);
        const sent = await sentDuring(once);
        const later = await sentDuring(once);
        assert.deepEqual(sent.toSorted(), [
          `DELETE collection/${String(deleted._id)}`,
          `PUT collection/${String(renamed._id)}`,
        ]);
        assert.deepEqual(later, []);
        const onIt = await rowsOf(marfa, shared, "raindrop");
        assert.equal(
          onIt.get(`collection:${String(renamed._id)}`)?.properties["title"],
          "Renamed",
        );
        assert.ok(
          [...onIt.keys()].every((key) => key.startsWith("collection:")),
        );
        return `${sent.join(" and ")}, once, with no bookmark left on ${shared}`;
      },
    );
  } finally {
    await raindrop.close();
  }
}
