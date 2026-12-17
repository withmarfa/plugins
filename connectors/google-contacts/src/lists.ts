import { isJson, object, text, type Json } from "./json.js";
import { dateOf, dateText, isEmail, isText, Unsendable } from "./values.js";

/** One entry of a list as the row holds it, with no empty members. */
export type RowEntry = Readonly<Record<string, string>>;
type Draft = Record<string, unknown>;

interface Member {
  readonly show: (raw: Json) => string | undefined;
  readonly set: (raw: Draft, to: string | undefined) => void;
}

/** How one list of the row and one of Google's say the same. */
export interface ListField {
  readonly field: string;
  readonly google: string;
  readonly members: Readonly<Record<string, Member>>;
  /** What tells one entry from another. */
  readonly identity: string;
  readonly required: readonly string[];
  readonly takes?: (entry: RowEntry) => boolean;
}

function set(raw: Draft, key: string, to: unknown): void {
  if (to === undefined) Reflect.deleteProperty(raw, key);
  else raw[key] = to;
}

function drop(raw: Draft, ...keys: readonly string[]): void {
  for (const key of keys) Reflect.deleteProperty(raw, key);
}

function member(key: string, ...stale: readonly string[]): Member {
  return {
    show: (raw) => text(raw, key),
    set: (raw, to) => {
      set(raw, key, to);
      drop(raw, ...stale);
    },
  };
}

/** Google's `type`, its own two-word ones as words. */
function label(...types: readonly string[]): Member {
  const words = new Map(
    types.map((one) => [
      one,
      one.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`),
    ]),
  );
  const back = new Map([...words].map(([type, word]) => [word, type]));
  return {
    show: (raw) => {
      const type = text(raw, "type");
      return type === undefined ? undefined : (words.get(type) ?? type);
    },
    set: (raw, to) => {
      set(raw, "type", to === undefined ? undefined : (back.get(to) ?? to));
      drop(raw, "formattedType");
    },
  };
}

const streetLines = ["streetAddress", "extendedAddress", "poBox"] as const;
export const addressParts = [
  ...streetLines,
  "city",
  "region",
  "postalCode",
  "country",
  "countryCode",
] as const;

export function hasParts(raw: Json): boolean {
  return addressParts.some((part) => text(raw, part) !== undefined);
}

function addressMember({ show, set: change }: Member): Member {
  return {
    show,
    set: (raw, to) => {
      // Google keeps the old words beside new parts, so they go, and words with
      // no parts beside them become the street first.
      if (!hasParts(raw))
        set(raw, "streetAddress", text(raw, "formattedValue"));
      drop(raw, "formattedValue");
      change(raw, to);
    },
  };
}

const street: Member = {
  show: (raw) =>
    hasParts(raw)
      ? streetLines.flatMap((line) => text(raw, line) ?? []).join("\n") ||
        undefined
      : text(raw, "formattedValue"),
  set: (raw, to) => {
    drop(raw, ...streetLines);
    set(raw, "streetAddress", to);
  },
};

const date: Member = {
  show: (raw) => dateText(object(raw, "date")),
  set: (raw, to) => {
    const date = to === undefined ? undefined : dateOf(to);
    if (date === undefined)
      throw new Unsendable(
        `"${to ?? ""}" isn't a date, such as 2011-06-04, or --06-04 without a year`,
      );
    raw["date"] = date;
  },
};

const plainLabel = label();

export const emails: ListField = {
  field: "emails",
  google: "emailAddresses",
  identity: "value",
  required: ["value"],
  members: { value: member("value"), label: plainLabel },
  takes: ({ value = "" }) => isEmail(value),
};

export const organizations: ListField = {
  field: "other_organizations",
  google: "organizations",
  identity: "name",
  required: [],
  members: {
    name: member("name"),
    job_title: member("title"),
    department: member("department"),
    label: plainLabel,
  },
};

export const listFields: readonly ListField[] = [
  emails,
  {
    field: "phones",
    google: "phoneNumbers",
    identity: "value",
    required: ["value"],
    members: {
      value: member("value", "canonicalForm"),
      label: label(
        "homeFax",
        "workFax",
        "otherFax",
        "workMobile",
        "workPager",
        "googleVoice",
      ),
    },
  },
  {
    field: "addresses",
    google: "addresses",
    identity: "street_address",
    required: [],
    members: {
      label: plainLabel,
      street_address: addressMember(street),
      locality: addressMember(member("city")),
      region: addressMember(member("region")),
      postal_code: addressMember(member("postalCode")),
      country: addressMember(member("country", "countryCode")),
    },
  },
  organizations,
  {
    field: "dates",
    google: "events",
    identity: "date",
    required: ["date"],
    members: { label: plainLabel, date },
  },
  {
    field: "websites",
    google: "urls",
    identity: "value",
    required: ["value"],
    members: {
      value: member("value"),
      label: label("homePage", "appInstallPage"),
    },
  },
  {
    field: "relations",
    google: "relations",
    identity: "name",
    required: ["name"],
    members: {
      name: member("person"),
      label: label("domesticPartner", "referredBy"),
    },
  },
  {
    field: "custom_fields",
    google: "userDefined",
    identity: "label",
    required: ["label", "value"],
    members: { label: member("key"), value: member("value") },
  },
];

/** The entry as the row shows it, or `undefined` for one Marfa can't hold. */
export function showEntry(list: ListField, raw: Json): RowEntry | undefined {
  const found = Object.entries(list.members).flatMap(([name, { show }]) => {
    const value = show(raw);
    return value === undefined ? [] : [[name, value] as const];
  });
  const entry: RowEntry = Object.fromEntries(found);
  const beyondLabel = found.some(
    ([name]) => name !== "label" || list.required.includes("label"),
  );
  return beyondLabel &&
    found.every(([, value]) => isText(value)) &&
    list.required.every((name) => entry[name] !== undefined) &&
    list.takes?.(entry) !== false
    ? entry
    : undefined;
}

/** Google's entry with the members that differ between the two changed. */
export function changeEntry(
  list: ListField,
  raw: Json,
  from: RowEntry,
  to: RowEntry,
): Json {
  const changed: Draft = { ...raw };
  for (const [name, { set: change }] of Object.entries(list.members))
    if (from[name] !== to[name]) change(changed, to[name]);
  return changed;
}

export function newEntry(list: ListField, to: RowEntry): Json {
  const missing = list.required.find((name) => to[name] === undefined);
  if (missing !== undefined)
    throw new Unsendable(
      `an entry of its ${list.field.replaceAll("_", " ")} has no ${missing}`,
    );
  return changeEntry(list, {}, {}, to);
}

/** A list as the row holds it, whatever an owner's mapping or a person left there. */
export function rowEntries(list: ListField, value: unknown): RowEntry[] {
  return (Array.isArray(value) ? value : [])
    .filter(isJson)
    .map((one) =>
      Object.fromEntries(
        Object.entries(one).filter(
          (pair): pair is [string, string] =>
            pair[0] in list.members &&
            typeof pair[1] === "string" &&
            pair[1] !== "",
        ),
      ),
    )
    .filter((one) => Object.keys(one).length > 0);
}
