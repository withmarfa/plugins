import { expect, it } from "vitest";
import { lastPart, quietRun } from "../../../../kit/test/quiet-run.js";
import { shelves } from "./shelves.js";

const readerOff = "Reader is off";

quietRun({
  setup: "Books on",
  without: { file: readerOff, picture: readerOff },
  undeleted: {
    source: "Books deletes no source",
    highlight: "Books deletes no highlight",
  },
  sizes: [10, 210],
  async hold(size) {
    const run = await shelves();
    run.books.list("Autumn");
    const list = run.books.list("Winter");
    for (let at = 0; at < size; at += 1) {
      const { id } = run.books.book({ list_ids: [list.id] });
      const updated = new Date(Date.UTC(2026, 9, 1, at)).toISOString();
      run.books.session({ book_id: id, updated });
    }
    return {
      marfa: run.marfa,
      run: run.once,
      stop: () => Promise.resolve(),
      remove(kind, id) {
        const named = lastPart(id);
        if (kind === "book")
          run.books.shelve(
            run.books.books.find((one) => String(one.id) === named) ??
              run.books.book(),
            "deleted",
          );
        if (kind === "list")
          run.books.lists.splice(
            run.books.lists.findIndex((one) => one.id === named),
            1,
          );
      },
    };
  },
});

it("goes on where a first run of many books was cut off, and reads none of them again", async () => {
  const run = await shelves();
  const list = run.books.list("Winter");
  const ids = Array.from(
    { length: 250 },
    () => run.books.book({ list_ids: [list.id] }).id,
  );
  /** For each read of the books' connections since last asked, how many of the first 200 and of the rest it names. */
  const connectionReads = () => {
    const first = new Set(ids.slice(0, 200).map((id) => run.row(id).id));
    const rest = new Set(ids.slice(200).map((id) => run.row(id).id));
    return run.marfa.requests
      .splice(0)
      .filter(({ path }) => path === "/items/lookup")
      .map(({ body }) => body as { ids?: string[]; include?: string[] })
      .map(({ ids: named = [], include }) =>
        [first, rest].map((part) =>
          include === undefined ? 0 : named.filter((id) => part.has(id)).length,
        ),
      )
      .filter((counts) => counts.some(Boolean));
  };
  await run.killed("Marfa", () => run.marfa.edges.length > 220);
  expect(connectionReads()).toEqual([
    [200, 0],
    [0, 50],
  ]);
  run.restart();
  await run.once();
  // The first is the read of what changed in Marfa since the run that was cut off.
  expect(connectionReads()).toEqual([
    [200, 0],
    [0, 50],
  ]);
  expect(
    ids.filter(
      (id) => run.joined(run.row(id).id, "in-collection").length !== 1,
    ),
  ).toEqual([]);
  await run.once();
  expect(connectionReads().filter(([first]) => first !== 0)).toEqual([]);
});
