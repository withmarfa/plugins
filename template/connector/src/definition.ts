import {
  defineConnector,
  holdLimit,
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

const timeoutMs = 30_000;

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
function undelivered(
  error: unknown,
  { kind, item }: Change,
  signal: AbortSignal,
): unknown {
  if (signal.aborted) return error;
  if (error instanceof LinkTaken) return new Refused(error.message);
  if (!(error instanceof NotTaken)) return error;
  const { status } = error;
  // Another token, or access given at the vendor, lets the same edit through. A
  // trash that waited would count toward the hold on every run.
  if (status === 403 && kind !== "trashed" && kind !== "purged")
    return new Unreachable(`${error.message} to the change to ${item.id}`);
  return status === undefined || status === 429 || status >= 500
    ? new Unreachable(error.message, { scope: "the example vendor" })
    : new Refused(error.message);
}

interface VendorEnv {
  readonly example_url: string;
  readonly example_token: string;
}

const listPath = "items";

const pathOf = (id: string): string => `items/${encodeURIComponent(id)}`;

// The time limit covers the body too. A vendor that does not answer in time is
// `NotTaken` with no status, as is a dropped connection.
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
  let text: string;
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
      timeoutMs,
    });
    text = await response.text();
  } catch (error) {
    // A stop is the kit's, and passes as it is.
    throw signal.aborted ? error : new NotTaken(undefined);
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

function linkOf(item: Pick<Item, "properties">): string | undefined {
  const id = item.properties["example_id"];
  return typeof id === "string" && id !== "" ? id : undefined;
}

// Every entry carries the link; the kit refuses one without it.
const entryOf = (item: VendorItem, key: string): Entry => ({
  source_id: key,
  properties: {
    example_id: item.id,
    title: item.title,
    url: item.url,
    note: item.note,
  },
  occurred_at: item.created,
  changed_at: item.updated,
});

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

// Replace the type file, the settings, `run`, `preflight` and `onChange`. A
// read-only connector leaves out `preflight`, `onChange` and `link_field`.
export function connector() {
  // By title, the rows whose create got no answer: the vendor may list what one
  // made before the row is linked to it.
  const unanswered = new Map<unknown, string>();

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
    },
    async run(context) {
      const { env, signal, log, held, scheduled, unread } = context;
      const { account, items } = await listed(env, signal);
      // The account is part of the source id, so two accounts under one source
      // never share a row.
      const key = (item: VendorItem): string => `${account}:${item.id}`;

      // Read in, what an unanswered create made would become a second row and
      // take the link from the first.
      const alike = items.filter(
        (item) => item.deleted !== true && unanswered.has(item.title),
      );
      const known = await context.known(
        exampleItem.id,
        alike.map((item) => item.id),
      );
      const unclaimed = alike.filter((item) => !known.has(item.id));
      if (unclaimed.length > 0) {
        const makers = unclaimed.map((item) => unanswered.get(item.title));
        log.condition(
          "unclaimed",
          `a new item waits where it has the title of a row whose create the example vendor did not answer, because that create may have made it: ${[...new Set(makers)].join(", ")}`,
        );
      }
      unanswered.clear();
      const found = items.filter((item) => !unclaimed.includes(item));

      const listing = new Set(items.map((item) => item.id));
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
          found.push(
            (await call(env, signal, "GET", pathOf(id))) as VendorItem,
          );
        } catch (error) {
          if (!(error instanceof NotTaken)) throw error;
          (error.status === 404 ? gone : unshown).push(id);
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
      await context.upsert(
        exampleItem.id,
        live
          .filter((item) => item.title !== undefined)
          .map((item) => entryOf(item, key(item))),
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
      const hold = (deletes: typeof doomed, size: number) => {
        holdDeletes({
          vendor: "the example vendor",
          things: "items",
          from: [{ where: "in the account", size, deletes }],
        });
      };
      // No batch this small is over the limit, so nothing is read. What is
      // left of a larger one is held all the same.
      if (doomed.length <= holdLimit) {
        hold(doomed, doomed.length);
        return;
      }
      const { items } = await listed(env, signal);
      const gone = new Set(
        items.filter((item) => item.deleted === true).map((item) => item.id),
      );
      const deletes = doomed.filter((one) => !gone.has(one.id));
      const present = new Set([...items, ...deletes].map((one) => one.id));
      hold(deletes, present.size - gone.size);
    },
    async onChange(change, context) {
      const { kind, item, changed, attempted, refused } = change;
      const { env, signal } = context;
      // The vendor has no state for a row set aside: only what changed beside
      // it travels.
      if (kind === "archived" && changed.size === 0) return;
      const linked = linkOf(item);
      const whole = bodyOf(item, context.written(exampleItem.id));
      // The vendor answers a key it has seen with the item the first try made,
      // so a create sent again makes no second one. A refused create made
      // nothing, so the next takes a key of its own.
      const create = async (): Promise<string> => {
        const made = (await call(env, signal, "POST", listPath, whole, {
          "Idempotency-Key":
            refused === undefined ? item.id : `${item.id}:${refused}`,
        })) as { id: string };
        return made.id;
      };
      try {
        if (kind === "trashed" || kind === "purged") {
          // A create that got no answer may have made an item, which its key
          // finds.
          const lost = attempted !== undefined && refused === undefined;
          const id = linked ?? (lost ? await create() : undefined);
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
          const id = await create();
          if (attempted === undefined) {
            await context.setLink(item, id, "id");
            return;
          }
          // A create sent again may be answered with what the first try made,
          // deleted with the row or changed on either side since. It is read
          // before it is linked, since no later try is a create that can settle
          // it. The kit settles the changes, so nothing of the row is written
          // over them here.
          const look = async (): Promise<VendorItem> => {
            const now = (await call(
              env,
              signal,
              "GET",
              pathOf(id),
            )) as VendorItem;
            if (now.deleted === true)
              await call(env, signal, "PUT", pathOf(id), { deleted: false });
            return now;
          };
          // A create sent again after a refusal takes a key of its own, which
          // would make a second item, so a refused look only waits.
          const made = await look().catch((error: unknown) => {
            const failure = undelivered(error, change, signal);
            throw failure instanceof Refused
              ? new Unreachable(
                  `${failure.message} to a look at what the create of ${item.id} made`,
                )
              : failure;
          });
          await context.setLink(item, id, "id");
          context.settleFound(change, entryOf(made, id));
        } else {
          await call(env, signal, "PUT", pathOf(linked), {
            ...bodyOf(item, changed),
            ...(kind === "restored" && { deleted: false }),
          });
        }
      } catch (error) {
        const failure = undelivered(error, change, signal);
        if (linked === undefined && failure instanceof Unreachable)
          unanswered.set(item.properties["title"], item.id);
        throw failure;
      }
    },
  });
}
