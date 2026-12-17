import { booksOn, fixture } from "../support.js";

export const root = "/books/api/v1/";

/** The fixture with Books on, and what its tests ask of it. */
export async function shelves(settings: Record<string, unknown> = {}) {
  const run = await fixture({ ...booksOn, ...settings });
  const { marfa, vendor } = run;
  marfa.advance(Date.now() - Date.parse("2026-09-25T00:00:00.000Z"));
  const { books } = vendor;
  const row = (id: number) => {
    const found = run
      .rows("readwise.book")
      .find(
        ({ properties }) =>
          properties["canonical_key"] === `primary:book:${String(id)}`,
      );
    if (found === undefined) throw new Error(`no row for book ${String(id)}`);
    return found;
  };
  const listRow = (id: string) => {
    const found = run
      .rows("readwise.list")
      .find(
        ({ properties }) =>
          properties["canonical_key"] === `primary:list:${id}`,
      );
    if (found === undefined) throw new Error(`no row for list ${id}`);
    return found;
  };
  return {
    ...run,
    books,
    row,
    listRow,
    sessions: (id: number) =>
      [
        ...(marfa.tableRows
          .get(row(id).id)
          ?.get("reading_sessions")
          ?.values() ?? []),
      ].map(({ values }) => values),
    /** A book or list a person makes in Marfa. */
    made: (type: "book" | "list", properties: Record<string, unknown>) =>
      marfa.insert(undefined, properties, `readwise.${type}`),
    edit: (id: number, properties: Record<string, unknown>) =>
      marfa.edit(row(id).id, properties),
    /** What Marfa asked Books to change, since it was last asked. */
    sent: () =>
      vendor.writes
        .splice(0)
        .filter(({ path }) => path.startsWith(root))
        .map(({ method, path, body }) => [
          `${method} ${path.slice(root.length)}`,
          ...(Object.keys(body).length > 0 ? [body] : []),
        ]),
    /** Every request to Books, since it was last asked. */
    asked: () =>
      vendor.requests
        .splice(0)
        .filter((line) => line.includes(` ${root}`))
        .map((line) => line.replace(root, "")),
    problems: () => ({ ...marfa.problems.get("readwise") }),
    joined: (from: string, type: string) =>
      marfa.edges
        .filter((edge) => edge.from_id === from && edge.edge_type === type)
        .map((edge) => edge.to_id),
  };
}
export type Shelves = Awaited<ReturnType<typeof shelves>>;
