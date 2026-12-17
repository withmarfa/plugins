import { Pacer, type PacerClock } from "@withmarfa/connector/pacer";
import { GoogleError, type Google } from "@withmarfa/google";
import { dataFields, markerKey } from "./contact.js";
import { isJson, items, object, text, type Json } from "./json.js";

export interface Contact {
  readonly id: string;
  readonly etag: string;
  /** What a write names to say which contact it was made from. */
  readonly source: Json;
  readonly updated: string;
  readonly google: Json;
  /** Every group it is in, Google's own included. */
  readonly groups: readonly string[];
  readonly previous: readonly string[];
}

export interface Group {
  readonly id: string;
  readonly etag: string | undefined;
  readonly title: string;
  readonly builtIn: boolean;
  readonly count: number;
  readonly updated: string | undefined;
  readonly marker: string | undefined;
}

/** One entry of the feed of changes. */
export interface Changed {
  readonly id: string;
  readonly etag: string | undefined;
  readonly deleted: boolean;
}

export interface Photo {
  readonly id: string;
  readonly url: string | undefined;
}

export const starred = "starred";
export const myContacts = "myContacts";
/** Google's own that a person sees as labels, though only Google's app sets them. */
const ownGroups: Readonly<Record<string, string>> = {
  friends: "Friends",
  family: "Family",
  coworkers: "Coworkers",
};

const mostPages = 10_000;
const atOnce = 200;
// Where `connections.list` cuts a contact's emails and phones.
export const cutAt = 100;
const membersAtOnce = 1_000;

const contactData = {
  personFields: [...dataFields, "memberships", "metadata"].join(","),
  sources: ["READ_SOURCE_TYPE_CONTACT"],
};
const marks = {
  personFields: "clientData,metadata",
  sources: ["READ_SOURCE_TYPE_CONTACT"],
};
const pictures = {
  personFields: "metadata,photos",
  sources: ["READ_SOURCE_TYPE_CONTACT", "READ_SOURCE_TYPE_PROFILE"],
};

type Asked = typeof contactData;

function queryOf(
  { personFields, sources }: Asked,
  more: Readonly<Record<string, string>> = {},
): URLSearchParams {
  const query = new URLSearchParams({ personFields, ...more });
  for (const source of sources) query.append("sources", source);
  return query;
}

const idIn = (name: string | undefined): string | undefined =>
  name?.split("/")[1];

function contactSource(from: Json): Json | undefined {
  return items(object(from, "metadata"), "sources").find(
    (one) => one["type"] === "CONTACT",
  );
}

// A linked Google account's own words are never the contact's.
function ofContact(entry: Json): boolean {
  const source = object(object(entry, "metadata"), "source");
  return (text(source, "type") ?? "CONTACT") === "CONTACT";
}

function contactOf(from: Json): Contact | undefined {
  const id = idIn(text(from, "resourceName"));
  const source = contactSource(from);
  const etag = text(source, "etag");
  const updated = text(source, "updateTime");
  if (
    id === undefined ||
    source === undefined ||
    etag === undefined ||
    updated === undefined
  )
    return undefined;
  const previous = object(from, "metadata")?.["previousResourceNames"];
  return {
    id,
    etag,
    source: { type: "CONTACT", id: source["id"], etag },
    updated,
    google: Object.fromEntries(
      dataFields.map((field) => [field, items(from, field).filter(ofContact)]),
    ),
    groups: items(from, "memberships")
      .filter(ofContact)
      .flatMap(
        (one) =>
          text(object(one, "contactGroupMembership"), "contactGroupId") ?? [],
      ),
    previous: (Array.isArray(previous) ? previous : []).flatMap(
      (one) => (typeof one === "string" ? idIn(one) : undefined) ?? [],
    ),
  };
}

function markerIn(from: Json): string | undefined {
  return text(
    items(from, "clientData").find((one) => one["key"] === markerKey),
    "value",
  );
}

export const marked = (marker: string): Json => ({
  key: markerKey,
  value: marker,
});

