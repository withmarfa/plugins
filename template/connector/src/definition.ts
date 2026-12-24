import {
  defineConnector,
  holdLimit,
  LinkTaken,
  Refused,
  SettingsRefused,
  Unreachable,
  type Change,
  type Item,
  type SettingsDeclaration,
  type TypeDefinition,
  type WatchContext,
} from "@withmarfa/connector";
import { guardedFetch, providerAddress } from "@withmarfa/connector/fetch";
import exampleItem from "./example.item.json" with { type: "json" };

interface VendorItem {
  id: string;
  title?: string;
  url?: string;
  note?: string;
  created: string;
  updated?: string;
  deleted?: boolean;
}

const defaultTimeoutMs = 30_000;

const vendorOrigin = "https://api.example.com";

function endpoint(value: string) {
  return providerAddress(value, "example_url", vendorOrigin);
}

class NotTaken extends Error {
  constructor(readonly status: number | undefined) {
    super(
      status === undefined
        ? "the example vendor did not answer"
        : `the example vendor answered ${String(status)}`,
    );
  }
}

// A write the vendor did not take: a failure that may pass waits for the next
// run, a permanent one for the row to change. A refused token stays thrown and
// stops the connector.
function undelivered(error: unknown, item: Item, signal: AbortSignal): unknown {
  if (signal.aborted) return error;
  if (error instanceof LinkTaken) return new Refused(error.message);
  if (!(error instanceof NotTaken)) return error;
  const { status } = error;
  // Another token, or access given at the vendor, lets the same change through.
  if (status === 403)
    return new Unreachable(`${error.message} to the change to ${item.id}`);
  return status === undefined || status === 429 || status >= 500
    ? new Unreachable(error.message, { scope: "the example vendor" })
    : new Refused(error.message);
}

interface VendorEnv {
  readonly example_url: string;
  readonly example_token: string;
  readonly example_timeout_ms: number;
}

// The kit's guarded fetch refuses a longer time limit.
const longestTimeoutMs = 2_147_483_647;

function timeoutOf(milliseconds: number): number {
  if (
    !Number.isInteger(milliseconds) ||
    milliseconds < 1 ||
    milliseconds > longestTimeoutMs
  ) {
    throw new Error(
      `example_timeout_ms is not a whole number of milliseconds from 1 to ${String(longestTimeoutMs)}`,
    );
  }
  return milliseconds;
}

// A stop is the kit's, and passes as it is; any other failure to get an answer,
// a timeout included, is the vendor not answering.
function unanswered(error: unknown, signal: AbortSignal): unknown {
  return signal.aborted ? error : new NotTaken(undefined);
}

const listPath = "items";

const pathOf = (id: string): string => `items/${encodeURIComponent(id)}`;

// The time limit covers the body too. A vendor that does not answer in time is
// `NotTaken` with no status, the same transient failure as a dropped
// connection.
async function call(
  env: VendorEnv,
  signal: AbortSignal,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const vendor = endpoint(env.example_url);
  // `new URL(path, base)` drops the base's last segment unless the base ends in
  // a slash.
  if (!vendor.url.pathname.endsWith("/")) vendor.url.pathname += "/";
  let response: Response;
  try {
    response = await guardedFetch(new URL(path, vendor.url), {
      ...vendor.reach,
      method,
      headers: {
        Authorization: `Bearer ${env.example_token}`,
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...headers,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal,
      timeoutMs: timeoutOf(env.example_timeout_ms),
    });
  } catch (error) {
    throw unanswered(error, signal);
  }
  const { status } = response;
  // Until the owner sets a new token, the vendor refuses the rest too. A 403 on
  // the list, a create's included, is taken as the token's, and one on an item
  // as that item's: read in your vendor's answer which it is.
  if (status === 401 || (status === 403 && path === listPath)) {
    throw new SettingsRefused(
      `the example vendor refused example_token (${String(status)}), so set a new one`,
    );
  }
  if (!response.ok) throw new NotTaken(status);
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw unanswered(error, signal);
  }
  return text === "" ? undefined : (JSON.parse(text) as unknown);
}

async function listed(
  env: VendorEnv,
  signal: AbortSignal,
): Promise<{ account: string; items: VendorItem[] }> {
  return (await call(env, signal, "GET", listPath)) as {
    account: string;
    items: VendorItem[];
  };
}

async function itemOf(
  env: VendorEnv,
  signal: AbortSignal,
  id: string,
): Promise<VendorItem | undefined> {
  try {
    return (await call(env, signal, "GET", pathOf(id))) as VendorItem;
  } catch (error) {
    if (error instanceof NotTaken && error.status === 404) return undefined;
    throw error;
  }
}

function linkOf(item: Pick<Item, "properties">): string | undefined {
  const id = item.properties["example_id"];
  return typeof id === "string" && id !== "" ? id : undefined;
}

