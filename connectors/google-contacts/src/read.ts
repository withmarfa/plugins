import { createHash } from "node:crypto";
import type { Entry, Item, RunContext } from "@withmarfa/connector";
import { isLabel, isShown, starred, type Contact, type Group } from "./api.js";
import {
  groupType,
  inCollection,
  personType,
  type Settings,
} from "./config.js";
import { groupEntry, personEntry } from "./entry.js";
import { connectionsTo } from "./groups.js";
import { isJson, text } from "./json.js";
import { stepOf } from "./outbound.js";
import { Pictures } from "./pictures.js";
import { named, textOf, type Session } from "./session.js";

type Context = RunContext<Settings>;

const dayMs = 86_400_000;
const syncKey = "sync";
// Raised where the same contact maps to other fields than before, so every one is read again.
const mapping = "1";

// What a read would get wrong until the next run settles it: a create with no
// answer would come in as a second row, and people not yet put back in a group
// made again would leave it.
function unanswered(context: Context): boolean {
  const first = context
    .pendingOutbound()
    .find(
      (one) =>
        !one.acknowledged &&
        (one.requestNotApplied !== true || stepOf(one).op === "fill"),
    );
  if (first === undefined) return false;
  const row = named(first.change.item);
  context.log.condition(
    "google-contacts-unanswered",
    first.suspended === true
      ? `Google never said whether it made ${row}, so nothing is read from Google Contacts while that can't be settled. If ${row} is in the bin, restore it or delete it for good.`
      : `Google never said whether it made ${row}, so nothing is read from Google Contacts until the next run finds out.`,
  );
  return true;
}

export async function readContacts(
  context: Context,
  session: Session,
): Promise<void> {
  await session.relist();
  const written = context.written(personType);
  session.seen.undated = !written.includes("updated_in_google_at");
  if (unanswered(context)) return;
  const pictures = new Pictures(context, session);
  const reader = new Reader(context, session, pictures);
  if (context.hints !== undefined) await reader.named(context.hints);
  else {
    const shape = createHash("sha256")
      .update([mapping, ...written].join(" "))
      .digest("hex")
      .slice(0, 16);
    await reader.everyone(shape);
    await pictures.make();
  }
}

class Reader {
  constructor(
    private readonly context: Context,
    private readonly session: Session,
    private readonly pictures: Pictures,
  ) {}

  async everyone(shape: string): Promise<void> {
    const { context, session } = this;
    const { api, memory, seen } = session;
    const now = session.now();
    const kept = context.state.get(syncKey);
    const before = isJson(kept) && kept["shape"] === shape ? kept : undefined;
    const at = text(before, "at");
    const last = text(before, "token");
    const feed =
      last === undefined || at === undefined || now - Date.parse(at) >= dayMs
        ? undefined
        : await api.changes(last);
    const { gone, lost } = await this.groupsGone();
    let token: string | undefined;
    if (feed === undefined) {
      const { all, token: next } = await api.contacts();
      token = next;
      const found = new Map<string, Contact | undefined>(
        all.map((one) => [one.id, one]),
      );
      const rows = await context.held(personType);
      const unseen = [
        ...seen.again,
        ...rows.flatMap((row) => textOf(row, "contact_id") ?? []),
      ].filter((id) => !found.has(id));
      const photos = new Map(
        (await api.photos()).map((one) => [one.id, one.url]),
      );
      await this.hand(found, await this.ask(unseen, found), photos, gone);
      this.pictures.keepOnly(new Set(found.keys()));
    } else {
      token = feed.token;
      const found = new Map<string, Contact | undefined>();
      const asked = new Set([...seen.again, ...feed.all.map((one) => one.id)]);
      await this.hand(
        found,
        await this.ask([...asked], found),
        new Map(),
        gone,
      );
    }
    if (lost.length > 0) await context.archive(groupType, lost);
    context.state.set(
      syncKey,
      token === undefined
        ? null
        : {
            shape,
            at: feed === undefined ? new Date(now).toISOString() : at,
            token,
          },
    );
    if (token !== undefined)
      memory.read(token, await session.groups(), session.now());
  }

  /** A run for named rows reads those alone and keeps no token. */
  async named(hints: NonNullable<Context["hints"]>): Promise<void> {
    const { gone, lost } = await this.groupsGone();
    const wanted = hints.get(groupType);
    const found = new Map<string, Contact | undefined>();
    const ids = await this.ask([...(hints.get(personType) ?? [])], found);
    await this.hand(found, ids, new Map(), gone, wanted ?? new Set());
    const named = lost.filter((id) => wanted?.has(id) === true);
    if (named.length > 0) await this.context.archive(groupType, named);
  }

