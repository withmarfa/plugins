import {
  defineConnector,
  LinkTaken,
  Refused,
  SettingsRefused,
  Unreachable,
  type Change,
  type Entry,
  type Item,
  type TypeDefinition,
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

// A write the vendor did not take: a transient failure waits for the next run,
// a permanent one, such as an item this account may not change, for the row to
// change. A refused token stays thrown and stops the connector.
function undelivered(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return error;
  if (error instanceof LinkTaken) return new Refused(error.message);
  if (!(error instanceof NotTaken)) return error;
  const { status } = error;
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
  // Every later request would be refused too, until the owner sets a new token.
  if (response.status === 401) {
    throw new SettingsRefused(
      "the example vendor refused example_token (401), so set a new one",
    );
  }
  if (!response.ok) throw new NotTaken(response.status);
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
  return (await call(env, signal, "GET", "items")) as {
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
    return (await call(
      env,
      signal,
      "GET",
      `items/${encodeURIComponent(id)}`,
    )) as VendorItem;
  } catch (error) {
    if (error instanceof NotTaken && error.status === 404) return undefined;
    throw error;
  }
}

// What the vendor says of an item its listing leaves out.
async function lookedUp(
  env: VendorEnv,
  signal: AbortSignal,
  id: string,
): Promise<VendorItem | "gone" | "hidden"> {
  try {
    const found = await itemOf(env, signal, id);
    return found === undefined || found.deleted === true ? "gone" : found;
  } catch (error) {
    if (error instanceof NotTaken && error.status === 403) return "hidden";
    throw error;
  }
}

function linkOf(item: Pick<Item, "properties">): string | undefined {
  const id = item.properties["example_id"];
  return typeof id === "string" && id !== "" ? id : undefined;
}

// The owner's mapping can leave a field out of the row, so a field the row lacks
// is cleared at the vendor only where `changed` names it.
function bodyOf(
  { item, changed }: Pick<Change, "item" | "changed">,
  fields: "every" | "changed",
): Record<string, unknown> {
  return Object.fromEntries(
    ["title", "url", "note"]
      .filter(
        (field) =>
          changed.has(field) ||
          (fields === "every" && item.properties[field] !== undefined),
      )
      .map((field) => [field, item.properties[field] ?? null]),
  );
}

// Replace the type file, the settings, `run`, `preflight` and `onChange`. A
// read-only connector leaves out `preflight`, `onChange` and `link_field`.
export function connector() {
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
    async run({ env, signal, log, upsert, archive, held, unread }) {
      const { account, items } = await listed(env, signal);
      // The account is part of the source id, so two accounts under one source
      // never share a row.
      const key = (item: VendorItem): string => `${account}:${item.id}`;

      const untitled = items.filter(
        (item) => item.deleted !== true && item.title === undefined,
      );
      if (untitled.length > 0) {
        log.condition(
          "untitled",
          untitled.length === 1
            ? "an item has no title and is left out"
            : `${String(untitled.length)} items have no title and are left out`,
        );
      }
      // Every entry carries the link; the kit refuses one without it.
      const entriesOf = (some: readonly VendorItem[]): Entry[] =>
        some
          .filter((item) => item.deleted !== true && item.title !== undefined)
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
          }));
      await upsert(exampleItem.id, entriesOf(items));

      // Archives what the vendor marks deleted, and what it no longer lists and
      // no longer has.
      const gone = items
        .filter((item) => item.deleted === true)
        .map((item) => item.id);
      const known = new Set(items.map((item) => item.id));
      const leftOut: VendorItem[] = [];
      const unreadable: string[] = [];
      const { rows, waiting } = await held(exampleItem.id);
      for (const row of [...rows, ...waiting]) {
        const id = linkOf(row);
        if (id === undefined || known.has(id)) continue;
        const found = await lookedUp(env, signal, id);
        if (found === "gone") gone.push(id);
        else if (found === "hidden") unreadable.push(id);
        else leftOut.push(found);
      }
      await upsert(exampleItem.id, entriesOf(leftOut));
      if (unreadable.length > 0) {
        // An edit sent over an item this run could not read could replace a
        // newer change at the vendor, so it waits.
        unread(exampleItem.id, unreadable);
        log.condition(
          "unreadable",
          `the example vendor refused to show ${String(unreadable.length)} ${unreadable.length === 1 ? "item" : "items"}, so each keeps its row, and an edit of it waits`,
        );
      }
      // Archive matches the link value when the type has a `link_field`, else
      // the source id: a read-only copy that drops `link_field` must archive by
      // `key(item)`.
      await archive(exampleItem.id, gone);
    },
    // Counts what this run would delete at the vendor, before anything is sent.
    async preflight({ purges, trashes }, { env, signal, holdDeletes }) {
      const doomed = [...purges, ...trashes].flatMap(({ item, kind }) => {
        const id = linkOf(item);
        return id === undefined ? [] : [{ id, trashed: kind === "trashed" }];
      });
      if (doomed.length === 0) return;
      const { items } = await listed(env, signal);
      const known = new Map(items.map((item) => [item.id, item]));
      const deletes: typeof doomed = [];
      for (const one of doomed) {
        const item = known.get(one.id);
        const gone =
          item === undefined
            ? (await lookedUp(env, signal, one.id)) === "gone"
            : item.deleted === true;
        if (!gone) deletes.push(one);
      }
      const present = new Set([
        ...items.filter((item) => item.deleted !== true).map((item) => item.id),
        ...deletes.map((one) => one.id),
      ]);
      holdDeletes({
        vendor: "the example vendor",
        things: "items",
        from: [{ where: "in the account", size: present.size, deletes }],
      });
    },
    async onChange(change, { env, signal, setLink }) {
      const { kind, item, changed, attempted, refused } = change;
      // The vendor has no state for a row set aside: only what changed beside
      // it travels.
      if (kind === "archived" && changed.size === 0) return;
      const linked = linkOf(item);
      try {
        if (linked === undefined) {
          if (kind === "trashed" || kind === "purged") return;
          const body = bodyOf(change, "every");
          // The row's id is the idempotency key, so a retry after the vendor
          // answered makes no second item; a refused create takes a key of its
          // own.
          const made = (await call(env, signal, "POST", "items", body, {
            "Idempotency-Key":
              refused === undefined ? item.id : `${item.id}:${refused}`,
          })) as { id: string };
          // Linked first, so what follows changes this item and never makes
          // another. A retried create may be answered with the first try's
          // values, so it is brought up to date.
          await setLink(item, made.id);
          if (attempted !== undefined) {
            await call(
              env,
              signal,
              "PUT",
              `items/${encodeURIComponent(made.id)}`,
              body,
            );
          }
          return;
        }
        const path = `items/${encodeURIComponent(linked)}`;
        if (kind === "trashed" || kind === "purged") {
          // A trash and a purge can reach the connector together, as the purge
          // alone, so both delete. A 404 is what either asked for.
          await call(env, signal, "DELETE", path).catch((error: unknown) => {
            if (!(error instanceof NotTaken) || error.status !== 404)
              throw error;
          });
          return;
        }
        await call(env, signal, "PUT", path, {
          ...bodyOf(change, "changed"),
          ...(kind === "restored" && { deleted: false }),
        });
      } catch (error) {
        throw undelivered(error, signal);
      }
    },
    async remake(change, { env, signal, setLink }) {
      const { item, attempted, refused } = change;
      const id = linkOf(item);
      if (id === undefined) return false;
      try {
        if ((await itemOf(env, signal, id)) !== undefined) return false;
      } catch (error) {
        throw undelivered(error, signal);
      }
      const body = bodyOf(change, "every");
      try {
        // A key of its own, so the vendor does not answer the first create or a
        // refused remake's again.
        const made = (await call(env, signal, "POST", "items", body, {
          "Idempotency-Key": `${item.id}:${id}${refused === undefined ? "" : `:${refused}`}`,
        })) as { id: string };
        await setLink(item, made.id);
        if (attempted !== undefined) {
          await call(
            env,
            signal,
            "PUT",
            `items/${encodeURIComponent(made.id)}`,
            body,
          );
        }
      } catch (error) {
        throw undelivered(error, signal);
      }
      return true;
    },
  });
}
