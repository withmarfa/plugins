import {
  Declined,
  Refused,
  Unreachable,
  type Change,
  type DeletingFrom,
  type Entry,
  type Item,
  type JsonValue,
  type OutboundIntent,
  type WatchContext,
} from "@withmarfa/connector";
import {
  RateLimited,
  mapReaderSource,
  properties,
  readerIdentity,
  readerIdOf,
  readingStatus,
  type LeftOut,
  type ReaderDocument,
  type ReaderPage,
  type ReaderReader,
} from "../readwise.js";
import { claimedId, claimsKey, readClaims } from "./claims.js";
import { parseConfig, type ReaderConfig } from "./config.js";
import { date } from "../mapping.js";
import { text } from "../outbound-vendor.js";
import { withReadBack } from "../read-back.js";
import type { settings } from "../settings.js";
import { keepingThumbnail } from "../source-outbound.js";
import { WriteRefused } from "../write-http.js";
import { ReaderWriteClient, type ReaderBody } from "./reader-write-client.js";
type Context = WatchContext<typeof settings>;
interface Plan {
  account: string;
  base: string;
  kind: "update" | "delete" | "source-create" | "source-create-update";
  id: string;
  body: ReaderBody;
  updates: ReaderBody;
  // Whether the create made the document, so a trash or purge that overtakes the rest claims it; one Reader held before is the person's. One that only its address shows may be too.
  made?: boolean | "likeness";
}
interface Settlement {
  account: string;
  base: string;
  kind: "claim";
  id: string;
  body: ReaderBody;
  updates: ReaderBody;
}
const approved = new WeakMap<
  Context,
  { client: ReaderWriteClient; purges: Set<string> }
