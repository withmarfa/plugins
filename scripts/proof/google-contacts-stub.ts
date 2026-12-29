import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createResettingServer } from "./resetting-server.js";

// A stand-in for the Google People API that answers as the live one did when
// each case was tried against it on 2026-12-17.

export type Form = Record<string, unknown>;
type Fields = Record<string, Form[]>;

export interface StubPerson {
  readonly id: string;
  fields: Fields;
  readonly groups: Set<string>;
  updated: string;
  /** Raised by every write, one that changes nothing included. */
  edition: number;
  /** Where its last change comes in the feed. */
  at: number;
  /** In Google's Trash, or gone for good. */
  gone?: "binned" | "purged";
  photo?: string;
  /** What the linked Google account says of itself. */
  profile?: { name: string; photo?: string };
  /** The ids it had before. */
  previous?: string[];
}

export interface StubGroup {
  readonly id: string;
  name: string;
  readonly system: boolean;
  clientData: Form[];
  updated: string;
  /** How many more requests that name it Google answers as before it was made or deleted. */
  unsettled: number;
}

/**
 * What goes wrong with a request. `lost` and `garbled` happen after Google did
 * what was asked, and the others instead of it; `hung` never answers, before it
 * is done or, with `after`, once it is.
 */
export type Fault =
  | {
      kind:
        | "lost"
        | "garbled"
        | "down"
        | "throttled"
        | "missing"
        | "invalid"
        | "ended"
        | "hung";
    }
  | { kind: "hung"; after: true };

interface Armed {
  readonly on: RegExp;
  readonly fault: Fault;
  left: number;
}

interface Reply {
  readonly status: number;
  readonly body?: unknown;
}

class Refusal extends Error {
  constructor(readonly reply: Reply) {
    super("refused");
  }
}

function refused(
  code: number,
  status: string,
  message: string,
  details?: Form,
): Refusal {
  return new Refusal({
    status: code,
    body: {
      error: {
        code,
        message,
        status,
        ...(details !== undefined && { details: [details] }),
      },
    },
  });
}

const invalid = (message: string): Refusal =>
  refused(400, "INVALID_ARGUMENT", message);
const missing = (): Refusal =>
  refused(404, "NOT_FOUND", "Requested entity was not found.");

const tooLarge = (): Refusal =>
  refused(429, "RESOURCE_EXHAUSTED", "Resource has been exhausted.", {
    "@type": "type.googleapis.com/google.rpc.QuotaFailure",
    violations: [
      { subject: "DATA_TOO_LARGE", description: "FBS quota limit exceeded." },
    ],
  });

const weekMs = 7 * 86_400_000;
const systemGroups = [
  "myContacts",
  "starred",
  "friends",
  "family",
  "coworkers",
  "all",
  "blocked",
  "chatBuddies",
] as const;

const textIn = (from: Form | undefined, key: string): string =>
  typeof from?.[key] === "string" ? from[key] : "";

/** The fields as Google keeps them, or the error it refuses them with. */
export function kept(fields: Fields): Fields {
  if (Buffer.byteLength(JSON.stringify(fields)) > 128 * 1024) throw tooLarge();
  return Object.fromEntries(
    Object.entries(fields).flatMap(([field, all]) => {
      const left = all.flatMap((one): Form[] => {
        const entry = keptEntry(field, one);
        return entry === undefined ? [] : [entry];
      });
      return left.length === 0 ? [] : [[field, left] as const];
    }),
  );
}

const nameParts = [
  "honorificPrefix",
  "givenName",
  "middleName",
  "familyName",
  "honorificSuffix",
] as const;
const valueOf: Readonly<Record<string, readonly string[]>> = {
  organizations: ["name", "title", "department", "startDate", "type"],
  events: ["date"],
  relations: ["person"],
  imClients: ["username"],
  names: [
    ...nameParts,
    "unstructuredName",
    "phoneticGivenName",
    "phoneticMiddleName",
    "phoneticFamilyName",
  ],
  addresses: [
    "formattedValue",
    "streetAddress",
    "extendedAddress",
    "poBox",
    "city",
    "region",
    "postalCode",
    "country",
  ],
};

