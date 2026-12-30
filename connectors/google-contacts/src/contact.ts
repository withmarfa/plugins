import { canonical, isJson, items, text, type Json } from "./json.js";
import {
  hasParts,
  listFields,
  organizations,
  rowEntries,
  showEntry,
  type ListField,
  type RowEntry,
} from "./lists.js";
import { mergeList } from "./merge.js";
import { dateOf, dateText, isText, Unsendable } from "./values.js";

export type Properties = Readonly<Record<string, unknown>>;

const parts = {
  given_name: "givenName",
  middle_name: "middleName",
  family_name: "familyName",
  prefix: "honorificPrefix",
  suffix: "honorificSuffix",
} as const;
const phonetics = {
  phonetic_given_name: "phoneticGivenName",
  phonetic_middle_name: "phoneticMiddleName",
  phonetic_family_name: "phoneticFamilyName",
} as const;
const work = {
  organization: "name",
  job_title: "title",
  department: "department",
} as const;

/**
 * Google keeps pronouns only beside a gender, so without one they stay in
 * Marfa. Where the row still has a gender that Google doesn't, Google let go of
 * both.
 */
export function finerFields(row: Properties, entry: Properties): string[] {
  return text(row, "pronouns") !== undefined &&
    text(row, "gender") === undefined &&
    text(entry, "gender") === undefined
    ? ["pronouns"]
    : [];
}

/** The fields that show Google's one list of organizations. */
export const organizationFields = [...Object.keys(work), organizations.field];

/** The fields that show one member of the first entry of one of Google's. */
const singles: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  names: { ...parts, ...phonetics },
  nicknames: { nickname: "value" },
  organizations: work,
  genders: { gender: "value", pronouns: "addressMeAs" },
  biographies: { notes: "value" },
};

/** The fields that hold one value, and not a list. */
export const singleFields = [
  "name",
  "birthday",
  "birthday_without_year",
  ...Object.values(singles).flatMap((members) => Object.keys(members)),
];

const unnamed = "Unnamed contact";

/** Everything of a contact's that a person or an app wrote, besides its groups. */
export const dataFields = [
  "addresses",
  "biographies",
  "birthdays",
  "calendarUrls",
  "clientData",
  "emailAddresses",
  "events",
  "externalIds",
  "genders",
  "imClients",
  "interests",
  "locales",
  "locations",
  "miscKeywords",
  "names",
  "nicknames",
  "occupations",
  "organizations",
  "phoneNumbers",
  "relations",
  "sipAddresses",
  "urls",
  "userDefined",
] as const;

/** The `clientData` by which the connector finds what it made. */
export const markerKey = "marfa";

function rawName(google: Json): string | undefined {
  const first = items(google, "names")[0];
  return text(first, "displayName") ?? text(first, "unstructuredName");
}

function listIn(google: Json, list: ListField): Json[] {
  const all = items(google, list.google);
  return list === organizations ? all.slice(1) : all;
}

/** Google's contact in the row's fields, with `null` for each it has nothing for. */
export function showContact(google: Json): Record<string, unknown> {
  const shown: Record<string, unknown> = {};
  for (const [field, members] of Object.entries(singles)) {
    const first = items(google, field)[0];
    for (const [name, key] of Object.entries(members)) {
      const value = text(first, key);
      shown[name] = isText(value) ? value : null;
    }
  }
  const birthday = dateText(items(google, "birthdays")[0]?.["date"]);
  const yearless = birthday?.startsWith("--") === true;
  shown["birthday"] = yearless ? null : (birthday ?? null);
  shown["birthday_without_year"] = yearless ? birthday : null;
  for (const list of listFields) {
    const entries = listIn(google, list)
      .map((raw) => showEntry(list, raw))
      .filter((one) => one !== undefined);
    shown[list.field] = entries.length === 0 ? null : entries;
  }
  const name = rawName(google);
  shown["name"] = isText(name) ? name : standIn(shown);
  return shown;
}