// The owner's mapping can leave a field out of the row, so a field the row lacks
// is empty only where the change's `changed` or the context's `written` names it.
function bodyOf(item: Item, fields: Iterable<string>): Record<string, unknown> {
  const named = new Set(fields);
  return Object.fromEntries(
    ["title", "url", "note"]
      .filter((field) => named.has(field))
      .map((field) => [field, item.properties[field] ?? null]),
  );
}

type Writing = Pick<
  WatchContext<SettingsDeclaration>,
  "setLink" | "signal" | "written"
> & { readonly env: VendorEnv };

// The vendor answers a key it has seen with the item the first try made, so a
// create sent again makes no second one. A refused create made nothing, so the
// next takes a key of its own.
async function posted(
  { item, refused }: Change,
  key: string,
  { env, signal, written }: Writing,
): Promise<string> {
  const body = bodyOf(item, written(exampleItem.id));
  const made = (await call(env, signal, "POST", listPath, body, {
    "Idempotency-Key": refused === undefined ? key : `${key}:${refused}`,
  })) as { id: string };
  return made.id;
}

async function make(
  change: Change,
  key: string,
  context: Writing,
): Promise<void> {
  const { item, attempted } = change;
  const id = await posted(change, key, context);
  // Linked first, so what follows changes this item and never makes another. A
  // retried create may be answered with the first try's values, so it is brought
  // up to date.
  await context.setLink(item, id);
  if (attempted === undefined) return;
  const body = bodyOf(item, context.written(exampleItem.id));
  await call(context.env, context.signal, "PUT", pathOf(id), body);
}