function keptEntry(field: string, sent: Form): Form | undefined {
  const entry: Form = Object.fromEntries(
    Object.entries(sent).filter(([key, value]) =>
      ![
        "metadata",
        "displayName",
        "displayNameLastFirst",
        "formattedType",
        "canonicalForm",
      ].includes(key) ||
      (key === "displayName" && field !== "names")
        ? value !== "" && value !== null
        : false,
    ),
  );
  if (field === "userDefined" || field === "clientData") {
    if (entry["key"] === undefined || entry["value"] === undefined)
      throw invalid("A key and a value are required.");
    return entry;
  }
  if (field === "birthdays" || field === "events") {
    const date = entry["date"] as Form | undefined;
    if (date !== undefined && date["month"] === undefined)
      throw refused(500, "INTERNAL", "Internal error encountered.");
    return date === undefined && entry["text"] === undefined
      ? undefined
      : entry;
  }
  if ((valueOf[field] ?? ["value"]).every((key) => entry[key] === undefined))
    return undefined;
  if (field === "names") {
    const full = textIn(entry, "unstructuredName");
    const parts = nameParts.flatMap((key) => textIn(entry, key) || []);
    if (parts.length === 0 && full !== "") {
      const words = full.split(" ");
      const family = words.length > 1 ? words.pop() : undefined;
      entry["givenName"] = words.join(" ");
      if (family !== undefined) entry["familyName"] = family;
    }
    const shown = full === "" ? parts.join(" ") : full;
    if (shown !== "") {
      entry["displayName"] = shown;
      entry["unstructuredName"] = shown;
    }
  }
  if (field === "genders" && entry["value"] === "unspecified")
    entry["value"] = "other";
  if (field === "addresses" && entry["formattedValue"] === undefined)
    entry["formattedValue"] = (valueOf["addresses"] ?? [])
      .flatMap((key) => textIn(entry, key) || [])
      .join("\n");
  if (field === "phoneNumbers" && /^\+?[\d ]+$/.test(textIn(entry, "value")))
    entry["canonicalForm"] = textIn(entry, "value").replaceAll(" ", "");
  if (entry["type"] !== undefined && field !== "nicknames")
    entry["formattedType"] = textIn(entry, "type").toUpperCase();
  return entry;
}

export class PeopleStub {
  readonly people = new Map<string, StubPerson>();
  readonly groups = new Map<string, StubGroup>();
  // Deleted, though for a moment a read of one can still answer it.
  private readonly lingering = new Map<string, StubGroup>();
  /** Every request answered, as `METHOD /path?query`. */
  readonly calls: string[] = [];
  /** Runs before a request is answered, as a person at work in the meantime. */
  onCall: ((call: string) => void) | undefined;
  /** Answers what is not the People API's, such as a sign-in's token. */
  other: ((path: string, body: string) => Reply) | undefined;
  /** How long a change takes to reach the feed. */
  behindMs = 0;
  /**
   * How many requests that name a group made from now on are answered 404, and
   * how many reads of one deleted from now on still answer it.
   */
  settling = 0;
  /** What any sync token is refused with. */
  refuseToken: number | undefined;
  /** Contacts and groups that Google leaves out of its lists, though it has them. */
  hidden: ReadonlySet<string> = new Set();
  /** What a read of many contacts says of one, where it isn't what Google has. */
  inBatch: ((id: string) => "left out" | "not found" | undefined) | undefined;
  url = "";
  private readonly armed: Armed[] = [];
  private readonly waiters: (() => void)[] = [];
  private server: Server | undefined;
  private made = 0;
  private last = 0;
  private changes = 0;

  constructor(private readonly wall: () => number = Date.now) {
    for (const id of systemGroups)
      this.groups.set(id, {
        id,
        name: id,
        system: true,
        clientData: [],
        updated: this.stamp(),
        unsettled: 0,
      });
  }

  // A person's side, in Google's own app

  add(fields: Fields, groups: readonly StubGroup[] = []): StubPerson {
    const person: StubPerson = {
      id: `c${String(5_000_000_000_000 + (this.made += 1))}`,
      fields: kept(fields),
      groups: new Set(["myContacts", ...groups.map((one) => one.id)]),
      updated: "",
      edition: 0,
      at: 0,
    };
    this.people.set(person.id, person);
    this.touch(person);
    return person;
  }

  edit(person: StubPerson, fields: Fields): void {
    person.fields = kept({ ...person.fields, ...fields });
    this.touch(person);
  }

  /** Into Google's Trash, from which only its own app brings it back. */
  bin(person: StubPerson): void {
    person.gone = "binned";
    this.touch(person);
  }