/** What names a contact with no name, as Google's own pages do. */
function standIn(row: Properties): string {
  const first = (field: string): string | undefined => {
    return text(items(row, field)[0], "value");
  };
  return (
    text(row, "nickname") ??
    text(row, "organization") ??
    first("emails") ??
    first("phones") ??
    unnamed
  );
}

/** Whether the row and Google's contact say the same in this field. */
export function isSame(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

const readable = (field: string): string => field.replaceAll("_", " ");

function isHidden(google: Json, field: string): boolean {
  if (field.startsWith("birthday")) {
    const [first] = items(google, "birthdays");
    return first !== undefined && dateText(first["date"]) === undefined;
  }
  const [list = "", members] =
    Object.entries(singles).find(([, one]) => field in one) ?? [];
  const value =
    field === "name"
      ? rawName(google)
      : text(items(google, list)[0], members?.[field] ?? "");
  return value !== undefined && !isText(value);
}

function setMembers(
  first: Json,
  members: Readonly<Record<string, string>>,
  row: Properties,
  wanted: ReadonlySet<string>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...first };
  for (const [field, key] of Object.entries(members)) {
    if (!wanted.has(field)) continue;
    const value = text(row, field);
    if (value === undefined) Reflect.deleteProperty(next, key);
    else next[key] = value;
  }
  return next;
}

const shownNames = ["displayName", "displayNameLastFirst"] as const;

function editNames(
  google: Json,
  row: Properties,
  wanted: ReadonlySet<string>,
): Json[] {
  const [first = {}, ...others] = items(google, "names");
  const name = rawName(google);
  const next = setMembers(first, { ...parts, ...phonetics }, row, wanted);
  for (const key of shownNames) Reflect.deleteProperty(next, key);
  const parted = Object.keys(parts).some((field) => wanted.has(field));
  if (wanted.has("name")) {
    next["unstructuredName"] = text(row, "name");
    // Google makes the parts of the new name, and keeps old ones sent with it.
    if (!parted)
      for (const key of Object.values(parts)) Reflect.deleteProperty(next, key);
  } else if (parted) {
    // Google keeps showing the old name where it is sent beside new parts.
    Reflect.deleteProperty(next, "unstructuredName");
    if (Object.values(parts).every((key) => next[key] === undefined))
      next["unstructuredName"] = name;
  }
  return [next, ...others];
}

function editBirthdays(
  google: Json,
  row: Properties,
  wanted: ReadonlySet<string>,
): Json[] {
  const others = items(google, "birthdays").slice(1);
  const full = text(row, "birthday");
  const yearless = text(row, "birthday_without_year");
  // The row still shows the old one beside the one that was edited.
  const value = wanted.has("birthday")
    ? (full ?? yearless)
    : (yearless ?? full);
  if (value === undefined) return others;
  const date = dateOf(value);
  if (date === undefined)
    throw new Unsendable(
      `"${value}" isn't a birthday, such as 1990-06-04, or --06-04 without a year`,
    );
  return [{ date }, ...others];
}

interface Organizations {
  readonly main: RowEntry | undefined;
  readonly others: readonly RowEntry[];
}

function organizationsIn(row: Properties): Organizations {
  const { organization: name, job_title, department } = row;
  return {
    main: rowEntries(organizations, [{ name, job_title, department }])[0],
    others: rowEntries(organizations, row["other_organizations"]),
  };
}

const isSameWork = (a: RowEntry | undefined, b: RowEntry | undefined) =>
  isSame({ ...a, label: undefined }, { ...b, label: undefined });

// Without the unmapped fields, clearing one field can look like removing the organization.
export function withHeldWork(
  google: Json,
  row: Properties,
  written: readonly string[],
): Properties {
  const shown = showContact(google);
  const left = Object.keys(work).filter((field) => !written.includes(field));
  return {
    ...row,
    ...Object.fromEntries(left.map((field) => [field, shown[field]])),
  };
}

function holdsBeyondWork(raw: Json): boolean {
  const said = [...Object.values(work), "type", "current", ...workedOut];
  return Object.keys(raw).some((key) => !said.includes(key));
}