function groupOf(from: Json): Group | undefined {
  const id = idIn(text(from, "resourceName"));
  if (id === undefined) return undefined;
  const builtIn = from["groupType"] !== "USER_CONTACT_GROUP";
  return {
    id,
    etag: text(from, "etag"),
    title: (builtIn ? ownGroups[id] : undefined) ?? text(from, "name") ?? "",
    builtIn,
    count: typeof from["memberCount"] === "number" ? from["memberCount"] : 0,
    updated: text(object(from, "metadata"), "updateTime"),
    marker: markerIn(from),
  };
}

/** Whether a person can have the group as a label, so it connects them in Marfa. */
export function isLabel({ id, builtIn }: Group): boolean {
  return !builtIn || id in ownGroups;
}

/** Google's own groups are always listed, and worth a row only where one holds someone. */
export function isShown(group: Group): boolean {
  return isLabel(group) && (!group.builtIn || group.count > 0);
}

function changedOf(from: Json): Changed | undefined {
  const id = idIn(text(from, "resourceName"));
  return id === undefined
    ? undefined
    : {
        id,
        etag: text(contactSource(from), "etag"),
        deleted: object(from, "metadata")?.["deleted"] === true,
      };
}

/** The contact's own photo, or else the one its linked account shows. */
function photoOf(from: Json): Photo | undefined {
  const id = idIn(text(from, "resourceName"));
  const photos = items(from, "photos").filter((one) => one["default"] !== true);
  const photo = photos.find(ofContact) ?? photos[0];
  return id === undefined ? undefined : { id, url: text(photo, "url") };
}

function read<T>(body: unknown, as: (from: Json) => T | undefined): T {
  const found = isJson(body) ? as(body) : undefined;
  if (found === undefined)
    throw new GoogleError(
      "Google answered without what was asked for",
      "passing",
    );
  return found;
}

export function isGone(error: unknown): boolean {
  return error instanceof GoogleError && error.status === 404;
}

async function orGone<T>(asked: Promise<T>): Promise<T | undefined> {
  try {
    return await asked;
  } catch (error) {
    if (isGone(error)) return undefined;
    throw error;
  }
}

const peoplePath = "/people/me/connections";
const groupsPath =
  "/contactGroups?pageSize=1000&groupFields=clientData,groupType,memberCount,metadata,name";
const contactPath = (id: string): string => `/people/${encodeURIComponent(id)}`;
const groupPath = (id: string): string =>
  `/contactGroups/${encodeURIComponent(id)}`;

interface Pages<T> {
  readonly all: T[];
  readonly token: string | undefined;
}

type Ask = (path: string) => Promise<unknown>;

async function pages<T>(
  ask: Ask,
  path: string,
  key: string,
  as: (from: Json) => T | undefined,
): Promise<Pages<T>> {
  const all: T[] = [];
  let next: string | undefined;
  for (let asked = 0; asked < mostPages; asked += 1) {
    const page = read(
      await ask(
        next === undefined
          ? path
          : `${path}&pageToken=${encodeURIComponent(next)}`,
      ),
      (one) => one,
    );
    all.push(...items(page, key).flatMap((one) => as(one) ?? []));
    next = text(page, "nextPageToken");
    if (next === undefined) return { all, token: text(page, "nextSyncToken") };
  }
  throw new GoogleError("Google kept answering pages", "passing");
}

/** Every account has Google's own groups, so none of them is an answer gone wrong. */
export async function groupsFrom(ask: Ask): Promise<Group[]> {
  const { all } = await pages(ask, groupsPath, "contactGroups", groupOf);
  if (!all.some((one) => one.id === myContacts))
    throw new GoogleError("Google answered without its own groups", "passing");
  return all;
}

/** `undefined` where Google won't go on from the token, and wants a whole read. */
export async function changesFrom(
  ask: Ask,
  token: string,
): Promise<{ all: Changed[]; token: string } | undefined> {
  const query = queryOf(
    { ...marks, personFields: "metadata" },
    { pageSize: "1000", requestSyncToken: "true", syncToken: token },
  );
  try {
    const { all, token: next } = await pages(
      ask,
      `${peoplePath}?${query.toString()}`,
      "connections",
      changedOf,
    );
    return next === undefined ? undefined : { all, token: next };
  } catch (error) {
    // An expired token is documented as a 410, and a malformed one answers a
    // 400 as any bad request does (People API, live check 2026-12-17).
    if (
      error instanceof GoogleError &&
      (error.status === 400 || error.status === 410)
    )
      return undefined;
    throw error;
  }
}