  recover(person: StubPerson): void {
    Reflect.deleteProperty(person, "gone");
    this.touch(person);
  }

  addGroup(name: string, clientData: Form[] = []): StubGroup {
    const group: StubGroup = {
      id: (0x1000000 + (this.made += 1)).toString(16),
      name,
      system: false,
      clientData,
      updated: this.stamp(),
      unsettled: this.settling,
    };
    this.groups.set(group.id, group);
    return group;
  }

  group(id: string): StubGroup {
    const found = this.groups.get(id);
    if (found === undefined) throw new Error(`no group ${id}`);
    return found;
  }

  join(person: StubPerson, group: StubGroup): void {
    if (person.groups.has(group.id)) return;
    person.groups.add(group.id);
    this.touch(person);
  }

  leave(person: StubPerson, group: StubGroup): void {
    if (person.groups.delete(group.id)) this.touch(person);
  }

  /** Google deletes for good, and not into Trash, every contact left in no group. */
  dropGroup(group: StubGroup): void {
    this.groups.delete(group.id);
    this.lingering.set(group.id, { ...group, unsettled: this.settling });
    for (const person of this.people.values()) {
      if (!person.groups.delete(group.id)) continue;
      if (![...person.groups].some((id) => id !== "starred"))
        person.gone = "purged";
      this.touch(person);
    }
  }

  get live(): StubPerson[] {
    return [...this.people.values()].filter((one) => one.gone === undefined);
  }

  // Faults

  /** The next requests whose `METHOD /path` matches go wrong. */
  arm(on: RegExp, fault: Fault, times = 1): void {
    this.armed.push({ on, fault, left: times });
  }

  disarm(): void {
    this.armed.length = 0;
  }

  /** Resolves once a request hangs. */
  async hung(): Promise<void> {
    await new Promise<void>((done) => this.waiters.push(done));
  }

  // The API