/** The main organization and the others as one list, as Google keeps them. */
function oneList(
  { main, others }: Organizations,
  like: readonly RowEntry[],
  label: string | undefined,
): RowEntry[] {
  if (main === undefined) return [...others];
  // The row doesn't show the main one's label.
  const found = like.find((one) => isSameWork(one, main)) ?? { label };
  return rowEntries(organizations, [
    { ...main, label: found.label },
    ...others,
  ]);
}

function editOrganizations(
  google: Json,
  row: Properties,
  changed: ReadonlySet<string>,
  agreed: Properties | undefined,
  unanswered: RowEntry | undefined,
): Json[] {
  const all = items(google, "organizations");
  const held = all
    .map((raw) => showEntry(organizations, raw))
    .filter((one) => one !== undefined);
  const shown = showContact(google);
  const before = organizationsIn({
    ...row,
    ...Object.fromEntries(
      organizationFields
        .filter((field) => changed.has(field))
        .map((field) => [
          field,
          agreed !== undefined && field in agreed
            ? agreed[field]
            : field in work
              ? shown[field]
              : undefined,
        ]),
    ),
  });
  const now = organizationsIn(row);
  // Google's first is its main one, so another sent with no main one beside it
  // is read back as that, and the row shows it twice until it is told: by the
  // answer, which `agreed` then holds, by the connector's own record, or, where
  // a run ended before either was kept, by Google holding just what was sent.
  const isTwice = ({ main, others }: Organizations): boolean =>
    others.some((one) => isSameWork(one, main)) &&
    held.filter((one) => isSameWork(one, main)).length === 1;
  const holdsOthers =
    now.main !== undefined &&
    isSameWork(now.main, held[0]) &&
    held.length === now.others.length &&
    held.every((one, at) => isSame(one, now.others[at]));
  const wasTwice = isTwice(before);
  const likeMain = ({ others }: Organizations): number =>
    others.filter((one) => isSameWork(one, before.main)).length;
  const emptied =
    before.main === undefined ||
    now.main !== undefined ||
    wasTwice ||
    likeMain(now) > likeMain(before)
      ? undefined
      : all.find(
          (raw) =>
            isSameWork(showEntry(organizations, raw), before.main) &&
            holdsBeyondWork(raw),
        );
  if (emptied !== undefined) {
    const rest = all.filter((raw) => raw !== emptied);
    const next = mergeList(organizations, before.others, now.others, rest);
    const left = setMembers(emptied, work, row, new Set(Object.keys(work)));
    next.splice(all.indexOf(emptied), 0, left);
    return next;
  }
  const was = oneList(
    wasTwice ? { ...before, main: undefined } : before,
    held,
    text(all[0], "type"),
  );
  const isEcho =
    (unanswered !== undefined &&
      isTwice(now) &&
      isSameWork(now.main, unanswered)) ||
    (wasTwice && isSameWork(now.main, before.main)) ||
    holdsOthers;
  const next = oneList(
    isEcho ? { ...now, main: undefined } : now,
    was,
    before.main && was[0]?.["label"],
  );
  return mergeList(organizations, was, next, all);
}

/**
 * The fields of Google's to send so that the contact holds what the row does in
 * the ones named, and everything else as it was. A list is merged with what
 * Google holds by now. Empty where Google holds it all already.
 */
export function editContact(
  google: Json,
  row: Properties,
  changed: Iterable<string>,
  agreed: Properties | undefined,
  unanswered: RowEntry | undefined,
): Record<string, Json[]> {
  const shown = showContact(google);
  for (const field of changed)
    if (isHidden(google, field) && !isSame(row[field], shown[field]))
      throw new Unsendable(
        `Google holds a ${readable(field)} that Marfa can't show, which this would replace. Change it in Google Contacts`,
      );
  return edited(google, row, changed, agreed, unanswered);
}

/**
 * The organization that Google takes as the main one from these fields, where
 * it isn't the row's main one.
 */