/**
 * How fast the process asks, under what Google allows a person each minute
 * (60 reads, 30 edits, 30 deletes and group changes), so the owner's other apps
 * keep some room.
 */
export class Pace {
  readonly reads: Pacer;
  readonly edits: Pacer;
  readonly deletes: Pacer;

  constructor(clock?: PacerClock) {
    const at = (perMinute: number): Pacer =>
      new Pacer({ perMinute, ...(clock !== undefined && { clock }) });
    this.reads = at(45);
    this.edits = at(25);
    this.deletes = at(25);
  }
}

export class PeopleApi {
  constructor(
    private readonly google: Google,
    private readonly base: string,
    private readonly pace: Pace,
  ) {}

  private async send(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    pacer?: Pacer,
    body?: Json,
  ): Promise<unknown> {
    await pacer?.permit({ signal: this.google.signal });
    return this.google.json(`${this.base}${path}`, {
      method,
      ...(body !== undefined && {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
  }

  private readonly ask: Ask = (path) => this.send("GET", path, this.pace.reads);

  private list<T>(
    asked: Asked,
    pageSize: string,
    as: (from: Json) => T | undefined,
    more: Readonly<Record<string, string>> = {},
  ): Promise<Pages<T>> {
    const query = queryOf(asked, { pageSize, ...more });
    return pages(
      this.ask,
      `${peoplePath}?${query.toString()}`,
      "connections",
      as,
    );
  }

  /** Every contact, with a token for what changes from now on. */
  async contacts(): Promise<{ all: Contact[]; token: string | undefined }> {
    const { all, token } = await this.list(contactData, "200", contactOf, {
      requestSyncToken: "true",
    });
    const cut = all.filter(({ google }) =>
      ["emailAddresses", "phoneNumbers"].some(
        (field) => items(google, field).length >= cutAt,
      ),
    );
    const whole = await this.batch(cut.map((one) => one.id));
    return {
      all: all.flatMap((one) =>
        cut.includes(one) ? (whole.get(one.id) ?? []) : [one],
      ),
      token,
    };
  }

  changes(token: string): ReturnType<typeof changesFrom> {
    return changesFrom(this.ask, token);
  }

  async photos(): Promise<Photo[]> {
    return (await this.list(pictures, "1000", photoOf)).all;
  }

  async photosOf(ids: readonly string[]): Promise<Photo[]> {
    const found = await this.each(ids, pictures, photoOf);
    return [...found.values()].flatMap((one) => one ?? []);
  }

  async count(): Promise<number> {
    const { all } = await this.list(
      { ...marks, personFields: "metadata" },
      "1000",
      changedOf,
    );
    return all.length;
  }

  /** The contacts that carry this marker. */
  async contactsMarked(marker: string): Promise<string[]> {
    const { all } = await this.list(marks, "1000", (from) =>
      markerIn(from) === marker ? changedOf(from) : undefined,
    );
    return all.map((one) => one.id);
  }

  /** Each one asked for, `undefined` where Google says itself that it is gone. */
  batch(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, Contact | undefined>> {
    return this.each(ids, contactData, contactOf);
  }

  private async each<T>(
    ids: readonly string[],
    asked: Asked,
    as: (from: Json) => T | undefined,
  ): Promise<Map<string, T | undefined>> {
    const found = new Map<string, T | undefined>();
    for (let at = 0; at < ids.length; at += atOnce) {
      const query = queryOf(asked);
      for (const id of ids.slice(at, at + atOnce))
        query.append("resourceNames", `people/${id}`);
      const body = read(
        await this.ask(`/people:batchGet?${query.toString()}`),
        (one) => one,
      );
      for (const one of items(body, "responses")) {
        const id = idIn(text(one, "requestedResourceName"));
        if (id === undefined) continue;
        const person = object(one, "person");
        const gone =
          one["httpStatusCode"] === 404 ||
          object(one, "status")?.["code"] === 5;
        const known = person === undefined ? undefined : as(person);
        if (known !== undefined) found.set(id, known);
        else if (gone) found.set(id, undefined);
      }
    }
    return found;
  }

  /** `undefined` where Google no longer has it. */
  contact(id: string): Promise<Contact | undefined> {
    const path = `${contactPath(id)}?${queryOf(contactData).toString()}`;
    return orGone(this.ask(path).then((body) => read(body, contactOf)));
  }

  async create(body: Json): Promise<Contact> {
    const path = `/people:createContact?${queryOf(contactData).toString()}`;
    return read(
      await this.send("POST", path, this.pace.edits, body),
      contactOf,
    );
  }

  /** Puts these fields in place of Google's, where it still is as it was read. */
  async edit({ id, etag, source }: Contact, fields: Json): Promise<Contact> {
    const query = queryOf(contactData, {
      updatePersonFields: Object.keys(fields).join(","),
    });
    return read(
      await this.send(
        "PATCH",
        `${contactPath(id)}:updateContact?${query.toString()}`,
        this.pace.edits,
        {
          resourceName: `people/${id}`,
          etag,
          metadata: { sources: [source] },
          ...fields,
        },
      ),
      contactOf,
    );
  }

  async remove(id: string): Promise<void> {
    await orGone(
      this.send(
        "DELETE",
        `${contactPath(id)}:deleteContact`,
        this.pace.deletes,
      ),
    );
  }

  groups(): Promise<Group[]> {
    return groupsFrom((path) => this.send("GET", path));
  }

  /** `undefined` where Google no longer has it. */
  group(id: string): Promise<Group | undefined> {
    const path = `${groupPath(id)}?groupFields=clientData,groupType,memberCount,metadata,name`;
    return orGone(this.send("GET", path).then((body) => read(body, groupOf)));
  }

  /** Who is in the group, or `undefined` where Google no longer has it. */
  async members(id: string): Promise<string[] | undefined> {
    const group = await this.group(id);
    if (group === undefined) return undefined;
    const path = `${groupPath(id)}?maxMembers=${String(group.count + 1_000)}`;
    const body = await orGone(this.send("GET", path));
    if (body === undefined) return undefined;
    const names = read(body, (one) => one)["memberResourceNames"];
    const ids = (Array.isArray(names) ? names : []).flatMap(
      (one) => (typeof one === "string" ? idIn(one) : undefined) ?? [],
    );
    if (ids.length < read(body, groupOf).count)
      throw new GoogleError(
        "Google left out some who have the label",
        "passing",
      );
    return ids;
  }

  async createGroup(title: string, marker: string): Promise<Group> {
    return read(
      await this.send("POST", "/contactGroups", this.pace.deletes, {
        contactGroup: { name: title, clientData: [marked(marker)] },
        readGroupFields: "clientData,groupType,memberCount,metadata,name",
      }),
      groupOf,
    );
  }

  async renameGroup({ id, etag }: Group, title: string): Promise<Group> {
    return read(
      await this.send("PUT", groupPath(id), this.pace.deletes, {
        contactGroup: {
          resourceName: `contactGroups/${id}`,
          etag,
          name: title,
        },
        updateGroupFields: "name",
        readGroupFields: "clientData,groupType,memberCount,metadata,name",
      }),
      groupOf,
    );
  }

  async join(group: string, ids: readonly string[]): Promise<void> {
    for (let at = 0; at < ids.length; at += membersAtOnce)
      await this.modify(group, {
        resourceNamesToAdd: ids
          .slice(at, at + membersAtOnce)
          .map((id) => `people/${id}`),
      });
  }

  async leave(group: string, id: string): Promise<void> {
    await this.modify(group, { resourceNamesToRemove: [`people/${id}`] });
  }

  private async modify(group: string, body: Json): Promise<void> {
    await this.send(
      "POST",
      `${groupPath(group)}/members:modify`,
      this.pace.deletes,
      body,
    );
  }

  permitToDelete(): Promise<void> {
    return this.pace.deletes.permit({ signal: this.google.signal });
  }

  /** At once, so take `permitToDelete` first. */
  async deleteGroup(id: string): Promise<void> {
    await orGone(this.send("DELETE", `${groupPath(id)}?deleteContacts=false`));
  }
}
