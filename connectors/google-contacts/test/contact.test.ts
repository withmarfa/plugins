import { describe, expect, it } from "vitest";
import {
  editContact,
  holdsMore,
  originalOf,
  restoredContact,
  showContact,
} from "../src/contact.js";
import type { Json } from "../src/json.js";
import {
  kept,
  type Form,
} from "../../../scripts/proof/google-contacts-stub.js";
import { Random } from "./random.js";

const date = { year: 1990, month: 6, day: 4 };
const primary = { metadata: { primary: true } };

// Whole entries of every field, with members and values no row shows among them.
const entries: Readonly<Record<string, readonly Form[]>> = {
  names: [
    { unstructuredName: "Ann Lee" },
    { givenName: "Ann", familyName: "Lee", honorificPrefix: "Dr" },
    { unstructuredName: "The boss", givenName: "Ann", familyName: "Lee" },
    { givenName: "Ann", phoneticFullName: "an" },
    { phoneticGivenName: "an" },
  ],
  nicknames: [{ value: "Annie" }, { value: "Al", type: "DEFAULT" }],
  organizations: [
    { name: "Marfa", title: "Cook", type: "work" },
    { name: "Marfa" },
    { title: "Cook", department: "Kitchen", startDate: date },
    { startDate: date, type: "work" },
  ],
  emailAddresses: [
    { value: "ann@example.com", type: "home" },
    { value: "ann@example.com", displayName: "Ann", ...primary },
    { value: "not an email", type: "work" },
  ],
  phoneNumbers: [
    { value: "+44 20 7946 0000", type: "workFax" },
    { value: "ask Bob", type: "work fax" },
  ],
  addresses: [
    { streetAddress: "1 High St", city: "Marfa", countryCode: "US" },
    { streetAddress: "1 High St", extendedAddress: "Flat 2", type: "home" },
    { formattedValue: "1 High St\nMarfa" },
    { city: "Marfa", formattedValue: "Somewhere else" },
  ],
  birthdays: [
    { date },
    { date: { month: 2, day: 29 } },
    { text: "in June" },
    { date, text: "4 June" },
    { date: { year: 2023, month: 2, day: 29 } },
  ],
  events: [
    { date, type: "anniversary" },
    { date: { month: 6, day: 4 } },
    { date: { year: 2023, month: 2, day: 30 }, type: "other" },
  ],
  urls: [{ value: "marfa.so", type: "homePage" }, { value: "x:y" }],
  relations: [{ person: "Bob", type: "domesticPartner" }, { person: "Al" }],
  userDefined: [
    { key: "Size", value: "M" },
    { key: "Size", value: " M " },
  ],
  biographies: [
    { value: "Met in Marfa", contentType: "TEXT_PLAIN" },
    { value: "<b>Ann</b>", contentType: "TEXT_HTML" },
    { value: "a\u0000b" },
  ],
  genders: [{ value: "female", addressMeAs: "she/her" }, { value: "Own word" }],
  imClients: [{ username: "ann", protocol: "jabber" }],
  sipAddresses: [{ value: "sip:ann@example.com" }],
  clientData: [{ key: "other-app", value: "1" }],
  occupations: [{ value: "Cook" }],
};

// Google keeps one of each of these in a contact.
const single = ["names", "birthdays", "genders", "biographies"];

function drawn(random: Random): Record<string, Form[]> {
  return kept(
    Object.fromEntries(
      Object.entries(entries)
        .filter(() => random.chance(40))
        .map(([field, all]) => [
          field,
          random.many(single.includes(field) ? 1 : 3, () => random.pick(all)),
        ]),
    ),
  );
}

const rowOf = (google: Json): Record<string, unknown> => ({
  contact_id: "c1",
  ...showContact(google),
  original_values: originalOf(google) ?? null,
});

describe("a contact and its row", () => {
  it("make the same contact again from the row alone, whatever it holds", () => {
    for (let seed = 1; seed < 4_000; seed += 1) {
      const google = drawn(new Random(seed));
      const body = restoredContact(rowOf(google));
      const again = kept(body);
      expect(holdsMore(google, body), JSON.stringify(google)).toBe(false);
      expect(holdsMore(google, again), JSON.stringify(google)).toBe(false);
      expect(holdsMore(again, google), JSON.stringify(google)).toBe(false);
      expect(rowOf(again)).toEqual(rowOf(google));
    }
  });

  it("leave out only what an edit stands for", () => {
    const row = { name: "Ada King", given_name: "Ada", family_name: "King" };
    const names = (edit: Record<string, unknown>): unknown =>
      restoredContact({ ...row, ...edit }, new Set(Object.keys(edit)))["names"];
    expect(names({ name: "Grace" })).toEqual([{ unstructuredName: "Grace" }]);
    expect(names({ family_name: "Lovelace" })).toEqual([
      { givenName: "Ada", familyName: "Lovelace" },
    ]);
    expect(names({ given_name: null, family_name: null })).toEqual([
      { unstructuredName: "Ada King" },
    ]);
  });

  it("lose nothing a row doesn't show when every field changes", () => {
    const fields = [
      "nickname",
      "organization",
      "job_title",
      "notes",
      "emails",
      "other_organizations",
    ];
    for (let seed = 1; seed < 2_000; seed += 1) {
      const random = new Random(seed);
      const google = drawn(random);
      const row = { ...showContact(google), ...showContact(drawn(random)) };
      const changed = fields.filter(() => random.chance(50));
      let edited: Record<string, Json[]>;
      try {
        edited = editContact(
          google,
          row,
          changed,
          showContact(google),
          undefined,
        );
      } catch (error) {
        expect(error).toMatchObject({ name: "Unsendable" });
        continue;
      }
      const after = kept({ ...google, ...edited });
      const shown = showContact(after);
      for (const field of ["emails", "notes"].filter((one) =>
        changed.includes(one),
      ))
        expect(shown[field]).toEqual(row[field]);
      for (const field of ["imClients", "clientData", "events"])
        expect(after[field]).toEqual(google[field]);
      expect(
        (after["emailAddresses"] ?? []).filter(
          (one) => one["value"] === "not an email",
        ),
      ).toEqual(
        (google["emailAddresses"] ?? []).filter(
          (one) => one["value"] === "not an email",
        ),
      );
    }
  });
});
