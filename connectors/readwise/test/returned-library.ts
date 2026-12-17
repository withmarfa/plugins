import { fixture } from "./support.js";

export type Run = Awaited<ReturnType<typeof fixture>>;
export type Vendor = Run["vendor"];

export const highlightType = "readwise.highlight";
export const excerpt = "excerpt-of";
export const day = 24 * 60 * 60 * 1000;

export interface Shape {
  settings?: Record<string, unknown>;
  incremental?: boolean;
  pageSize?: number;
  sources?: number;
  each?: number;
  addresses?: boolean | "shared";
}

/** An app's highlights over many sources; without `addresses` they look as Kindle's do, and with shared ones as those marked on a web page. */
export async function library({
  settings = {},
  incremental = false,
  pageSize = Infinity,
  sources = 4,
  each = 20,
  addresses = true,
}: Shape = {}) {
  const run = await fixture(settings, incremental, pageSize);
  const own: Vendor["sources"] = [];
  for (let at = 0; at < sources; at++)
    own.push({
      user_book_id: 100 + at,
      source: addresses ? "podcasts" : "kindle",
      title: `Episode ${String(at)}`,
      author: "A. Speaker",
      category: addresses ? "podcasts" : "books",
      updated_at: "2026-09-01T09:00:00Z",
      highlights: Array.from({ length: each }, (_, index) => {
        const id = 1_000 + at * each + index;
        return {
          id,
          text: `The passage numbered ${String(id)} that the app first sent`,
          color: "yellow",
          location: addresses === "shared" ? null : index * 10,
          location_type: addresses ? "time_offset" : "location",
          highlighted_at: new Date(
            Date.parse("2026-08-01T09:00:00Z") + id * 60_000,
          ).toISOString(),
          created_at: "2026-09-01T09:00:00Z",
          updated_at: "2026-09-01T09:00:00Z",
          ...(addresses && {
            url:
              addresses === "shared"
                ? `https://app.example/page/${String(at)}`
                : `https://app.example/snip/${String(id)}`,
          }),
        };
      }),
    });
  const { vendor, marfa } = run;
  if (settings["readwise_reader"] !== true) {
    vendor.sources.splice(0, Infinity);
    vendor.documents.clear();
  }
  vendor.sources.push(...own);
  const progress = () =>
    (marfa.connectorState?.["state"] as Record<string, unknown> | undefined)?.[
      "export"
    ] as Record<string, unknown> | undefined;
  return {
    ...run,
    settings,
    progress,
    row: (id: number) => marfa.row(`primary:highlight:${String(id)}`),
    live: (id: number) =>
      vendor.sources
        .flatMap(({ highlights }) => highlights)
        .find((one) => one.id === id && one.is_deleted !== true),
    /** Runs until the export has been read to its end. */
    walk: async (): Promise<number> => {
      for (let runs = 1; runs < 9; runs++) {
        await run.once();
        if (progress()?.["walk"] === undefined) return runs;
      }
      throw new Error("The export was never read to its end");
    },
    /** Makes the next run read the whole export, as it does once a day. */
    nextDay: () => {
      const saved = progress();
      if (saved !== undefined)
        saved["fullAt"] = new Date(Date.now() - 2 * day).toISOString();
    },
  };
}
export type Library = Awaited<ReturnType<typeof library>>;

export const linkedId = (properties: Record<string, unknown>) =>
  Number(/:highlight:(\d+)$/.exec(String(properties["canonical_key"]))?.[1]);

/** What a person sees of every highlight and source, without the IDs Readwise gives. */
export function seen({ marfa }: Library) {
  return marfa.rows
    .filter(({ type }) => type === highlightType || type === "readwise.source")
    .map(({ id, type, state, properties: held }) => ({
      id,
      type,
      state,
      text: held["text"],
      note: held["note"],
      color: held["color"],
      title: held["title"],
      tags: [...(marfa.tags.get(id) ?? [])].sort(),
      under: marfa.edges
        .filter((edge) => edge.from_id === id && edge.edge_type === excerpt)
        .map((edge) => edge.to_id),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export const problems = ({ marfa }: Run) =>
  Object.keys(marfa.problems.get("readwise") ?? {});

/** A small library whose rows are named by the highlight each first held. */
export async function few(shape: Shape = {}) {
  const run = await library({ sources: 1, each: 4, ...shape });
  await run.walk();
  const ids = new Map(
    run.rows(highlightType).map((row) => [linkedId(row.properties), row.id]),
  );
  return {
    ...run,
    id: (highlight: number): string => {
      const id = ids.get(highlight);
      if (id === undefined) throw new Error(`no row of ${String(highlight)}`);
      return id;
    },
    held: (highlight: number) => run.marfa.byId(ids.get(highlight) ?? ""),
    /** Every highlight deleted and sent again, then read whole. */
    returns: async (): Promise<number[]> => {
      run.vendor.deleteSent(true);
      const live = run.vendor.sendAgain();
      run.nextDay();
      await run.walk();
      return live;
    },
    source: () => {
      const [one] = run.vendor.sources;
      if (one === undefined) throw new Error("no source");
      return one;
    },
  };
}
export const first = (id: number) =>
  `The passage numbered ${String(id)} that the app first sent`;
export const sendings = (vendor: Vendor) =>
  vendor.writes.map(({ method, path }) => `${method} ${path}`);

/**
 * A library as v0.0.33 left it once an app had deleted and sent every
 * highlight again: the deleted ones archived, and each copy a row of its own.
 */
export async function doubled(
  shape: Shape = {},
  retitled?: (index: number) => boolean,
) {
  const run = await few(shape);
  const { marfa, vendor } = run;
  const settled = async () => {
    run.nextDay();
    await run.walk();
  };
  // This version would know the copies, so it first reads each as another highlight.
  const copies = vendor.sendAgain(retitled).map((id) => {
    const one = run.live(id);
    if (one === undefined) throw new Error("no copy");
    return { one, sent: { ...one } };
  });
  for (const { one } of copies)
    Object.assign(one, {
      text: `Not yet read ${String(one.id)}`,
      url: null,
      location: null,
      highlighted_at: "2026-07-01T09:00:00Z",
    });
  await settled();
  for (const { one, sent } of copies)
    Object.assign(one, sent, { updated_at: new Date().toISOString() });
  vendor.deleteSent();
  await settled();
  const fields = ["readwise_source", "readwise_replaced"];
  for (const row of run.rows(highlightType))
    for (const held of [
      row.properties,
      ...["vendor", "marfa"].map(
        (side) =>
          marfa.agreements.get(row.id)?.record[side] as Record<string, unknown>,
      ),
    ])
      for (const field of fields) Reflect.deleteProperty(held, field);
  const state = marfa.connectorState;
  const saved = run.progress();
  if (state === undefined || saved === undefined) throw new Error("no state");
  state["carried"] = {
    [highlightType]: { on: false },
    "readwise.source": { on: false },
  };
  for (const field of ["finished", "returned", "kept", "gone", "ownSources"])
    Reflect.deleteProperty(saved, field);
  saved["shape"] = "released";
  return {
    ...run,
    /** The row of the copy of a highlight, by the ID the highlight first had. */
    copyOf: (highlight: number): string => {
      const at = copies[highlight - 1_000];
      if (at === undefined) throw new Error(`no copy of ${String(highlight)}`);
      return run.row(at.one.id).id;
    },
  };
}
