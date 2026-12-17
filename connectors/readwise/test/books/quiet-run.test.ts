import { quietRun } from "../../../../kit/test/quiet-run.js";
import { shelves } from "./shelves.js";

quietRun({
  sizes: [10, 210],
  async hold(size) {
    const run = await shelves();
    const list = run.books.list("Winter");
    for (let at = 0; at < size; at += 1) {
      const { id } = run.books.book({ list_ids: [list.id] });
      const updated = new Date(Date.UTC(2026, 9, 1, at)).toISOString();
      run.books.session({ book_id: id, updated });
    }
    return { marfa: run.marfa, run: run.once, stop: () => Promise.resolve() };
  },
});
