import {
  Declined,
  LinkTaken,
  Refused,
  type Change,
  type Entry,
  type Item,
} from "@withmarfa/connector";
import { heldThumbnail } from "@withmarfa/connector/thumbnails";
import {
  linkOf,
  refuseLongTags,
  text,
  type OutboundContext,
  type Vendor,
} from "./outbound-vendor.js";
import { readwiseCategory } from "./own-source.js";
import { identity, properties } from "./mapping.js";
import { writableSourceFields } from "./types.js";

/** The link of a source made in Marfa until a highlight of it gives it one of Readwise's: unlinked, it would keep its highlights waiting. */
export function unsentSource(account: string, rowId: string): string {
  return `${account}:unsent-source:${rowId}`;
}

/** The link of one whose highlights Readwise keeps in a source another row holds, until it has one of its own. */
function sharedSource(account: string, rowId: string): string {
  return `${account}:shared-source:${rowId}`;
}
const shared =
  "Another source in Marfa has the same title and author, and Readwise keeps one source for both, so an edit to this one stays in Marfa";

/** Readwise has no source without a highlight, so its first highlight is what makes one there, and until then it holds no tags. */
export async function createSource(
  { item }: Change,
  context: OutboundContext,
  { config: { account } }: Vendor,
): Promise<Entry> {
  const link = unsentSource(account, item.id);
  await context.setLink(item, link, "id");
  return {
    source_id: item.source_id ?? link,
    properties: { ...item.properties, account, canonical_key: link },
    tags: [],
  };
}

/** Gives a source made in Marfa its ID at Readwise, where a highlight of it now is. */
export async function linkSource(
  source: Item,
  id: number,
  context: OutboundContext,
  { config: { account } }: Vendor,
): Promise<void> {
  const link = text(source, "canonical_key");
  const share = sharedSource(account, source.id);
  if (link !== unsentSource(account, source.id) && link !== share) return;
  try {
    await context.setLink(source, identity(account, "source", id), "id");
  } catch (error) {
    if (!(error instanceof LinkTaken)) throw error;
    if (link !== share) await context.setLink(source, share, "id");
    context.log.condition(`readwise:shared-source:${source.id}`, shared);
  }
}

/** Carries a source outside Reader. An edit to one Readwise has nothing of yet waits for its first highlight. */
export async function updateSource(
  change: Change,
  { config, highlights }: Vendor,
): Promise<Entry | undefined> {
  const { item } = change;
  // A copy of a source holds the other's `readwise_id`, so only the link names it.
  const linked = /:source:(\d+)$/.exec(text(item, "canonical_key"))?.[1];
  const id = linked === undefined ? undefined : Number(linked);
  const changed = writableSourceFields.filter((field) =>
    change.changed.has(field),
  );
  if (changed.length === 0 && change.tags === undefined) return undefined;
  if (text(item, "canonical_key") === sharedSource(config.account, item.id))
    throw new Refused(shared);
  if (id === undefined)
    throw new Declined("Readwise has no highlight of this source yet", {
      leave: true,
    });
  refuseLongTags(change);
  const changes: Record<string, string> = {};
  for (const field of changed)
    if (field !== "category") {
      // An empty value brings back what the source came with.
      changes[`${field}_override`] = text(item, field).trim();
    } else {
      const category = readwiseCategory(item.properties["category"]);
      if (category === undefined)
        throw new Refused(
          "Readwise takes books, articles, tweets or podcasts as a source's category",
        );
      changes["category"] = category;
    }
  const after =
    changed.length > 0 ? await highlights.updateSource(id, changes) : {};
  const tags =
    change.tags && (await highlights.retag("books", id, change.tags));
  return {
    source_id: linkOf(item),
    properties: keepingThumbnail(
      item.properties,
      properties({ ...item.properties, ...after }),
    ),
    ...(tags !== undefined && { tags }),
  };
}

/** The answer is what the row holds, so it carries the thumbnail the row holds while the picture is the one it was made from. */
export function keepingThumbnail(
  held: Readonly<Record<string, unknown>>,
  answer: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const picture = answer["image_url"];
  const thumbnail =
    typeof picture === "string"
      ? heldThumbnail(
          picture,
          typeof held["thumbnail"] === "string" ? held["thumbnail"] : undefined,
        )
      : undefined;
  const rest = Object.entries(answer).filter(([key]) => key !== "thumbnail");
  return Object.fromEntries(
    thumbnail === undefined ? rest : [...rest, ["thumbnail", thumbnail]],
  );
}
