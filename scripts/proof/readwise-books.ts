import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import { Proxy } from "./checkpoint.js";
import {
  ConnectorUnderProof,
  create,
  edit,
  hostMintedKey,
  installedAsKindOf,
  item,
  mapKind,
  purge,
  registration,
  restore,
  rowsOf,
  trash,
  type Item,
} from "./connector.js";
import { readwiseVendor } from "./readwise-vendor.js";

const root = "/books/api/v1/";
const inCollection = "in-collection";
const highlightsIn = "readwise.highlights-in";
const hourMs = 60 * 60 * 1000;
const windowSeconds = 15;

export async function proveReadwiseBooks(
  marfa: MarfaClient,
  url: string,
): Promise<void> {
  const vendor = await readwiseVendor();
  const { books } = vendor;
  const proxy = new Proxy(url);
  await proxy.start();
  try {
    const { id: keyId, key } = await hostMintedKey(url, "readwise");
    const own = createClient({ baseUrl: url, credential: key });
    const runner = new ConnectorUnderProof(
      "readwise",
      proxy.url,
      key,
      {
        readwise_account: "proof",
        readwise_access_token: "reader-fixture-token",
        readwise_api_url: `${vendor.base}/v2/`,
        readwise_reader: true,
        readwise_reader_api_url: `${vendor.base}/v3/`,
        readwise_books: true,
        readwise_books_api_url: `${vendor.base}${root}`,
      },
      undefined,
      url,
    );
    const once = async (more: Record<string, unknown> = {}): Promise<void> => {
      const result = await runner.run(["--once"], more);
      assert.equal(result.code, 0, result.output);
    };
    const requestLimit = async (limit: number | null): Promise<void> => {
      const { error } = await marfa.PATCH("/config", {
        body: {
          rate_limit_requests: limit,
          rate_limit_window_seconds: windowSeconds,
        },
      });
      assert.equal(error, undefined, JSON.stringify(error));
    };
    const times = async (runs: number): Promise<void> => {
      for (let run = 0; run < runs; run += 1) await once();
    };
    const rows = (kind: "book" | "list" | "source" | "highlight") =>
      rowsOf(marfa, `readwise.${kind}`);
    const held = async (
      kind: "book" | "list" | "source",
      id: number | string,
    ): Promise<Item> => {
      const link = `proof:${kind}:${String(id)}`;
      const found = [...(await rows(kind)).values()].find(
        (row) =>
          row.source_id === link || row.properties["canonical_key"] === link,
      );
      assert.ok(found, `no row for ${link}`);
      return found;
    };
    const change = async (
      kind: "book" | "list",
      id: number | string,
      properties: Record<string, unknown>,
    ) => edit(marfa, await held(kind, id), properties);
    const edgesOf = async (from: string, type: string) => {
      const { data, error } = await marfa.GET("/items/{id}/edges", {
        params: { path: { id: from }, query: { edge_type: type } },
      });
      assert.ok(data, JSON.stringify(error));
      return data.data.filter((edge) => edge.from_id === from);
    };
    const joined = async (from: string, type: string) =>
      (await edgesOf(from, type)).map((edge) => edge.to_id).sort();
    const connect = async (from: string, to: string) => {
      const { error, response } = await marfa.POST("/edges", {
        body: { from_id: from, to_id: to, edge_type: inCollection },
      });
      assert.ok(response.ok, JSON.stringify(error));
    };
    const disconnect = async (from: string, type: string) => {
      for (const { id } of await edgesOf(from, type)) {
        const { error, response } = await marfa.DELETE("/edges/{id}", {
          params: { path: { id } },
        });
        assert.ok(response.ok, JSON.stringify(error));
      }
    };
    const sessionsOf = async (id: string) => {
      const { data, error } = await marfa.GET(
        "/items/{id}/tables/{table}/rows",
        { params: { path: { id, table: "reading_sessions" } } },
      );
      assert.ok(data, JSON.stringify(error));
      return data.data;
    };
    const saved = async () => {
      const { id } = await registration(own, keyId);
      const { data, error } = await own.GET("/connectors/{id}/state", {
        params: { path: { id } },
      });
      assert.ok(data, JSON.stringify(error));
      return { id, ...data };
    };
    const problems = async () => (await saved()).problems;
    // The EPUB's file is at an address only Readwise serves, so its content stays pending.
    const clean = async () => {
      assert.deepEqual(
        Object.entries(await problems()).filter(
          ([condition]) => !condition.startsWith("readwise:content"),
        ),
        [],
      );
    };
    /** What Books was asked to change since this was last called. */
    const sent = () =>
      vendor.writes
        .splice(0)
        .filter(({ path }) => path.startsWith(root))
        .map(({ method, path, body }) => ({
          ask: `${method} ${path.slice(root.length)}`,
          body,
        }));
    const asked = () =>
      vendor.requests.splice(0).filter((line) => line.includes(` ${root}`));
    /** Makes every book and list noted as missing missing for that much longer, and the last read of the library that much older. */
    const age = async (ms: number): Promise<void> => {
      const { id, state } = await saved();
      const earlier = (at: string) =>
        new Date(Date.parse(at) - ms).toISOString();
      const aged = JSON.parse(JSON.stringify(state), (name, value: unknown) =>
        name === "missing"
          ? Object.fromEntries(
              Object.entries(value as Record<string, string>).map(
                ([link, at]) => [link, earlier(at)],
              ),
            )
          : name === "readAt"
            ? earlier(value as string)
            : value,
      ) as Record<string, unknown>;
      assert.notDeepEqual(aged, state);
      const params = { path: { id } };
      const body = { process: "proof" };
      assert.ok(
        (await own.POST("/connectors/{id}/hold", { params, body })).data,
      );
      const put = await own.PUT("/connectors/{id}/state", {
        params,
        body: { ...body, state: aged },
      });
      assert.ok(put.data, JSON.stringify(put.error));
      await own.DELETE("/connectors/{id}/hold", {
        params: { ...params, query: body },
      });
    };
    /** Frees the connector where a process ended and could not, as if its hold had lapsed. */
    const release = async (): Promise<void> => {
      const taken = proxy.requests.findLast(({ path }) =>
        path.endsWith("/hold"),
      );
      const { id } = await registration(own, keyId);
      await own.DELETE("/connectors/{id}/hold", {
        params: {
          path: { id },
          query: { process: String(taken?.input["process"]) },
        },
      });
    };
    /** Runs until one ends well, each after Marfa takes requests again, and answers how many that took. */
    const finish = async (): Promise<number> => {
      for (let runs = 1; ; runs += 1) {
        const { code, output } = await runner.run(["--once"]);
        if (code === 0) return runs;
        assert.match(output, /rate_limited/);
        assert.ok(runs < 10, output);
        while ((await own.GET("/connectors")).response.status === 429)
          await setTimeout(windowSeconds * 1000);
        await release();
      }
    };
    /** A run killed outright where `arm` says, its hold released. */
    const killed = async (
      arm: (reached: () => Promise<never>) => void,
    ): Promise<void> => {
      const { code } = await runner.stopped(
        ["--once"],
        () =>
          new Promise((done) => {
            arm(() => {
              done();
              return new Promise<never>(() => undefined);
            });
          }),
        "SIGKILL",
      );
      assert.equal(code, null, "the run ended before it was killed");
      delete vendor.hooks.landed;
      proxy.before = () => undefined;
      await release();
    };

    // The proof makes in a minute the runs of an hour or more.
    await requestLimit(1_000_000);
    // A second source and highlight stay, since the archive hold keeps the last of a kind.
    const kindle = {
      user_book_id: 1,
      source: "kindle",
      title: "The Salt Road: A Novel",
      author: "Ines Varga",
      asin: "B0PROOF001",
      highlights: [{ id: 11, text: "The first passage" }],
    };
    vendor.sources.push(kindle);
    vendor.documents.set("doc-epub", {
      id: "doc-epub",
      category: "epub",
      title: "Tides of Glass",
      author: "Omar Field",
      location: "new",
      html_content: "<article><p>Kept whole</p></article>",
      updated_at: new Date().toISOString(),
    });
    const train = books.list("For the train", "Short ones");
    const salt = books.book({
      title: "The Salt Road",
      author: "Ines Varga",
      status: "paused",
      rating: 4.5,
      review: "Kept me up.",
      note: "Lent to Sam",
      progress: 0.4,
      list_ids: [train.id],
      product: {
        id: "product-salt",
        asin: kindle.asin,
        isbn: "9780000000019",
        language_code: "eng",
      },
    });
    const tides = books.book({
      title: "Tides of Glass",
      author: "Omar Field",
      status: "currently_reading",
      creation_origin: "uploaded_ebook",
    });
    const namesake = books.book({
      title: "Tides of Glass",
      author: "Omar Field",
    });
    books.session({ book_id: salt.id });
    books.turnedOn.add("paused");

    await check(
      "readwise books: a first read brings books, a list and a reading session, joined to the list and to their highlights by a shared ID or a Reader upload, and never by a title alone",
      async () => {
        await times(2);
        const [book, upload, other, list] = [
          await held("book", salt.id),
          await held("book", tides.id),
          await held("book", namesake.id),
          await held("list", train.id),
        ];
        await installedAsKindOf(marfa, "readwise.book", "core.media.book", [
          book,
          upload,
        ]);
        await installedAsKindOf(marfa, "readwise.list", "core.collection", [
          list,
        ]);
        const expected = {
          title: "The Salt Road",
          shelf: "paused",
          progress: "started",
          readwise_rating: 4.5,
          rating: 5,
          review: "Kept me up.",
          notes: "Lent to Sam",
          reading_progress: 0.4,
          language: "en",
        };
        for (const [field, value] of Object.entries(expected))
          assert.deepEqual(book.properties[field], value, field);
        assert.deepEqual(await joined(book.id, inCollection), [list.id]);
        const sources = [...(await rows("source")).values()];
        const sourceOf = (title: string) =>
          sources.find((row) => row.properties["title"] === title)?.id;
        assert.deepEqual(await joined(book.id, highlightsIn), [
          sourceOf(kindle.title),
        ]);
        assert.deepEqual(await joined(upload.id, highlightsIn), [
          sourceOf("Tides of Glass"),
        ]);
        assert.deepEqual(await joined(other.id, highlightsIn), []);
        const [session] = await sessionsOf(book.id);
        assert.equal(session?.values["total_time_seconds"], 1_800);
        await clean();
        assert.deepEqual(sent(), []);
        return "a book's fields and both pairs, its list, its session and its source; the second book of that title joined to nothing";
      },
    );
    await check(
      "readwise books: an unchanged run changes no row, sends nothing and asks Books three things",
      async () => {
        await once();
        asked();
        const before = [...(await rows("book")), ...(await rows("list"))];
        await once();
        assert.deepEqual(
          [...(await rows("book")), ...(await rows("list"))],
          before,
        );
        assert.deepEqual(sent(), []);
        const requests = asked();
        assert.equal(requests.length, 3, requests.join("\n"));
        return "identical rows; one read each of the books, the lists and the sessions";
      },
    );
    await check(
      "readwise books: with Books off nothing is asked of it and an edit stays where it is, unsent even once Books is on, where the next edit is sent",
      async () => {
        const off = { readwise_books: false };
        await once(off);
        await change("book", salt.id, { review: "Written with it off." });
        await change("list", train.id, { title: "Renamed with it off" });
        asked();
        await once(off);
        assert.deepEqual(asked(), []);
        const row = await held("book", salt.id);
        assert.equal(row.properties["review"], "Written with it off.");
        await times(2);
        assert.deepEqual(sent(), []);
        assert.equal(salt.review, "Kept me up.");
        assert.equal(train.name, "For the train");
        await change("book", salt.id, { review: "Written with it on." });
        await once();
        assert.deepEqual(sent(), [
          {
            ask: "PATCH books",
            body: { items: [{ id: salt.id, review: "Written with it on." }] },
          },
        ]);
        assert.notDeepEqual(asked(), []);
        return "no request with it off, the edits kept in Marfa and never sent, and one made with it on sent";
      },
    );
    await check(
      "readwise books: an edit goes to Books once and a change there comes back, with the private note kept in Marfa",
      async () => {
        await change("book", salt.id, {
          shelf: "finished",
          started_reading_at: "2026-11-02T19:00:00Z",
          finished_reading_at: "2026-12-01",
          manual_total_pages: 212,
          notes: "Mine to keep",
        });
        await times(2);
        assert.deepEqual(sent(), [
          {
            ask: "PATCH books",
            body: {
              items: [
                {
                  id: salt.id,
                  status: "finished",
                  started_reading_at: "2026-11-02T19:00:00Z",
                  finished_reading_at: "2026-12-01T12:00:00Z",
                  manual_total_pages: 212,
                },
              ],
            },
          },
        ]);
        Object.assign(salt, {
          review: "Better the second time.",
          note: "A later note",
        });
        Object.assign(train, { name: "For a long train" });
        await once();
        const { properties } = await held("book", salt.id);
        assert.equal(properties["progress"], "finished");
        assert.equal(properties["review"], "Better the second time.");
        assert.equal(properties["notes"], "Mine to keep");
        assert.equal(properties["readwise_note"], "A later note");
        await change("book", salt.id, { review: "Mine again." });
        await once();
        assert.equal(salt.review, "Mine again.");
        assert.equal(salt.note, "A later note");
        sent();
        await once();
        assert.deepEqual(sent(), []);
        await clean();
        return "one request for one edit, a review both ways, and Books' later note beside the person's own";
      },
    );
    await check(
      "readwise books: of two fields that say one thing the plainer one sends only what it changes, so a paused book stays paused and 4.5 stays 4.5",
      async () => {
        books.shelve(tides, "paused");
        tides.rating = 4.5;
        await once();
        await change("book", tides.id, { progress: null, rating: null });
        await change("book", tides.id, {
          progress: "started",
          rating: 5,
          review: "So far.",
        });
        await once();
        assert.deepEqual(
          [tides.status, tides.rating, tides.review],
          ["paused", 4.5, "So far."],
        );
        await change("book", tides.id, { progress: "abandoned", rating: 3 });
        await once();
        assert.deepEqual([tides.status, tides.rating], ["did_not_finish", 3]);
        const { properties } = await held("book", tides.id);
        assert.equal(properties["shelf"], "did_not_finish");
        assert.equal(properties["readwise_rating"], 3);
        await clean();
        return "paused and 4.5 left alone by started and 5, then Did Not Finish and 3 from abandoned and 3";
      },
    );
    await check(
      "readwise books: where Books refuses one field the rest is sent, and the field says why until it is changed",
      async () => {
        await change("book", namesake.id, {
          shelf: "interested",
          review: "Half of it.",
        });
        await once();
        assert.deepEqual(
          [namesake.status, namesake.review],
          ["want_to_read", "Half of it."],
        );
        const why = Object.values(await problems()).join("\n");
        assert.match(why, /Turn on the interested shelf/);
        assert.equal(
          (await held("book", namesake.id)).properties["shelf"],
          "interested",
        );
        await change("book", namesake.id, { shelf: "currently_reading" });
        await once();
        assert.equal(namesake.status, "currently_reading");
        await clean();
        return "the review landed, the shelf was refused in Books' own words, and a shelf it takes cleared the condition";
      },
    );
    await check(
      "readwise books: a book made in Marfa is made in Books with what was filled in, one Books has is taken and not made, and a lost answer makes no second",
      async () => {
        sent();
        const before = books.books.length;
        const made = await create(marfa, "readwise.book", {
          title: "A Field of Lanterns",
          author: "Mara Quill",
          shelf: "finished",
          readwise_rating: 4.25,
        });
        await times(2);
        const taken = await create(marfa, "readwise.book", {
          title: "The Quiet Orchard",
          isbn: "9780000000026",
        });
        const quiet = books.book({
          title: "The Quiet Orchard",
          product: { id: "product-quiet", isbn: "9780000000026" },
        });
        await times(2);
        assert.equal(
          (await item(marfa, taken.id)).properties["canonical_key"],
          `proof:book:${String(quiet.id)}`,
        );
        assert.equal(books.books.length, before + 2);
        const lost = await create(marfa, "readwise.book", {
          title: "Nine Small Rivers",
          author: "Theo Marsh",
          shelf: "want_to_read",
        });
        vendor.fail("lost", /^POST .*\/books$/);
        await times(3);
        assert.equal(books.books.length, before + 3);
        const lanterns = books.books.find(
          (one) => one.title === "A Field of Lanterns",
        );
        assert.deepEqual(
          [lanterns?.status, lanterns?.rating],
          ["finished", 4.25],
        );
        for (const { id } of [made, lost])
          assert.match(
            String((await item(marfa, id)).properties["canonical_key"]),
            /^proof:book:\d+$/,
          );
        assert.equal((await rows("book")).size, books.books.length);
        await clean();
        return "one book each, linked to its row";
      },
    );
    await check(
      "readwise books: the bin moves a book to the deleted shelf, a restore brings it back to its shelf, and a purge leaves it deleted",
      async () => {
        const { id } = await held("book", tides.id);
        await trash(marfa, id);
        await once();
        assert.equal(tides.status, "deleted");
        await restore(marfa, id);
        await times(2);
        assert.equal(tides.status, "did_not_finish");
        assert.equal((await item(marfa, id)).state, "active");
        await trash(marfa, id);
        await once();
        await purge(marfa, id);
        await times(2);
        assert.equal(tides.status, "deleted");
        assert.equal(
          (await rows("book")).has(`proof:book:${String(tides.id)}`),
          false,
        );
        await clean();
        return "deleted, did_not_finish again, then deleted and gone from Marfa";
      },
    );
    await check(
      "readwise books: a list made in Marfa is made, filled and emptied in Books, and one deleted from Marfa is restored with its books",
      async () => {
        const made = await create(marfa, "readwise.list", { title: "Winter" });
        const [first, second] = [
          await held("book", salt.id),
          await held("book", namesake.id),
        ];
        await connect(first.id, made.id);
        await connect(second.id, made.id);
        await times(2);
        const winter = () =>
          books.lists.filter(({ name }) => name === "Winter");
        const at = () => winter()[0]?.id ?? "";
        assert.equal(winter().length, 1);
        assert.ok(salt.list_ids.includes(at()));
        assert.ok(namesake.list_ids.includes(at()));
        await disconnect(second.id, inCollection);
        await once();
        assert.deepEqual(namesake.list_ids, []);
        const gone = at();
        await trash(marfa, made.id);
        await once();
        assert.equal(winter().length, 0);
        assert.equal((await item(marfa, first.id)).state, "active");
        await restore(marfa, made.id);
        await times(3);
        assert.equal(winter().length, 1);
        assert.notEqual(at(), gone);
        assert.ok(salt.list_ids.includes(at()));
        assert.equal((await item(marfa, made.id)).state, "active");
        assert.ok(
          (await joined(first.id, inCollection)).includes(made.id),
          "the restored list lost its book in Marfa",
        );
        await clean();
        return "one list, its books put on and taken off, and made again under a new ID with the book it held";
      },
    );
    await check(
      "readwise books: a connection a person removes between a book and its highlights stays removed",
      async () => {
        const { id } = await held("book", salt.id);
        assert.equal((await joined(id, highlightsIn)).length, 1);
        await disconnect(id, highlightsIn);
        await times(3);
        assert.deepEqual(await joined(id, highlightsIn), []);
        await clean();
        return "not drawn again in three runs";
      },
    );
    await check(
      "readwise books: a book missing from one read stays, one still missing hours later is archived, and an empty answer archives nothing",
      async () => {
        const [gone, back] = [
          books.book({ title: "Gone for Good" }),
          books.book({ title: "Gone for a Moment" }),
        ];
        await once();
        const all = [...books.books];
        books.books.splice(
          0,
          Infinity,
          ...all.filter((one) => one !== gone && one !== back),
        );
        await once();
        for (const { id } of [gone, back])
          assert.equal((await held("book", id)).state, "active");
        books.books.push(back);
        await once();
        await age(7 * hourMs);
        await once();
        assert.equal((await held("book", gone.id)).state, "archived");
        assert.equal((await held("book", back.id)).state, "active");
        books.books.pop();
        await once();
        await age(7 * hourMs);
        const kept = [...books.books.splice(0), back];
        const lists = books.lists.splice(0);
        await times(2);
        const states = [
          ...(await rows("book")).values(),
          ...(await rows("list")).values(),
        ].filter(({ state }) => state === "archived");
        assert.deepEqual(
          states.map(({ source_id: id }) => id),
          [`proof:book:${String(gone.id)}`],
        );
        books.books.push(...kept);
        books.lists.push(...lists);
        await once();
        await clean();
        return "one archived after seven hours, the one that came back kept, and nothing archived by an empty answer, not even a book missing for as long";
      },
    );
    await check(
      "readwise books: an answer it cannot read, a 403 and a 429 each leave Books as it was and say so, while a new highlight and a Reader document land and an edit waits for its turn",
      async () => {
        let next = 100;
        for (const [how, fail] of [
          [
            "unreadable",
            () => {
              vendor.fail("garbled", /^GET .*\/books$/);
            },
          ],
          [
            "403",
            () => {
              vendor.deny(/ \/books\/api\/v1\//);
            },
          ],
          [
            "429",
            () => {
              vendor.fail("throttled", /^GET .*\/books$/);
            },
          ],
        ] as const) {
          const before = await rows("list");
          next += 1;
          await change("book", salt.id, { review: `During a ${how}` });
          kindle.highlights.push({ id: next, text: `Passage ${how}` });
          vendor.documents.set(`doc-${how}`, {
            id: `doc-${how}`,
            category: "article",
            title: `Document ${how}`,
            location: "new",
            html_content: "<article><p>Kept whole</p></article>",
            updated_at: new Date().toISOString(),
          });
          salt.title = `Retitled ${how}`;
          fail();
          await once();
          const raised = await problems();
          assert.match(
            raised["readwise:books"] ?? "",
            /Highlights and Reader are unaffected/,
            how,
          );
          assert.ok(
            [...(await rows("highlight")).values()].some(
              (row) => row.properties["text"] === `Passage ${how}`,
            ),
            `${how}: the highlight did not land`,
          );
          assert.ok(
            [...(await rows("source")).values()].some(
              (row) => row.properties["title"] === `Document ${how}`,
            ),
            `${how}: the document did not land`,
          );
          const row = await held("book", salt.id);
          assert.notEqual(row.properties["title"], salt.title);
          assert.equal(row.state, "active");
          assert.equal(row.properties["review"], `During a ${how}`);
          assert.deepEqual(await rows("list"), before);
          vendor.deny(undefined);
          await times(2);
          assert.equal(salt.review, `During a ${how}`);
          assert.equal(
            (await held("book", salt.id)).properties["title"],
            salt.title,
          );
          await clean();
        }
        return "one condition each time, cleared by the next good run, which also sent the review";
      },
    );
    await check(
      "readwise books: 3,000 books and 2,500 sessions land whole after a run killed midway, with a list whose create was cut off made once",
      async () => {
        const made = await create(marfa, "readwise.list", { title: "Spring" });
        await killed((reached) => {
          vendor.hooks.landed = (line) =>
            line.endsWith("/lists") ? reached() : Promise.resolve();
        });
        const before = books.books.length;
        for (let index = before; index < 3_000; index += 1)
          books.book({ title: `Shelf Book ${String(index)}` });
        const many = books.books.filter(({ status }) => status !== "deleted");
        for (let index = books.sessions.length; index < 2_500; index += 1)
          books.session({ book_id: many[index % 400]?.id ?? 0 });
        let writes = 0;
        await killed((reached) => {
          proxy.before = ({ method, path }) => {
            if (method === "POST" && path === "/items/bulk") writes += 1;
            return writes > 1 ? reached() : undefined;
          };
        });
        const part = (await rows("book")).size;
        assert.ok(part < 3_000, `${String(part)} rows before the kill`);
        await requestLimit(null);
        const runs = await finish();
        await requestLimit(1_000_000);
        await once();
        assert.equal(
          books.lists.filter(({ name }) => name === "Spring").length,
          1,
        );
        assert.equal((await item(marfa, made.id)).state, "active");
        const all = [...(await rows("book")).values()];
        const links = new Set(
          all.map((row) => row.properties["canonical_key"]),
        );
        const active = all.filter(({ state }) => state === "active");
        assert.equal(links.size, all.length);
        assert.equal(active.length, many.length);
        let sessions = 0;
        const read = new Set(
          books.sessions.map(({ book_id: id }) => `proof:book:${String(id)}`),
        );
        for (const row of active)
          if (read.has(String(row.properties["canonical_key"])))
            sessions += (await sessionsOf(row.id)).length;
        assert.equal(sessions, 2_500);
        await clean();
        return `${String(part)} books when it was killed, then ${String(active.length)} once each with ${String(sessions)} sessions, in ${String(runs)} runs where Marfa takes 4,000 requests at a time`;
      },
    );
    await check(
      "readwise books: a book whose kind the owner maps onto core.media.book, which has no shelf, goes back to its shelf when it is restored from the bin",
      async () => {
        await mapKind(url, "readwise", "book", "core.media.book", ["title"]);
        const book = books.book({ title: "Mapped Book", status: "finished" });
        await age(hourMs);
        await once();
        const row = [...(await rowsOf(marfa, "core.media.book")).values()].find(
          ({ properties }) => properties["title"] === "Mapped Book",
        );
        assert.ok(row, "no mapped book");
        assert.equal(row.properties["shelf"], undefined);
        await trash(marfa, row.id);
        await once();
        assert.equal(book.status, "deleted");
        await restore(marfa, row.id);
        await once();
        assert.equal(book.status, "finished");
        return "on the deleted shelf while in the bin, then finished again";
      },
    );
  } finally {
    await proxy.stop();
    await vendor.close();
  }
}