  /** Reads these fresh. Answers those that Google itself says are gone. */
  private async ask(
    ids: readonly string[],
    found: Map<string, Contact | undefined>,
  ): Promise<string[]> {
    const { session } = this;
    const asked = await session.api.batch(ids);
    const unsure: string[] = [];
    const gone: string[] = [];
    for (const id of ids) {
      const contact = asked.get(id);
      if (contact !== undefined) found.set(id, contact);
      else if (asked.has(id) && !session.memory.isNew(id, session.now()))
        gone.push(id);
      else unsure.push(id);
    }
    if (unsure.length > 0) session.askAgain(...unsure);
    else if (this.context.hints === undefined) session.askedAgain();
    return gone;
  }

  /**
   * The groups with a row in Marfa that Google says it no longer has, each with
   * its row's id, and those among them whose row is active.
   */
  private async groupsGone(): Promise<{
    gone: ReadonlyMap<string, string>;
    lost: string[];
  }> {
    const { api, memory, seen, now } = this.session;
    const listed = await this.session.groups();
    const gone = new Map<string, string>();
    const lost: string[] = [];
    for (const row of await this.context.held(groupType, { state: "any" })) {
      const id = textOf(row, "group_id");
      if (id === undefined || listed.has(id)) continue;
      if (!memory.goneGroups.has(id)) {
        const group = await api.group(id);
        if (group !== undefined) listed.set(id, group);
        else if (!memory.isNew(id, now())) memory.goneGroups.add(id);
        if (!memory.goneGroups.has(id)) continue;
      }
      gone.set(row.id, id);
      if (row.state === "active") lost.push(id);
    }
    seen.gone = new Set(gone.values());
    return { gone, lost };
  }

  private async hand(
    found: ReadonlyMap<string, Contact | undefined>,
    dead: readonly string[],
    photos: ReadonlyMap<string, string | undefined>,
    gone: ReadonlyMap<string, string>,
    wanted?: ReadonlySet<string>,
  ): Promise<void> {
    const { context, session } = this;
    const { account, api, seen } = session;
    const contacts = [...found.values()].flatMap((one) => one ?? []);
    const labels = new Set(contacts.flatMap((one) => one.groups));
    let listed = await session.groups();
    // One made since the groups were listed.
    if ([...labels].some((id) => !listed.has(id)))
      listed = await session.relist();
    await context.upsert(
      groupType,
      [...listed.values()]
        .filter((one) =>
          wanted === undefined || wanted.has(one.id)
            ? isShown(one) || (isLabel(one) && labels.has(one.id))
            : isLabel(one) && labels.has(one.id),
        )
        .map((one) => groupEntry(account, one)),
    );
    const pictured = new Map(photos);
    for (const one of await api.photosOf(
      contacts.flatMap(({ id }) => (photos.has(id) ? [] : [id])),
    ))
      pictured.set(one.id, one.url);
    const { items } = await context.inspect(personType, {
      links: contacts.map((one) => one.id),
    });
    const rows = new Map<string | undefined, Item>(
      items.map((row) => [textOf(row, "contact_id"), row]),
    );
    const held = contacts.length === 0 ? undefined : await this.heldIn(gone);
    const entries = contacts.flatMap((contact): Entry[] => {
      const { id } = contact;
      const row = rows.get(id);
      // Purged in Marfa and about to go, so it is not made there again.
      if (row === undefined && seen.deleting.has(id)) return [];
      seen.handed.set(id, contact.updated);
      const entry = personEntry(account, contact);
      return [
        this.pictures.add(
          id,
          {
            ...entry,
            favorite: contact.groups.includes(starred),
            properties: {
              ...entry.properties,
              image_url:
                (pictured.has(id)
                  ? pictured.get(id)
                  : textOf(row, "image_url")) ?? null,
            },
            connections: connectionsTo([
              ...contact.groups.filter((one) => isIn(listed.get(one))),
              ...(held?.get(id) ?? []),
            ]),
            ...(contact.previous.length > 0 && {
              movedFrom: contact.previous,
            }),
            // Google doesn't say when a contact was made, so its last change
            // stands in where Marfa meets it.
            ...(row === undefined && { occurred_at: contact.updated }),
          },
          textOf(row, "thumbnail"),
        ),
      ];
    });
    if (entries.length > 0) await context.upsert(personType, entries);
    if (dead.length > 0) await context.archive(personType, dead);
  }

  /** For each contact, the gone groups that Marfa still connects it to. */
  private async heldIn(
    gone: ReadonlyMap<string, string>,
  ): Promise<ReadonlyMap<string, string[]>> {
    const found = new Map<string, string[]>();
    if (gone.size === 0) return found;
    for (const row of await this.context.held(personType, {
      state: "any",
      edges: true,
    })) {
      const id = textOf(row, "contact_id");
      const groups = (row.edges?.[inCollection]?.data ?? []).flatMap(
        (one) => gone.get(one.to_id) ?? [],
      );
      if (id !== undefined && groups.length > 0) found.set(id, groups);
    }
    return found;
  }
}

const isIn = (group: Group | undefined): boolean =>
  group !== undefined && isLabel(group);
