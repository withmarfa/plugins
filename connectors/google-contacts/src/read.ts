import { createHash } from "node:crypto";
import {
  isDeleteIntent,
  type Entry,
  type Item,
  type RunContext,
} from "@withmarfa/connector";
import { isLabel, isShown, type Contact } from "./api.js";
import {
  groupType,
  inCollection,
  personType,
  type Settings,
} from "./config.js";
import { finerFields, isOther } from "./contact.js";
import { groupEntry } from "./entry.js";
import { contactEntry } from "./groups.js";
import { isJson, text } from "./json.js";
import { stepOf } from "./outbound.js";
import { Pictures } from "./pictures.js";
import {
  idsIn,
  named,
  pronounsKey,
  sayPronounsWait,
  textOf,
  type Session,
} from "./session.js";

type Context = RunContext<Settings>;

const dayMs = 86_400_000;
const syncKey = "sync";
const unheldKey = "pronouns";
// Raised where the same contact maps to other fields than before, so every one is read again.
const mapping = "1";
// Only a whole read can tell that a contact kept out by another row is gone.
const keptOut = { prefixes: ["held-key:"] };

// What a read would get wrong until the next run settles it: a create with no
// answer would come in as a second row, and people not yet put back in a group
// made again would leave it.
function unanswered(context: Context): boolean {
  const first = context
    .pendingOutbound()
    .find(
      (one) =>
        !one.acknowledged &&
        !isDeleteIntent(one) &&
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
  const written = context.written(personType);
  session.seen.written = new Set(written);
  // Google's feed can tell of a change minutes later, so no silence is an answer.
  context.unread(personType);
  if (unanswered(context)) {
    context.log.unreached({ prefixes: [...keptOut.prefixes, pronounsKey] });
    return;
  }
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
  /** The contacts whose pronouns are only in Marfa, read by every run so that their condition stands. */
  private readonly unheld: string[] = [];
  private readonly unheldBefore: ReadonlySet<string>;

  constructor(
    private readonly context: Context,
    private readonly session: Session,
    private readonly pictures: Pictures,
  ) {
    this.unheldBefore = idsIn(context.state.get(unheldKey));
  }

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
    let token: string | undefined;
    if (feed === undefined) {
      const { all, token: next } = await api.contacts();
      token = next;
      const found = new Map<string, Contact | undefined>(
        all.map((one) => [one.id, one]),
      );
      const { rows, waiting } = await context.held(personType);
      const unseen = [
        ...seen.again,
        ...[...rows, ...waiting].flatMap(
          (row) => textOf(row, "contact_id") ?? [],
        ),
      ].filter((id) => !found.has(id));
      const photos = new Map(
        (await api.photos()).map((one) => [one.id, one.url]),
      );
      await this.hand(found, await this.ask(unseen, found), photos);
      this.pictures.keepOnly(new Set(found.keys()));
    } else {
      context.log.unreached(keptOut);
      token = feed.token;
      const found = new Map<string, Contact | undefined>();
      const asked = new Set([
        ...seen.again,
        ...this.unheldBefore,
        ...feed.all.map((one) => one.id),
      ]);
      await this.hand(found, await this.ask([...asked], found), new Map());
    }
    context.state.set(unheldKey, this.unheld);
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
    const found = new Map<string, Contact | undefined>();
    const ids = await this.ask([...(hints.get(personType) ?? [])], found);
    await this.hand(found, ids, new Map(), hints.get(groupType) ?? new Set());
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
   * The groups with a row in Marfa that Google doesn't list, each with its
   * row's id, and those among them with an active row that Google itself says
   * are gone. Google can still answer for a group just deleted, whose people
   * are out of it already (People API, live check 2026-12-17).
   */
  private async groupsGone(): Promise<{
    gone: ReadonlyMap<string, string>;
    lost: string[];
  }> {
    const { api, memory, seen, now } = this.session;
    const listed = await this.session.relist();
    const gone = new Map<string, string>();
    const lost: string[] = [];
    const { rows, waiting } = await this.context.held(groupType, {
      state: "any",
    });
    for (const row of [...rows, ...waiting]) {
      const id = textOf(row, "group_id");
      if (id === undefined || listed.has(id)) continue;
      const landed = "id" in row ? row : undefined;
      if (landed !== undefined) gone.set(landed.id, id);
      if (!memory.goneGroups.has(id)) {
        const group = await api.group(id);
        if (group !== undefined) listed.set(id, group);
        else if (!memory.isNew(id, now())) memory.goneGroups.add(id);
      }
      if (
        (landed === undefined || landed.state === "active") &&
        memory.goneGroups.has(id)
      )
        lost.push(id);
    }
    seen.gone = new Set(gone.values());
    return { gone, lost };
  }

  private async hand(
    found: ReadonlyMap<string, Contact | undefined>,
    dead: readonly string[],
    photos: ReadonlyMap<string, string | undefined>,
    wanted?: ReadonlySet<string>,
  ): Promise<void> {
    const { context, session } = this;
    const { account, api, seen } = session;
    const contacts = [...found.values()].flatMap((one) => one ?? []);
    const labels = new Set(contacts.flatMap((one) => one.groups));
    // Listed after the people are read. A label deleted in Google takes its people
    // out of it, so they stay in it in Marfa while Google doesn't list it.
    const { gone, lost } = await this.groupsGone();
    const listed = await session.groups();
    context.stillThere(groupType, listed.keys());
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
    for (const row of items) {
      const main = session.unansweredMain(row.id);
      if (main !== undefined && !isOther(row.properties, main))
        session.answeredMain(row.id);
    }
    const held = contacts.length === 0 ? undefined : await this.heldIn(gone);
    const entries = contacts.map((contact): Entry => {
      const { id } = contact;
      const row = rows.get(id);
      seen.handed.set(id, contact.updated);
      const entry = contactEntry(account, contact, listed, held?.get(id));
      if (row !== undefined && this.lacksPronouns(row, entry)) {
        this.unheld.push(id);
        if (row.state === "active") sayPronounsWait(row, context);
      }
      return this.pictures.add(
        id,
        {
          ...entry,
          properties: {
            ...entry.properties,
            image_url:
              (pictured.has(id)
                ? pictured.get(id)
                : textOf(row, "image_url")) ?? null,
          },
          ...(contact.previous.length > 0 && {
            movedFrom: contact.previous,
          }),
          // Google doesn't say when a contact was made, so its last change
          // stands in where Marfa meets it.
          ...(row === undefined && { occurred_at: contact.updated }),
        },
        textOf(row, "thumbnail"),
      );
    });
    if (entries.length > 0) await context.upsert(personType, entries);
    if (dead.length > 0) await context.archive(personType, dead);
    const ended = lost.filter((id) => wanted === undefined || wanted.has(id));
    if (ended.length > 0) await context.archive(groupType, ended);
  }

  // A gender that Google alone got since brings no pronouns with it.
  private lacksPronouns(row: Item, { properties }: Entry): boolean {
    return (
      finerFields(row.properties, properties).length > 0 ||
      (this.unheldBefore.has(textOf(row, "contact_id") ?? "") &&
        textOf(row, "pronouns") !== undefined &&
        text(properties, "gender") !== undefined &&
        text(properties, "pronouns") === undefined)
    );
  }

  /** For each contact, the groups of `gone` that Marfa still connects it to. */
  private async heldIn(
    gone: ReadonlyMap<string, string>,
  ): Promise<ReadonlyMap<string, string[]>> {
    const found = new Map<string, string[]>();
    if (gone.size === 0) return found;
    const { rows } = await this.context.held(personType, {
      state: "any",
      edges: true,
    });
    for (const row of rows) {
      const id = textOf(row, "contact_id");
      const groups = (row.edges?.[inCollection]?.data ?? []).flatMap(
        (one) => gone.get(one.to_id) ?? [],
      );
      if (id !== undefined && groups.length > 0) found.set(id, groups);
    }
    return found;
  }
}