export function madeMain(
  row: Properties,
  fields: Readonly<Record<string, Json[]>>,
): RowEntry | undefined {
  const [first] = fields["organizations"] ?? [];
  const main = first && showEntry(organizations, first);
  return main === undefined || isSameWork(main, organizationsIn(row).main)
    ? undefined
    : main;
}

/** Whether the row shows the organization among its others. */
export function isOther(row: Properties, entry: RowEntry): boolean {
  return organizationsIn(row).others.some((one) => isSameWork(one, entry));
}

function edited(
  google: Json,
  row: Properties,
  changed: Iterable<string>,
  agreed?: Properties,
  unanswered?: RowEntry,
): Record<string, Json[]> {
  const shown = showContact(google);
  const all = new Set(changed);
  const wanted = new Set(
    [...all].filter((field) => !isSame(row[field], shown[field])),
  );
  if (wanted.has("gender") && text(row, "pronouns") !== undefined)
    wanted.add("pronouns");
  const next: Record<string, Json[]> = {};
  const any = (...fields: readonly string[]): boolean =>
    fields.some((field) => wanted.has(field));
  if (any("name", ...Object.keys({ ...parts, ...phonetics })))
    next["names"] = editNames(google, row, wanted);
  if (any("birthday", "birthday_without_year"))
    next["birthdays"] = editBirthdays(google, row, wanted);
  if (any(...organizationFields))
    next["organizations"] = editOrganizations(
      google,
      row,
      all,
      agreed,
      unanswered,
    );
  for (const field of ["nicknames", "genders", "biographies"]) {
    const members = singles[field] ?? {};
    if (!any(...Object.keys(members))) continue;
    const [first = {}, ...others] = items(google, field);
    const one = setMembers(first, members, row, wanted);
    next[field] = one["value"] === undefined ? others : [one, ...others];
  }
  for (const list of listFields)
    if (list !== organizations && wanted.has(list.field))
      next[list.google] = mergeList(
        list,
        rowEntries(list, agreed?.[list.field]),
        rowEntries(list, row[list.field]),
        items(google, list.google),
      );
  return Object.fromEntries(
    Object.entries(next)
      .filter(([field, all]) => !isSame(all, google[field]))
      .map(([field, all]) => [field, firstIsMain(all)]),
  );
}

// Google keeps the entry that was the main one first, whatever the order sent,
// unless another is marked (People API, live check 2026-12-17).
function firstIsMain(all: readonly Json[]): Json[] {
  return all.map((raw, at) => {
    const left: Record<string, unknown> = { ...raw };
    Reflect.deleteProperty(left, "metadata");
    if (at === 0 && all.length > 1) left["metadata"] = { sourcePrimary: true };
    return left;
  });
}

// What Google works out itself, or puts there where nothing was sent.
const workedOut = [
  "metadata",
  "formattedType",
  "formattedProtocol",
  "canonicalForm",
] as const;

function bare(field: string, raw: Json, unsaid: boolean): Json {
  const left: Record<string, unknown> = { ...raw };
  for (const key of workedOut) Reflect.deleteProperty(left, key);
  if (field === "genders" || (field === "addresses" && hasParts(raw)))
    Reflect.deleteProperty(left, "formattedValue");
  if (unsaid && field === "biographies" && raw["contentType"] === "TEXT_PLAIN")
    Reflect.deleteProperty(left, "contentType");
  if (unsaid && field === "nicknames" && raw["type"] === "DEFAULT")
    Reflect.deleteProperty(left, "type");
  if (field === "names") {
    if (unsaid) {
      left["name"] = text(raw, "displayName") ?? raw["unstructuredName"];
      if (left["unstructuredName"] === left["name"])
        Reflect.deleteProperty(left, "unstructuredName");
    }
    for (const key of shownNames) Reflect.deleteProperty(left, key);
  }
  return left;
}