  async start(): Promise<this> {
    this.server = createResettingServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const url = new URL(request.url ?? "/", "http://stand-in");
        const method = request.method ?? "GET";
        const call = `${method} ${url.pathname}${url.search}`;
        const send = ({ status, body: said }: Reply): void => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(said ?? {}));
        };
        if (!url.pathname.startsWith("/v1/")) {
          send(this.other?.(url.pathname, body) ?? { status: 404 });
          return;
        }
        this.calls.push(call);
        this.onCall?.(call);
        const fault = this.take(`${method} ${url.pathname}`);
        const instead = fault === undefined ? undefined : insteadOf(fault);
        if (instead !== undefined) {
          send(instead);
          return;
        }
        if (fault?.kind === "hung" && !("after" in fault)) {
          this.hang();
          return;
        }
        const reply = this.answer(
          method,
          decodeURIComponent(url.pathname.slice("/v1/".length)),
          url.searchParams,
          body === "" ? {} : (JSON.parse(body) as Form),
        );
        if (fault?.kind === "hung") this.hang();
        else if (fault?.kind === "lost") request.socket.destroy();
        else if (fault?.kind === "garbled") {
          response.writeHead(200, { "content-type": "text/html" });
          response.end("<html>Sorry</html>");
        } else send(reply);
      });
    });
    const listening = this.server;
    await new Promise<void>((done) => listening.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${String((listening.address() as AddressInfo).port)}`;
    return this;
  }

  async stop(): Promise<void> {
    const closing = this.server;
    if (closing === undefined) return;
    await new Promise<void>((done) => {
      closing.close(() => {
        done();
      });
      closing.closeAllConnections();
    });
  }

  private hang(): void {
    for (const done of this.waiters.splice(0)) done();
  }

  private take(call: string): Fault | undefined {
    const at = this.armed.findIndex((one) => one.on.test(call));
    const one = this.armed[at];
    if (one === undefined) return undefined;
    one.left -= 1;
    if (one.left === 0) this.armed.splice(at, 1);
    return one.fault;
  }

  private answer(
    method: string,
    path: string,
    query: URLSearchParams,
    body: Form,
  ): Reply {
    try {
      return {
        status: 200,
        body: path.startsWith("contactGroups")
          ? this.groupDoor(
              method,
              path.slice("contactGroups".length),
              query,
              body,
            )
          : this.peopleDoor(method, path.slice("people".length), query, body),
      };
    } catch (error) {
      if (error instanceof Refusal) return error.reply;
      throw error;
    }
  }

  private peopleDoor(
    method: string,
    path: string,
    query: URLSearchParams,
    body: Form,
  ): unknown {
    if (path === "/me/connections") return this.connections(query);
    if (path === ":batchGet") {
      const names = query.getAll("resourceNames");
      if (names.length > 200)
        throw invalid("The request has more than 200 resource names.");
      return {
        responses: names.flatMap((name) => {
          const id = name.slice("people/".length);
          const found = this.people.get(id);
          const said = this.inBatch?.(id);
          if (said === "left out") return [];
          return found === undefined ||
            found.gone !== undefined ||
            said === "not found"
            ? {
                httpStatusCode: 404,
                requestedResourceName: name,
                status: { code: 5, message: "Not found" },
              }
            : {
                httpStatusCode: 200,
                requestedResourceName: name,
                person: this.view(found, query),
              };
        }),
      };
    }
    if (path === ":createContact") {
      const groups = this.groupsIn(body);
      const person = this.add(fieldsIn(body));
      for (const id of groups) person.groups.add(id);
      return this.view(person, query);
    }
    const [id = "", act] = path.slice(1).split(":");
    const person = this.people.get(id);
    if (person === undefined || person.gone !== undefined) throw missing();
    if (act === "deleteContact" && method === "DELETE") {
      this.bin(person);
      return {};
    }
    if (act === "updateContact" && method === "PATCH") {
      const sources = (body["metadata"] as Form | undefined)?.["sources"];
      const [source] = Array.isArray(sources) ? (sources as Form[]) : [];
      if (source?.["id"] !== sourceId(person))
        throw invalid("The contact's source is required.");
      if (source["etag"] !== etagOf(person))
        throw refused(
          400,
          "FAILED_PRECONDITION",
          "Request person.etag is different than the current person.etag.",
        );
      const named = (query.get("updatePersonFields") ?? "").split(",");
      const sent = fieldsIn(body);
      this.edit(
        person,
        Object.fromEntries(
          named.map((field) => [
            field,
            primaryFirst(sent[field] ?? [], person.fields[field]?.[0]),
          ]),
        ),
      );
      return this.view(person, query);
    }
    return this.view(person, query);
  }

  private groupsIn(body: Form): string[] {
    const sent = (body["memberships"] ?? []) as {
      contactGroupMembership: { contactGroupResourceName: string };
    }[];
    return sent.map(({ contactGroupMembership: one }) => {
      const id = one.contactGroupResourceName.slice("contactGroups/".length);
      this.named(id);
      return id;
    });
  }

  // For a moment after a group is made, some of Google doesn't know it yet.
  private named(id: string): StubGroup {
    const group = this.groups.get(id);
    if (group === undefined) throw missing();
    if (group.unsettled > 0) {
      group.unsettled -= 1;
      throw missing();
    }
    return group;
  }

  private lingers(id: string): StubGroup | undefined {
    const group = this.lingering.get(id);
    if (group === undefined || this.settling === 0 || group.unsettled === 0)
      return undefined;
    group.unsettled -= 1;
    return group;
  }

  private connections(query: URLSearchParams): unknown {
    const token = query.get("syncToken");
    const visible = this.wall() - this.behindMs;
    const reached = [...this.people.values()]
      .filter((one) => Date.parse(one.updated) > visible)
      .reduce((least, one) => Math.min(least, one.at - 1), this.changes);
    let since = -1;
    let whole = this.wall();
    if (token !== null) {
      if (this.refuseToken !== undefined)
        throw refused(this.refuseToken, "INVALID_ARGUMENT", "Bad sync token.");
      const found = /^sync-(\d+)-(\d+)$/.exec(token);
      if (found === null) throw invalid("Sync token is invalid.");
      since = Number(found[1]);
      whole = Number(found[2]);
      if (this.wall() - whole >= weekMs)
        throw refused(400, "FAILED_PRECONDITION", "Sync token is expired.", {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "EXPIRED_SYNC_TOKEN",
        });
    }
    const all = [...this.people.values()]
      .filter((one) =>
        token === null
          ? one.gone === undefined && !this.hidden.has(one.id)
          : one.at > since && one.at <= reached,
      )
      .sort((a, b) => a.at - b.at);
    const size = Number(query.get("pageSize") ?? 100);
    const from = Number(query.get("pageToken") ?? 0);
    const next = from + size;
    return {
      ...(all.length > 0 && {
        connections: all.slice(from, next).map((one) =>
          one.gone === undefined
            ? cut(this.view(one, query))
            : {
                resourceName: `people/${one.id}`,
                etag: etagOf(one),
                metadata: { deleted: true, objectType: "PERSON" },
              },
        ),
      }),
      totalPeople: all.length,
      ...(next < all.length
        ? { nextPageToken: String(next) }
        : query.get("requestSyncToken") === "true" && {
            nextSyncToken: `sync-${String(reached)}-${String(whole)}`,
          }),
    };
  }

  private groupDoor(
    method: string,
    path: string,
    query: URLSearchParams,
    body: Form,
  ): unknown {
    if (path === "") {
      if (method === "POST") {
        const sent = body["contactGroup"] as Form;
        const name = this.freeName(sent);
        return this.groupView(
          this.addGroup(name, (sent["clientData"] ?? []) as Form[]),
        );
      }
      return {
        contactGroups: [...this.groups.values()]
          .filter((one) => !this.hidden.has(one.id))
          .map((one) => this.groupView(one)),
      };
    }
    const [id = "", act] = path.slice(1).split("/");
    if (act === "members:modify") return this.modify(this.named(id), body);
    const group =
      this.groups.get(id) ?? (method === "GET" ? this.lingers(id) : undefined);
    if (group === undefined) throw missing();
    if (method === "DELETE") {
      if (group.system) throw invalid("System groups can't be deleted.");
      this.dropGroup(group);
      return {};
    }
    if (method === "PUT") {
      const sent = body["contactGroup"] as Form;
      if (sent["etag"] === undefined) throw invalid("An etag is required.");
      group.name = this.freeName(sent, group);
      group.updated = this.stamp();
      return this.groupView(group);
    }
    const members = this.membersOf(group).map((one) => `people/${one.id}`);
    return {
      ...this.groupView(group),
      memberResourceNames: members.slice(0, Number(query.get("maxMembers"))),
    };
  }

  private freeName(sent: Form, own?: StubGroup): string {
    const name = textIn(sent, "name");
    if (name === "" || name.length > 1_000) throw invalid("Invalid name.");
    if (
      [...this.groups.values()].some((one) => one !== own && one.name === name)
    )
      throw refused(
        409,
        "ALREADY_EXISTS",
        "Contact group name already exists.",
      );
    return name;
  }

  private modify(group: StubGroup, body: Form): unknown {
    if (group.system && !["myContacts", "starred"].includes(group.id))
      throw invalid("Contacts can't be added to this group.");
    const asked = (key: string): StubPerson[] =>
      ((body[key] ?? []) as string[]).flatMap((name) => {
        const found = this.people.get(name.slice("people/".length));
        return found === undefined || found.gone !== undefined ? [] : [found];
      });
    for (const person of asked("resourceNamesToAdd")) this.join(person, group);
    const last = asked("resourceNamesToRemove").filter((person) => {
      const others = [...person.groups].filter(
        (id) => id !== group.id && id !== "starred",
      );
      if (others.length === 0 && group.id !== "starred") return true;
      this.leave(person, group);
      return false;
    });
    return last.length === 0
      ? {}
      : {
          canNotRemoveLastContactGroupResourceNames: last.map(
            (one) => `people/${one.id}`,
          ),
        };
  }

  membersOf(group: StubGroup): StubPerson[] {
    return this.live.filter((one) => one.groups.has(group.id));
  }

  private groupView(group: StubGroup): Form {
    const memberCount = this.membersOf(group).length;
    return {
      resourceName: `contactGroups/${group.id}`,
      etag: `"${group.updated}"`,
      metadata: { updateTime: group.updated },
      groupType: group.system ? "SYSTEM_CONTACT_GROUP" : "USER_CONTACT_GROUP",
      name: group.name,
      formattedName: group.system
        ? group.name.charAt(0).toUpperCase() + group.name.slice(1)
        : group.name,
      ...(memberCount > 0 && { memberCount }),
      ...(group.clientData.length > 0 && { clientData: group.clientData }),
    };
  }

  private view(person: StubPerson, query: URLSearchParams): Form {
    const fields = (query.get("personFields") ?? "").split(",");
    const sources = query.getAll("sources");
    const profile =
      sources.length === 0 || sources.includes("READ_SOURCE_TYPE_PROFILE")
        ? person.profile
        : undefined;
    const contact = { type: "CONTACT", id: sourceId(person) };
    const theirs = { type: "PROFILE", id: "1" };
    const shown: Form = {};
    for (const field of fields) {
      const own = (person.fields[field] ?? []).map((one, at) => ({
        metadata: { ...(at === 0 && { primary: true }), source: contact },
        ...one,
      }));
      const mixed =
        field === "names" && profile !== undefined
          ? [
              { metadata: { source: theirs }, displayName: profile.name },
              ...own,
            ]
          : own;
      if (mixed.length > 0) shown[field] = mixed;
    }
    if (fields.includes("memberships"))
      shown["memberships"] = [...person.groups].map((id) => ({
        metadata: { source: contact },
        contactGroupMembership: {
          contactGroupId: id,
          contactGroupResourceName: `contactGroups/${id}`,
        },
      }));
    if (fields.includes("photos"))
      shown["photos"] = [
        ...(profile?.photo === undefined
          ? []
          : [{ metadata: { source: theirs }, url: profile.photo }]),
        person.photo === undefined
          ? {
              metadata: { source: contact },
              url: "https://photos.example.com/letter",
              default: true,
            }
          : { metadata: { source: contact }, url: person.photo },
      ];
    return {
      resourceName: `people/${person.id}`,
      etag: `%${String(person.edition)}`,
      ...(fields.includes("metadata") && {
        metadata: {
          objectType: "PERSON",
          ...(person.previous !== undefined && {
            previousResourceNames: person.previous.map((id) => `people/${id}`),
          }),
          sources: [
            {
              ...contact,
              etag: etagOf(person),
              updateTime: person.updated,
            },
          ],
        },
      }),
      ...shown,
    };
  }

  private touch(person: StubPerson): void {
    person.updated = this.stamp();
    person.edition += 1;
    person.at = this.changes += 1;
  }

  // Google's stamps have microseconds, so two changes in one test tick differ.
  private stamp(): string {
    this.last += 1;
    return `${new Date(this.wall()).toISOString().slice(0, -1)}${String(this.last % 1_000).padStart(3, "0")}Z`;
  }
}

function etagOf(person: StubPerson): string {
  return `#${person.id}-${String(person.edition)}`;
}