>();
const sourceFields: Record<string, string> = {
  title: "title",
  author: "author",
  description: "summary",
  notes: "notes",
  reader_location: "location",
  category: "category",
  language: "language",
  published_at: "published_date",
  image_url: "image_url",
  reader_reading_progress: "reading_progress",
};
const locations = ["new", "later", "archive", "feed"];
const categories = ["article", "email", "rss", "pdf", "epub", "tweet", "video"];
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function id(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512)
    return false;
  for (let index = 0; index < value.length; index++)
    if (value.charCodeAt(index) < 32 || value.charCodeAt(index) === 127)
      return false;
  return true;
}
function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}
function body(change: Change): ReaderBody {
  const values: ReaderBody = {};
  const fields =
    change.kind === "created"
      ? Object.keys(change.item.properties)
      : [...change.changed];
  for (const field of fields) {
    const key = sourceFields[field];
    if (key === undefined) continue;
    const value = change.item.properties[field];
    if (key === "reading_progress") {
      if (value == null && change.kind === "created") continue;
      values[key] = typeof value === "number" ? value : 0;
      continue;
    }
    if (value != null && typeof value !== "string")
      throw new Refused(`Reader ${field} must be a string`);
    values[key] = value ?? "";
  }
  validateBody(values, "source");
  return values;
}
function validateBody(
  value: unknown,
  kind: "source" | "source-create",
): asserts value is ReaderBody {
  if (!object(value)) throw new Refused("invalid saved Reader request body");
  const allowed =
    kind === "source-create"
      ? ["url"]
      : [...Object.values(sourceFields), "tags"];
  for (const [key, entry] of Object.entries(value)) {
    if (key === "reading_progress" && kind === "source") {
      if (typeof entry !== "number" || !(entry >= 0 && entry <= 1))
        throw new Refused("Reader takes reading progress from 0 to 1");
      continue;
    }
    if (
      !allowed.includes(key) ||
      (key === "tags"
        ? !Array.isArray(entry) || entry.some((tag) => typeof tag !== "string")
        : typeof entry !== "string")
    )
      throw new Refused("invalid saved Reader request field");
    if (key === "location" && !locations.includes(entry as string))
      throw new Refused("Reader location must be new, later, archive or feed");
    if (key === "category" && !categories.includes(entry as string))
      throw new Refused("unsupported Reader source category");
  }
  if (kind === "source-create") {
    if (typeof value["url"] !== "string")
      throw new Refused("Reader creation needs a stable URL");
    let url: URL;
    try {
      url = new URL(value["url"]);
    } catch {
      throw new Refused("Reader creation needs a stable HTTP URL");
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      throw new Refused("Reader creation needs a stable HTTP URL");
  }
}
function plan(value: unknown, config: ReaderConfig, change: Change): Plan {
  if (
    !object(value) ||
    Object.keys(value).sort().join(",") !==
      (value["kind"] === "source-create-update"
        ? "account,base,body,id,kind,made,updates"
        : "account,base,body,id,kind,updates") ||
    value["account"] !== config.account ||
    value["base"] !== config.readerBase ||
    !["update", "delete", "source-create", "source-create-update"].includes(
      String(value["kind"]),
    ) ||
    typeof value["id"] !== "string" ||
    (value["kind"] === "source-create-update" &&
      typeof value["made"] !== "boolean" &&
      value["made"] !== "likeness")
  )
    throw new Refused("invalid or changed Reader intent context");
  const result = value as unknown as Plan;
  const create = change.kind === "created";
  if (create) {
    if (
      !["source-create", "source-create-update"].includes(result.kind) ||
      (result.kind === "source-create" ? result.id !== "" : !id(result.id))
    )
      throw new Refused("Reader intent no longer matches its captured create");
  } else if (
    !["update", "delete"].includes(result.kind) ||
    !id(result.id) ||
    result.id !== readerIdOf(change.item.type, change.item.properties) ||
    (result.kind === "delete") !== (change.kind === "purged")
  )
    throw new Refused("Reader intent no longer matches its captured change");
  validateBody(
    result.body,
    result.kind === "source-create" ? result.kind : "source",
  );
  validateBody(result.updates, "source");
  if (
    result.kind === "delete" &&
    (Object.keys(result.body).length || Object.keys(result.updates).length)
  )
    throw new Refused("invalid Reader delete intent");
  return result;
}
function validateBaseline(value: unknown, operation: Plan): void {
  if (operation.kind === "delete") {
    if (value !== null && (!object(value) || Object.keys(value).length !== 0))
      throw new Refused("invalid saved Reader delete baseline");
    return;
  }
  if (
    operation.kind === "update" ||
    operation.kind === "source-create-update"
  ) {
    validateBody(value, "source");
    if (
      Object.keys(value).sort().join(",") !==
      Object.keys(operation.body).sort().join(",")
    )
      throw new Refused("invalid saved Reader update baseline");
    return;
  }
  if (
    !object(value) ||
    Object.keys(value).sort().join(",") !== "existing,ids" ||
    !Array.isArray(value["ids"]) ||
    value["ids"].some((entry) => !id(entry)) ||
    new Set(value["ids"]).size !== value["ids"].length
  )
    throw new Refused("invalid saved Reader create baseline");
  const existing = value["existing"];
  if (existing === null) return;
  if (
    !object(existing) ||
    Object.keys(existing).sort().join(",") !== "fields,id" ||
    !id(existing["id"]) ||
    !value["ids"].includes(existing["id"])
  )
    throw new Refused("invalid saved Reader create baseline");
  validateBody(existing["fields"], "source");
  if (
    Object.keys(existing["fields"]).sort().join(",") !==
    Object.keys(operation.updates).sort().join(",")
  )
    throw new Refused("invalid saved Reader create baseline");
}
// No filtered or partial listing can prove a deletion cascade or a new identity.
export async function completeInventory(
  reader: ReaderReader,
  context?: Pick<Context, "waitUntil">,
): Promise<{ documents: ReaderDocument[]; leftOut: LeftOut[] }> {
  const rows = new Map<string, ReaderDocument>();
  const leftOut: LeftOut[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let total: number | undefined;
  for (let pageNumber = 0; pageNumber < 10000; pageNumber++) {
    let page: ReaderPage;
    try {
      page = await reader.page(cursor === undefined ? {} : { cursor });
    } catch (error) {
      if (!(error instanceof RateLimited) || context === undefined) throw error;
      await context.waitUntil(error.until);
      continue;
    }
    if (
      total !== undefined &&
      page.count + rows.size + leftOut.length !== total
    )
      throw new Unreachable(
        "Reader inventory changed while proving completeness",
      );
    total ??= page.count;
    for (const row of page.results) {
      if (rows.has(row.id))
        throw new Unreachable(
          "Reader complete inventory contains duplicate identities",
        );
      rows.set(row.id, row);
    }
    const { leftOut: here = [] } = page;
    leftOut.push(...here);
    if (page.nextPageCursor === null) {
      if (rows.size + leftOut.length !== total)
        throw new Unreachable("Reader inventory is not complete");
      return { documents: [...rows.values()], leftOut };
    }
    if (
      cursors.has(page.nextPageCursor) ||
      page.results.length + here.length === 0
    )
      throw new Unreachable("Reader inventory is not complete");
    cursor = page.nextPageCursor;
    cursors.add(cursor);
  }
  throw new Unreachable(
    "Reader inventory exceeds the complete traversal limit",
  );
}
// A link alone can be typed onto any row, so it is no proof that the connector read the document.
function deletable(item: Item, account: string): string | undefined {
  const id = readerIdOf(item.type, item.properties, account);
  const made = item.source === "readwise" && item.source_id != null;
  return made || item.properties["reader_id"] === id ? id : undefined;
}
// Reader deletes a document's highlights with it, so each purge counts what the complete listing shows under it.
export async function documentDeletes(
  changes: readonly Change[],
  context: Context,
): Promise<DeletingFrom | undefined> {
  approved.delete(context);
  const config = parseConfig(context.env);
  const client = new ReaderWriteClient(
    config.readerBase,
    context.env.readwise_access_token,
    context.signal,
  );
  const purges = new Set<string>();
  let from: DeletingFrom | undefined;
  if (config.reader && !config.inboundOnly && config.propagatePurge) {
    for (const { item } of changes) {
      const id = deletable(item, config.account);
      if (id !== undefined) purges.add(id);
    }
    if (purges.size > 0) {
      const { documents, leftOut } = await completeInventory(client, context);
      const listed = [...documents, ...leftOut];
      from = {
        where: "in Reader",
        size: listed.length,
        deletes: [...purges].map((id) => {
          const ids = new Set<unknown>([id]);
          const taken = new Set<LeftOut>();
          for (let size = -1; size !== taken.size;) {
            size = taken.size;
            for (const row of listed)
              if (row.id !== id && row.parent_id && ids.has(row.parent_id)) {
                ids.add(row.id);
                taken.add(row);
              }
          }
          return {
            id: `document:${id}`,
            // `takes` counts once two left out with one ID.
            count: 1 + taken.size,
            takes: [...taken].map((row) => String(row.id)),
          };
        }),
      };
    }
  }
  approved.set(context, { client, purges });
  return from;
}
function values(row: ReaderDocument, keys: readonly string[]): ReaderBody {
  const result: ReaderBody = {};
  for (const key of keys) {
    const value: unknown = row[key as keyof ReaderDocument];
    result[key] =
      key === "tags"
        ? Object.keys(row.tags ?? {}).sort()
        : key === "reading_progress"
          ? typeof value === "number"
            ? value
            : 0
          : typeof value === "string"
            ? value
            : "";
  }
  return result;
}
function equal(left: ReaderBody, right: ReaderBody): boolean {
  const normal = (value: ReaderBody) =>
    JSON.stringify(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [
          key,
          Array.isArray(entry)
            ? [...entry].sort()
            : typeof entry === "number"
              ? entry.toFixed(3)
              : entry,
        ]),
    );
  return normal(left) === normal(right);
}
async function answer(
  ...read: Parameters<typeof answerThatFits>
): Promise<Entry> {
  const entry = await answerThatFits(...read);
  if (entry === undefined)
    throw new Refused(
      "Reader write readback requires content preservation before acknowledgment",
    );
  return entry;
}

/** Undefined where the document holds more than a row takes. */
async function answerThatFits(
  change: Change,
  row: ReaderDocument,
  config: ReaderConfig,
  context: Context,
): Promise<Entry | undefined> {
  const { properties: held } = await withReadBack(
    change.item,
    ["reader_metadata"],
    context,
  );
  const result = mapReaderSource(config.account, row, {
    ...(change.item.source_id != null && { sourceId: change.item.source_id }),
    properties: {
      ...held,
      // The item holds the new place, and says only that the one before was another.
      ...(change.changed.has("reader_location") && { reader_location: "" }),
    },
  });
  if (result.textFiles.length > 0) return undefined;
  if (change.changed.has("progress")) {
    const said = result.entry.properties["reader_metadata"];
    const metadata = said as Record<string, unknown>;
    const moved =
      change.changed.has("reader_reading_progress") &&
      readingStatus(metadata["reading_progress"]) !==
        readingStatus(
          (held["reader_metadata"] as Record<string, unknown> | undefined)?.[
            "reading_progress"
          ],
        );
    if (!moved)
      result.entry.properties = properties({
        ...result.entry.properties,
        progress: held["progress"],
        reader_metadata: { ...metadata, progress: held["progress"] ?? null },
      });
  }
  result.entry.properties = keepingThumbnail(
    change.item.properties,
    result.entry.properties,
  );
  return result.entry;
}
// One tag at a time, so a tag only Reader holds stays; undefined when Reader already holds the result.
function tagsAfter(
  row: ReaderDocument,
  change: Change,
): readonly string[] | undefined {
  if (change.tags === undefined) return undefined;
  const current = Object.keys(row.tags ?? {});
  const removed = new Set(change.tags.removed);
  const next = new Set([
    ...current.filter((tag) => !removed.has(tag)),
    ...change.tags.added,
  ]);
  return next.size === current.length && current.every((tag) => next.has(tag))
    ? undefined
    : [...next];
}
/** What a saved write still has to send, and the fields Reader changed after the write was saved, which stay as Reader has them. */
function leftToSend(
  row: ReaderDocument,
  change: Change,
  wanted: ReaderBody,
  baseline: ReaderBody,
): { send: ReaderBody; overtaken: string[] } {
  const send: ReaderBody = {};
  const overtaken: string[] = [];
  for (const [field, value] of Object.entries(wanted)) {
    const now = values(row, [field]);
    if (equal(now, { [field]: value })) continue;
    if (field === "tags") {
      const tags = tagsAfter(row, change);
      if (tags !== undefined) send["tags"] = [...tags];
    } else if (equal(now, { [field]: baseline[field] ?? "" }))
      send[field] = value;
    else overtaken.push(field);
  }
  return { send, overtaken };
}
function fractionFor(
  change: Change,
  before?: ReaderDocument,
): number | undefined {
  const held = before?.reading_progress ?? 0;
  const { properties: row } = change.item;
  if (
    !change.changed.has("progress") ||
    change.changed.has("reader_reading_progress") ||
    (before?.category ?? row["category"]) === "pdf"
  )
    return undefined;
  if (row["progress"] === "finished" && readingStatus(held) !== "finished")
    return 1;
  if (row["progress"] === "planned" && readingStatus(held) !== undefined)
    return 0;
  return undefined;
}
function assertDocument(row: ReaderDocument): void {
  if (["highlight", "note"].includes(row.category))
    throw new Refused("Reader identity has a different document kind");
}
function settlement(
  value: unknown,
  config: ReaderConfig,
): Settlement | undefined {
  if (!object(value) || value["kind"] !== "claim") return undefined;
  if (
    Object.keys(value).sort().join(",") !==
      "account,base,body,id,kind,updates" ||
    value["account"] !== config.account ||
    value["base"] !== config.readerBase ||
    !id(value["id"]) ||
    !object(value["body"]) ||
    !object(value["updates"]) ||
    Object.keys(value["body"]).length ||
    Object.keys(value["updates"]).length
  )
    throw new Refused("invalid or changed Reader intent context");
  return value as unknown as Settlement;
}
function claimStep(
  target: string,
  config: ReaderConfig,
): { request: JsonValue; baseline: null } {
  return {
    request: json({
      account: config.account,
      base: config.readerBase,
      kind: "claim",
      id: target,
      body: {},
      updates: {},
    } satisfies Settlement),
    baseline: null,
  };
}
// A document Reader held before the create is the person's, never the create's.
async function madeBy(
  held: OutboundIntent,
  operation: Plan,
  client: ReaderWriteClient,
  context: Context,
): Promise<string | undefined> {
  if (operation.kind === "source-create-update")
    return operation.made === false ? undefined : operation.id;
  if (held.requestNotApplied === true) return undefined;
  const saved = held.baseline as { ids: string[]; existing: unknown };
  if (saved.existing !== null) return undefined;
  const before = new Set(saved.ids);
  const { documents } = await completeInventory(client, context);
  const matches = documents.filter(
    (row) =>
      !before.has(row.id) &&
      !["highlight", "note"].includes(row.category) &&
      row.source_url === operation.body["url"],
  );
  if (matches.length > 1)
    throw new Refused(
      "Reader creation remains uncertain; more than one new object matches it",
    );
  return matches[0]?.id;
}
// A trash or purge that overtakes a pending create never deletes at Reader: it claims what the create made. The next sync keeps the claim, so the step is acknowledged on the run after it.
async function settle(
  held: OutboundIntent,
  client: ReaderWriteClient,
  config: ReaderConfig,
  context: Context,
): Promise<void> {
  const itemId = held.change.item.id;
  const saved = settlement(held.request, config);
  let target = saved?.id;
  if (saved === undefined) {
    const operation = plan(held.request, config, held.change);
    validateBaseline(held.baseline, operation);
    target = await madeBy(held, operation, client, context);
  }
  if (target === undefined || (await client.document(target)) === undefined) {
    await context.outbound.acknowledge(itemId, held.token);
    return;
  }
  if (saved === undefined)
    held = await context.outbound.advance(
      itemId,
      held.token,
      claimStep(target, config),
    );
  const canonical = readerIdentity(config.account, "document", target);
  if (readClaims(context.state.get(claimsKey)).get(itemId) === canonical)
    await context.outbound.acknowledge(itemId, held.token);
}
async function performChange(
  change: Change,
  context: Context,
): Promise<Entry | undefined> {
  const config = parseConfig(context.env);
  // A write already sent may have reached Reader, so its intent is kept.
  if (!config.reader || config.inboundOnly)
    throw new Unreachable(
      "Reader is not written while it is off or inbound only",
    );
  const claimed = claimedId(
    readClaims(context.state.get(claimsKey)).get(change.item.id),
    config.account,
  );
  if (change.kind === "trashed" || change.kind === "purged") {
    const pending = context.outbound.get(change.item.id);
    const overtaken =
      pending !== undefined &&
      !pending.acknowledged &&
      (pending.change.kind === "created" ||
        settlement(pending.request, config) !== undefined);
    if (overtaken) {
      const gate = approved.get(context);
      if (gate === undefined)
        throw new Refused(
          "Reader requires successful batch preflight before writes",
        );
      await settle(pending, gate.client, config, context);
      return;
    }
    // A create this settled was never linked: Reader keeps what it made,
    // and a claim stands as the purged row's tombstone.
    if (
      change.kind === "purged" &&
      change.item.properties["reader_create"] === true &&
      change.item.properties["reader_id"] == null
    )
      return;
  }
  if (change.kind === "trashed") return;
  const create = change.kind === "created";
  const props = change.item.properties;
  const managed = readerIdOf(change.item.type, props, config.account);
  // Reader's archive is Marfa's archived state; a restore from the bin is not an archive move.
  const isOutOfBin = change.kind === "restored" && change.was !== "archived";
  if (isOutOfBin && change.changed.size === 0) {
    if (managed === undefined) return;
    const row = await approved.get(context)?.client.document(managed);
    return row && answerThatFits(change, row, config, context);
  }
  if (
    create
      ? props["reader_create"] !== true ||
        props["reader_id"] != null ||
        props["canonical_key"] != null
      : managed === undefined
  )
    throw new Refused(
      "Reader does not own this row or its explicit create request",
    );
  if (
    change.kind === "purged" &&
    (!config.propagatePurge ||
      deletable(change.item, config.account) === undefined)
  )
    return;
  // A change of tags alone comes outside a batch, so it has no preflight; it purges nothing, so a client with no purge approved serves.
  if (
    approved.get(context) === undefined &&
    change.kind === "updated" &&
    change.changed.size === 0 &&
    change.tags !== undefined
  )
    await documentDeletes([], context);
  const gate = approved.get(context);
  if (gate === undefined)
    throw new Refused(
      "Reader requires successful batch preflight before writes",
    );
  const { client } = gate;
  let held = context.outbound.get(change.item.id);
  const recovered = held !== undefined;
  if (held === undefined) {
    const updates = change.kind === "purged" ? {} : body(change);
    const leavesArchive =
      change.kind === "restored" &&
      !isOutOfBin &&
      (updates["location"] === undefined || updates["location"] === "archive");
    if (change.kind === "archived") updates["location"] = "archive";
    else if (leavesArchive) updates["location"] = "later";
    let operation: Plan;
    let baseline: JsonValue;
    if (create) {
      const fraction = fractionFor(change);
      if (fraction !== undefined) updates["reading_progress"] = fraction;
      const request: ReaderBody = { url: text(change.item, "url") };
      validateBody(request, "source-create");
      // A row restored after its create was overtaken takes back the object it claimed, so nothing is made twice.
      const adopted =
        claimed === undefined ? undefined : await client.document(claimed);
      if (
        adopted !== undefined &&
        !["highlight", "note"].includes(adopted.category) &&
        adopted.source_url === request["url"]
      ) {
        operation = {
          account: config.account,
          base: config.readerBase,
          kind: "source-create-update",
          body: updates,
          updates: {},
          made: "likeness",
          id: adopted.id,
        };
        baseline = json(values(adopted, Object.keys(updates)));
      } else {
        const { documents } = await completeInventory(client, context);
        const existing = documents.filter(
          (row) => row.source_url === request["url"],
        );
        if (existing.length > 1)
          throw new Refused("Reader URL matches multiple documents");
        const previous = existing[0];
        baseline = {
          ids: documents.map((row) => row.id),
          existing:
            previous === undefined
              ? null
              : {
                  id: previous.id,
                  fields: values(previous, Object.keys(updates)),
                },
        };
        operation = {
          account: config.account,
          base: config.readerBase,
          kind: "source-create",
          id: "",
          body: request,
          updates,
        };
      }
    } else {
      const readerId = String(managed);
      if (change.kind === "purged" && !gate.purges.has(readerId))
        throw new Refused(
          "Reader purge was absent from the approved preflight",
        );
      const before = await client.document(readerId);
      if (before === undefined && change.kind !== "purged")
        throw new Refused(
          "Reader update target is missing; it is never recreated",
        );
      if (before !== undefined) assertDocument(before);
      // A document already moved out of Reader's archive stays where it is.
      if (leavesArchive && before?.location !== "archive")
        Reflect.deleteProperty(updates, "location");
      const tags =
        before !== undefined && change.kind === "updated"
          ? tagsAfter(before, change)
          : undefined;
      if (tags !== undefined) updates["tags"] = [...tags];
      if (before?.category === "pdf")
        Reflect.deleteProperty(updates, "reading_progress");
      const fraction = fractionFor(change, before);
      if (fraction !== undefined) updates["reading_progress"] = fraction;
      // Nothing to send. A change of tags or progress is answered with what Reader holds, so the kit does not take it for done.
      if (change.kind !== "purged" && Object.keys(updates).length === 0)
        return before !== undefined &&
          (change.tags !== undefined ||
            change.changed.has("progress") ||
            change.changed.has("reader_reading_progress"))
          ? await answer(change, before, config, context)
          : undefined;
      baseline =
        before === undefined
          ? null
          : json(values(before, Object.keys(updates)));
      operation = {
        account: config.account,
        base: config.readerBase,
        kind: change.kind === "purged" ? "delete" : "update",
        id: readerId,
        body: change.kind === "purged" ? {} : updates,
        updates: {},
      };
    }
    held = await context.outbound.save(change, {
      request: json(operation),
      baseline,
    });
  }
  let operation = plan(held.request, config, held.change);
  validateBaseline(held.baseline, operation);
  if (held.acknowledged) return;
  const retryProvenNotApplied = held.requestNotApplied === true;
  if (retryProvenNotApplied)
    await context.outbound.prepareRetry(change.item.id, held.token);
  let readerId = operation.id;
  if (operation.kind === "delete") {
    if (!gate.purges.has(readerId))
      throw new Refused("Reader purge was absent from the approved preflight");
    if ((await client.document(readerId)) !== undefined)
      await client.delete(readerId);
    if ((await client.document(readerId)) !== undefined)
      throw new Unreachable("Reader deletion is not yet confirmed");
    await context.outbound.acknowledge(change.item.id, held.token);
    return;
  }
  let matched = false;
  if (operation.kind === "source-create") {
    const baseline = held.baseline;
    if (!object(baseline)) throw new Refused("invalid Reader create baseline");
    const previous = baseline["existing"];
    if (
      object(previous) &&
      id(previous["id"]) &&
      (await client.document(previous["id"])) === undefined
    )
      throw new Refused("Reader URL target is missing; it is never recreated");
    if (recovered) {
      const { documents } = await completeInventory(client, context);
      const matches = documents.filter(
        (candidate) => candidate.source_url === operation.body["url"],
      );
      if (matches.length > 1)
        throw new Refused("Reader URL matches multiple documents");
      matched = matches[0] !== undefined;
      readerId = matches[0]?.id ?? (await client.save(operation.body)).id;
    } else readerId = (await client.save(operation.body)).id;
  }
  let row = await client.document(readerId);
  if (row === undefined) {
    const message = "Reader write target is missing; it is never recreated";
    // Lets go of an edit an earlier run sent, so that a read can archive the row.
    throw operation.kind === "update"
      ? new Declined(message, { leave: true })
      : new Refused(message);
  }
  assertDocument(row);
  if (
    operation.kind === "source-create" &&
    row.source_url !== operation.body["url"]
  )
    throw new Refused(
      "Reader creation confirmation does not match the saved URL",
    );
  if (operation.kind === "source-create") {
    const previous = object(held.baseline) ? held.baseline["existing"] : null;
    const baseline = object(previous)
      ? previous["fields"]
      : values(row, Object.keys(operation.updates));
    if (object(previous) && previous["id"] !== readerId)
      throw new Refused("Reader URL now names another document");
    const ids = object(held.baseline) ? held.baseline["ids"] : undefined;
    held = await context.outbound.advance(change.item.id, held.token, {
      request: json({
        ...operation,
        kind: "source-create-update",
        id: readerId,
        body: operation.updates,
        updates: {},
        // Not one Reader held before, nor one found after Reader proved the earlier save never applied.
        made:
          !object(previous) &&
          Array.isArray(ids) &&
          !ids.includes(readerId) &&
          !(matched && retryProvenNotApplied) &&
          (matched ? "likeness" : true),
      } satisfies Plan),
      baseline: json(baseline),
    });
    operation = plan(held.request, config, held.change);
    row = await client.document(readerId);
    if (row === undefined)
      throw new Refused(
        "Reader update target is missing; it is never recreated",
      );
    assertDocument(row);
  }
  const foundAt = row.updated_at;
  validateBody(held.baseline, "source");
  const { send, overtaken } = leftToSend(
    row,
    held.change,
    operation.body,
    held.baseline,
  );
  if (Object.keys(send).length > 0) {
    await client.update(readerId, send);
    row = await client.document(readerId);
    if (row === undefined)
      throw new Unreachable("Reader update readback is missing");
    assertDocument(row);
  }
  if (create)
    await context.setLink(
      held.change.item,
      readerIdentity(config.account, "document", readerId),
      operation.made === true ? "id" : "likeness",
    );
  const kept = overtaken.filter((field) => field !== "reading_progress");
  if (kept.length > 0)
    context.log.condition(
      `readwise:reader-kept:${change.item.id}`,
      `The ${kept.join(", ").replaceAll("_", " ")} changed in Reader before a change made in Marfa was confirmed, so each keeps its own: edit it again in Marfa to send it`,
    );
  // Answered as if Reader took the reading, so the next read sees Reader's newer one as a change and brings it in.
  if (kept.length < overtaken.length)
    row = {
      ...row,
      reading_progress: Number(operation.body["reading_progress"]),
    };
  const result = await answer(held.change, row, config, context);
  // From before what this sent, so the kit can tell a document that Reader already held.
  if (create) result.changed_at = date(foundAt);
  await context.outbound.acknowledge(change.item.id, held.token, result);
  return result;
}

export async function onChange(
  change: Change,
  context: Context,
): Promise<Entry | undefined> {
  try {
    return await performChange(change, context);
  } catch (error) {
    // A reconciliation refusal is not evidence that the saved request never applied.
    if (
      error instanceof Refused &&
      !(error instanceof WriteRefused) &&
      context.outbound.get(change.item.id) !== undefined
    )
      throw new Unreachable(error.message);
    throw error;
  }
}