/** Two contacts with the same of these hold the same details. */
function details(google: Json, field: string): string[] {
  return items(google, field)
    .filter((one) => field !== "clientData" || one["key"] !== markerKey)
    .map((one) => canonical(bare(field, one, true)))
    .filter((one) => one !== "null");
}

export const filled = (row: Properties): string[] =>
  Object.keys(row).filter((field) => !isSame(row[field], null));

/**
 * What the row's own fields don't say of the contact, as Google holds it, so
 * that the row alone is enough to make it again.
 */
export function originalOf(google: Json): Json | undefined {
  const shown = showContact(google);
  const built = edited(
    {},
    shown,
    filled(shown).filter(
      (field) => field !== "name" || isText(rawName(google)),
    ),
  );
  const kept = dataFields.flatMap((field) => {
    if (isSame(details(google, field), details(built, field))) return [];
    const all = items(google, field)
      .filter((one) => field !== "clientData" || one["key"] !== markerKey)
      .map((one) => ({
        ...bare(field, one, false),
        // The name a row with none of its own words for it shows.
        ...(field === "names" && { displayName: rawName(google) }),
      }));
    return [[field, all] as const];
  });
  return kept.length === 0 ? undefined : Object.fromEntries(kept);
}

// An edit not yet sent leaves beside it what the field it stands for said before.
function withoutStale(
  row: Properties,
  changed: ReadonlySet<string>,
): Properties {
  const left: Record<string, unknown> = { ...row };
  const split = Object.keys(parts);
  for (const [one, other] of [
    [["name"], split],
    [split, ["name"]],
    [["birthday"], ["birthday_without_year"]],
    [["birthday_without_year"], ["birthday"]],
  ] as const)
    if (
      one.some((field) => changed.has(field) && !isSame(row[field], null)) &&
      !other.some((field) => changed.has(field))
    )
      for (const field of other) Reflect.deleteProperty(left, field);
  return left;
}

/**
 * Everything the row knows of a contact, as a new one is made of it. `changed`
 * names what was edited and not yet sent.
 */
export function restoredContact(
  properties: Properties,
  changed: ReadonlySet<string> = new Set(),
): Record<string, Json[]> {
  const row = withoutStale(properties, changed);
  const original = isJson(row["original_values"]) ? row["original_values"] : {};
  const base = Object.fromEntries(
    dataFields.flatMap((field) => {
      const all = items(original, field);
      return all.length === 0 ? [] : [[field, all] as const];
    }),
  );
  const name = rawName(base);
  // What stands in for a name in a row read from Google is no name.
  const isNamed =
    text(row, "contact_id") === undefined ||
    row["name"] !== standIn(row) ||
    (name === undefined
      ? Object.keys(parts).some((part) => text(row, part) !== undefined)
      : isText(name));
  // A field the row has nothing in is one the owner's mapping may leave out.
  const fields = filled(row).filter((field) => field !== "name" || isNamed);
  const body = {
    ...base,
    ...edited(base, row, fields, showContact(base)),
  };
  return Object.fromEntries(
    Object.entries(body)
      .map(
        ([field, all]) =>
          [field, all.map((one) => bare(field, one, false))] as const,
      )
      .filter(([, all]) => all.length > 0),
  );
}

/** Whether Google holds a detail that making the contact from this body would lose. */
export function holdsMore(google: Json, body: Json): boolean {
  return dataFields.some((field) => {
    const held = details(body, field);
    return details(google, field).some((one) => !held.includes(one));
  });
}

/** As `holdsMore`, of a contact that Google has just made from this body. */
export function changedSinceMade(google: Json, body: Json): boolean {
  const [sent] = items(body, "names");
  const split = Object.values(parts);
  if (sent !== undefined && split.some((key) => sent[key] !== undefined))
    return holdsMore(google, body);
  // Google splits a name that was sent whole.
  const names = items(google, "names").map((one) =>
    Object.fromEntries(
      Object.entries(one).filter(
        ([key]) => !(split as readonly string[]).includes(key),
      ),
    ),
  );
  return holdsMore({ ...google, names }, body);
}