// Google writes the same number in base 10 in one and base 16 in the other.
function sourceId(person: StubPerson): string {
  return Number(person.id.slice(1)).toString(16);
}

function cut(person: Form): Form {
  for (const field of ["emailAddresses", "phoneNumbers"]) {
    const all = person[field];
    if (Array.isArray(all)) person[field] = all.slice(0, 100);
  }
  return person;
}

// The main entry stays first while it is sent at all, unless another is marked.
function primaryFirst(all: readonly Form[], main: Form | undefined): Form[] {
  const plain = (one: Form): Form =>
    Object.fromEntries(
      Object.entries(one).filter(([key]) => key !== "metadata"),
    );
  const marked = all.findIndex(
    (one) => (one["metadata"] as Form | undefined)?.["sourcePrimary"] === true,
  );
  const key = (one: Form | undefined): unknown =>
    one?.["value"] ?? one?.["name"] ?? one?.["streetAddress"];
  const at =
    marked >= 0
      ? marked
      : all.findIndex(
          (one) => key(one) !== undefined && key(one) === key(main),
        );
  return [
    ...all.filter((_, index) => index === at),
    ...all.filter((_, index) => index !== at),
  ].map(plain);
}

function fieldsIn(body: Form): Fields {
  return Object.fromEntries(
    Object.entries(body).filter(
      (pair): pair is [string, Form[]] =>
        Array.isArray(pair[1]) && pair[0] !== "memberships",
    ),
  );
}

function insteadOf(fault: Fault): Reply | undefined {
  switch (fault.kind) {
    case "throttled":
      return refused(429, "RESOURCE_EXHAUSTED", "Quota exceeded.", {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "RATE_LIMIT_EXCEEDED",
      }).reply;
    case "missing":
      return missing().reply;
    case "invalid":
      return invalid("Request contains an invalid argument.").reply;
    case "down":
      return refused(503, "UNAVAILABLE", "The service is unavailable.").reply;
    case "ended":
      return refused(
        401,
        "UNAUTHENTICATED",
        "Request had invalid authentication credentials.",
      ).reply;
    default:
      return undefined;
  }
}