// Replace the type file, the settings, `run`, `preflight` and `onChange`. A
// read-only connector leaves out `preflight`, `onChange` and `link_field`.
export function connector() {
  // Whether a create of this run got no answer, so the vendor may list an item
  // that no row is linked to yet.
  let unclaimed = false;
  const unmade = (error: unknown, item: Item, signal: AbortSignal): unknown => {
    const failure = undelivered(error, item, signal);
    if (failure instanceof Unreachable) unclaimed = true;
    return failure;
  };

  return defineConnector({
    name: "example",
    // `mark` is an Iconify icon ID from Marfa's sets.
    title: "Example",
    mark: "lucide:box",
    maker: "Example Maker",
    description:
      "Items from the example vendor's list, and changes to them carried back.",
    source: "example",
    // Add `sourceMark` with an icon ID from Marfa's sets where one fits.
    sourceName: "Example",
    // Every type the connector can ever write, in its widest shape: its key
    // writes only these.
    types: [
      {
        name: "item",
        direction: "both",
        // Imported JSON widens strings; the check on start holds the file to
        // the server's types.
        type: exampleItem as TypeDefinition,
        fields: ["example_id", "title", "url", "note"],
        // Asks the owner before a vendor that suddenly has few of its items, as
        // for another account's token, takes their rows with them.
        holdArchives: true,
      },
    ],
    settings: [
      {
        name: "example_url",
        label: "Address of the example vendor",
        kind: "text",
        default: vendorOrigin,
      },
      {
        name: "example_token",
        label: "Access token",
        kind: "text",
        secret: true,
        required: true,
      },
      {
        name: "example_timeout_ms",
        label: "Request timeout in milliseconds",
        kind: "number",
        default: defaultTimeoutMs,
      },
      {
        name: "example_confirm_archives",
        label: "Confirm a large batch of archives",
        kind: "text",
      },
      {
        name: "example_confirm_deletes",
        label: "Confirm a large batch of deletes",
        kind: "text",
      },
    ],
    // One request lists every item. Leave this out where the read grows with the
    // library, and read only what `hints` names.
    readsOnCarry: true,
    // Refuses settings that can be told wrong on sight, naming the setting and
    // never its value. The process exits 4.
    checkEnv(env) {
      endpoint(env.example_url);
      timeoutOf(env.example_timeout_ms);
    },
    async run(context) {
      const { env, signal, log, held, scheduled, unread } = context;
      const { account, items } = await listed(env, signal);
      // The account is part of the source id, so two accounts under one source
      // never share a row.
      const key = (item: VendorItem): string => `${account}:${item.id}`;
      const listing = new Set(items.map((item) => item.id));

      // Read in, what an unanswered create made would make a second row and take
      // the link from the first.
      const known = unclaimed
        ? await context.known(exampleItem.id, [...listing])
        : listing;
      unclaimed = false;
      const found = items.filter(
        (item) => item.deleted === true || known.has(item.id),
      );
      if (found.length < items.length) {
        log.condition(
          "unclaimed",
          `new items wait (${String(items.length - found.length)}), because the example vendor may have made one for a create it did not answer`,
        );
      }

      const gone: string[] = [];
      const unshown: string[] = [];
      const { rows, waiting } = await held(exampleItem.id);
      for (const id of new Set([...rows, ...waiting].map(linkOf))) {
        if (id === undefined || listing.has(id)) continue;
        // A request each, so a run that a change in Marfa starts leaves them, and
        // their edits, to the scheduled one.
        if (!scheduled) {
          unread(exampleItem.id, [id]);
          continue;
        }
        try {
          const item = await itemOf(env, signal, id);
          if (item === undefined) gone.push(id);
          else found.push(item);
        } catch (error) {
          if (!(error instanceof NotTaken)) throw error;
          unshown.push(id);
        }
      }
      if (unshown.length > 0) {
        log.condition(
          "unreadable",
          `the example vendor did not show ${String(unshown.length)} ${unshown.length === 1 ? "item" : "items"} that its list leaves out, so each keeps its row, and an edit of it waits`,
        );
      }

      const live = found.filter((item) => item.deleted !== true);
      const untitled = live.filter((item) => item.title === undefined);
      if (untitled.length > 0) {
        log.condition(
          "untitled",
          untitled.length === 1
            ? "an item has no title and is left out"
            : `${String(untitled.length)} items have no title and are left out`,
        );
      }
      // An edit sent over an item this run did not hand over could replace a
      // newer change at the vendor, so it waits.
      unread(exampleItem.id, [...unshown, ...untitled.map((item) => item.id)]);
      // Every entry carries the link; the kit refuses one without it.
      await context.upsert(
        exampleItem.id,
        live
          .filter((item) => item.title !== undefined)
          .map((item) => ({
            source_id: key(item),
            properties: {
              example_id: item.id,
              title: item.title,
              url: item.url,
              note: item.note,
            },
            occurred_at: item.created,
            changed_at: item.updated,
          })),
      );
      // Archive matches the link value when the type has a `link_field`, else
      // the source id: a read-only copy that drops `link_field` must archive by
      // `key(item)`.
      await context.archive(exampleItem.id, [
        ...gone,
        ...found.filter((item) => item.deleted === true).map(({ id }) => id),
      ]);
    },
    // Counts what this run would delete at the vendor, before anything is sent.
    // What the list leaves out counts too: to look up each could take every
    // request the vendor allows, on every run.
    async preflight({ purges, trashes }, { env, signal, holdDeletes }) {
      const doomed = [...purges, ...trashes].flatMap(({ item, kind }) => {
        const id = linkOf(item);
        return id === undefined ? [] : [{ id, trashed: kind === "trashed" }];
      });
      // No batch this small is held, so nothing is read.
      if (doomed.length <= holdLimit) return;
      const { items } = await listed(env, signal);
      const gone = new Set(
        items.filter((item) => item.deleted === true).map((item) => item.id),
      );
      const deletes = doomed.filter((one) => !gone.has(one.id));
      const present = new Set([...items, ...deletes].map((one) => one.id));
      holdDeletes({
        vendor: "the example vendor",
        things: "items",
        from: [
          {
            where: "in the account",
            size: present.size - gone.size,
            deletes,
          },
        ],
      });
    },
    async onChange(change, context) {
      const { kind, item, changed, attempted, refused } = change;
      const { env, signal } = context;
      // The vendor has no state for a row set aside: only what changed beside
      // it travels.
      if (kind === "archived" && changed.size === 0) return;
      const linked = linkOf(item);
      try {
        if (kind === "trashed" || kind === "purged") {
          // A create that got no answer may have made an item, which its key
          // finds.
          const lost = attempted !== undefined && refused === undefined;
          const id =
            linked ??
            (lost ? await posted(change, item.id, context) : undefined);
          if (id === undefined) return;
          // A trash and a purge can reach the connector together, as the purge
          // alone, so both delete. A 404 is what either asked for.
          await call(env, signal, "DELETE", pathOf(id)).catch(
            (error: unknown) => {
              if (!(error instanceof NotTaken) || error.status !== 404)
                throw error;
            },
          );
        } else if (linked === undefined) {
          await make(change, item.id, context);
        } else {
          await call(env, signal, "PUT", pathOf(linked), {
            ...bodyOf(item, changed),
            ...(kind === "restored" && { deleted: false }),
          });
        }
      } catch (error) {
        throw linked === undefined
          ? unmade(error, item, signal)
          : undelivered(error, item, signal);
      }
    },
    async remake(change, context) {
      const { item } = change;
      const { env, signal } = context;
      const id = linkOf(item);
      if (id === undefined) return false;
      try {
        if ((await itemOf(env, signal, id)) !== undefined) return false;
        // A key of its own, so the vendor does not answer the first create's
        // again.
        await make(change, `${item.id}:${id}`, context);
      } catch (error) {
        throw unmade(error, item, signal);
      }
      return true;
    },
  });
}
