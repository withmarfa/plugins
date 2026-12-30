import { afterEach, beforeEach, expect, test } from "vitest";
import { groupType } from "../src/config.js";
import { markerKey } from "../src/contact.js";
import type { Fault } from "../../../scripts/proof/google-contacts-stub.js";
import { named, World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
  w.people.add(named("Witness"));
  await w.once();
  w.soon();
});
afterEach(() => w.close());

const create = /^POST .*:createContact$/;
const createGroup = /^POST .*\/contactGroups$/;

const faults = [
  ["lost", "after"],
  ["garbled", "after"],
  ["hung", "before"],
  ["hung", "after"],
  ["down", "before"],
  ["throttled", "before"],
] as const;

/** A run in which this goes wrong, as a process that ends there where it hangs. */
async function faulty(
  on: RegExp,
  kind: Fault["kind"],
  when: "before" | "after",
): Promise<void> {
  if (kind === "hung") {
    expect(await w.killedAt(on, when)).toBe("killed");
    return;
  }
  w.people.arm(on, { kind });
  await w.once();
}

test("a contact made in Marfa is made in Google, in its new label and starred", async () => {
  w.people.settling = 2;
  const climbing = w.make({ title: "Climbing" }, groupType);
  const ada = w.make({
    name: "Ada King",
    prefix: "Countess",
    emails: [{ value: "ada@example.com", label: "home" }],
    phones: [{ value: "+44 20 7946 0000", label: "work fax" }],
    addresses: [{ street_address: "1 Lane\nFlat 2", locality: "London" }],
    birthday_without_year: "--12-10",
    websites: [{ value: "ada.example.com" }],
    custom_fields: [{ label: "Likes", value: "Tea" }],
    organization: "Analytical",
    notes: "Met in Turin",
    pronouns: "she/her",
  });
  w.into(ada, climbing);
  w.star(ada);
  await w.settled();

  const person = w.linked(ada);
  expect([...person.groups].sort()).toEqual(
    [w.group("Climbing").id, "myContacts", "starred"].sort(),
  );
  expect(w.row(w.group("Climbing")).id).toBe(climbing.id);
  expect(person.fields).toMatchObject({
    names: [{ honorificPrefix: "Countess", displayName: "Ada King" }],
    emailAddresses: [{ value: "ada@example.com", type: "home" }],
    phoneNumbers: [{ value: "+44 20 7946 0000", type: "workFax" }],
    addresses: [{ city: "London" }],
    birthdays: [{ date: { month: 12, day: 10 } }],
    urls: [{ value: "ada.example.com" }],
    userDefined: [{ key: "Likes", value: "Tea" }],
    organizations: [{ name: "Analytical" }],
    biographies: [{ value: "Met in Turin" }],
  });
  // Google keeps pronouns only beside a gender, so they stay in Marfa.
  expect(person.fields["genders"]).toBeUndefined();
  expect(w.row(person)).toMatchObject({
    id: ada.id,
    properties: { pronouns: "she/her" },
  });
  expect(w.row(person).properties["original_values"]).toBeUndefined();
  expect(w.people.live).toHaveLength(2);
  const wait = `google-contacts-pronouns:${ada.id}`;
  expect(Object.keys(w.harness.problems())).toEqual([wait]);

  w.soon();
  w.marfa.edit(ada.id, { gender: "female" });
  await w.settled();
  expect(person.fields["genders"]).toMatchObject([
    { value: "female", addressMeAs: "she/her" },
  ]);
  expect(w.harness.problems()).toEqual({});
});

test.each(faults)(
  "a create of a contact and its label %s (%s) makes one of each, beside twins by the same name",
  async (kind, when) => {
    w.people.add(named("Ada"));
    const ada = w.make({ name: "Ada", notes: "Mine" });
    const club = w.make({ title: "Club" }, groupType);
    w.into(ada, club);
    await faulty(create, kind, when);
    w.soon();
    await faulty(createGroup, kind, when);
    w.soon();
    await w.settled();
    expect(w.called("Ada")).toHaveLength(2);
    expect(w.linked(ada).fields).toMatchObject({
      biographies: [{ value: "Mine" }],
    });
    expect(w.row(w.group("Club")).id).toBe(club.id);
    expect(w.linked(ada).groups.has(w.group("Club").id)).toBe(true);
    expect(w.marfa.rows).toHaveLength(4);
    expect(w.harness.problems()).toEqual({});
  },
);

test("a create with no answer is named with its item's ID", async () => {
  const ada = w.make({ name: "Ada" });
  w.people.arm(create, { kind: "lost" });
  await w.once();
  w.soon();
  await w.once();
  expect(JSON.stringify([w.harness.lines, w.marfa.runs])).toContain(
    `never said whether it made \\"Ada\\" (${ada.id})`,
  );
});

test("a create lost and then edited in Google is the same contact, with Google's edit", async () => {
  const ada = w.make({ name: "Ada", notes: "Mine" });
  w.people.arm(create, { kind: "lost" });
  await w.once();
  w.soon();
  const [person] = w.called("Ada");
  if (person === undefined) throw new Error("not made");
  w.people.edit(person, { biographies: [{ value: "Theirs" }] });
  await w.settled();
  expect(w.row(person)).toMatchObject({
    id: ada.id,
    properties: { notes: "Theirs" },
  });
});

test("a label renamed in Google before its lost create is settled has that name in Marfa", async () => {
  const club = w.make({ title: "Club" }, groupType);
  w.people.arm(createGroup, { kind: "lost" });
  await w.once();
  w.soon();
  w.group("Club").name = "Theirs";
  await w.settled();
  expect(w.row(w.group("Theirs"))).toMatchObject({
    id: club.id,
    properties: { title: "Theirs" },
  });
});

test("a trash that overtakes a lost create deletes only what the create made", async () => {
  const twin = w.people.add(named("Ada"));
  const ada = w.make({ name: "Ada" });
  const club = w.make({ title: "Club" }, groupType);
  w.people.arm(create, { kind: "lost" });
  w.people.arm(createGroup, { kind: "lost" });
  await w.once();
  expect(w.called("Ada")).toHaveLength(2);
  w.marfa.trash(ada.id);
  w.marfa.trash(club.id);
  w.soon();
  await w.settled();
  expect(w.called("Ada")).toEqual([twin]);
  expect(() => w.group("Club")).toThrow("0 groups");
  expect(w.marfa.byId(ada.id).state).toBe("trashed");
  expect(w.harness.problems()).toEqual({});
});

test.each(["trash", "purge"] as const)(
  "a %s that overtakes a lost create leaves what someone added to in Google",
  async (act) => {
    const ada = w.make({ name: "Ada" });
    const grace = w.make({
      name: "Grace",
      emails: [{ value: "g@example.com" }],
    });
    const parted = w.make({ name: "Dr Lin", given_name: "Lin" });
    w.people.arm(create, { kind: "lost" }, 3);
    await w.once();
    w.soon();
    const [person] = w.called("Ada");
    if (person === undefined) throw new Error("not made");
    const made = () => [...w.called("Grace"), ...w.called("Dr Lin")];
    expect(made()).toHaveLength(2);
    w.people.edit(person, { phoneNumbers: [{ value: "1234" }] });
    for (const { id } of [ada, grace, parted]) {
      w.marfa.trash(id);
      if (act === "purge") w.marfa.purgeById(id);
    }
    w.soon();
    await w.once();
    expect(w.called("Ada")).toEqual([person]);
    expect(made()).toEqual([]);
    expect(w.problems).toContain("it changed there after Marfa made it");
    await w.settled();
    // It is a contact like any other now, which a trash of its own deletes.
    expect(w.row(person).properties["phones"]).toEqual([{ value: "1234" }]);
    w.marfa.trash(w.row(person).id);
    await w.settled();
    expect(w.called("Ada")).toEqual([]);
  },
);

test("a name typed by hand goes to Google, even where it is the same as the email", async () => {
  const email = "ada@example.com";
  const ada = w.make({ name: email, emails: [{ value: email }] });
  const al = w.make({ name: "Al", nickname: "Al" });
  await w.settled();
  expect(w.linked(ada)).toBe(w.called(email)[0]);
  expect(w.linked(al)).toBe(w.called("Al")[0]);
});

test("what Google doesn't know yet right after it was made is not archived", async () => {
  // Google keeps no pronouns without a gender, so the contact is read again at once.
  const ada = w.make({ name: "Ada", pronouns: "she/her" });
  const club = w.make({ title: "Club" }, groupType);
  const asked: string[] = [];
  w.people.inBatch = (id) => {
    asked.push(id);
    return "not found";
  };
  w.people.onCall = (call) => {
    if (w.people.hidden.size > 0 || !call.startsWith("GET /v1/contactGroups?"))
      return;
    const made = [...w.people.groups.values()].find(
      (one) => one.name === "Club",
    );
    if (made === undefined) return;
    w.people.hidden = new Set([made.id]);
    w.people.arm(/^GET .*\/contactGroups\/[^/]+$/, { kind: "missing" });
  };
  await w.once();
  expect(asked).toContain(w.linked(ada).id);
  expect(w.people.hidden.size).toBe(1);
  expect([ada, club].map((one) => w.marfa.byId(one.id).state)).toEqual([
    "active",
    "active",
  ]);
});

test("two labels of one name are refused, until one is renamed", async () => {
  w.people.addGroup("Club");
  const second = w.make({ title: "Club" }, groupType);
  w.make({ title: "" }, groupType);
  await w.once();
  expect(w.problems).toContain("takes each label name once");
  expect(w.problems).toContain("needs a name");
  w.soon();
  w.marfa.edit(second.id, { title: "Second club" });
  await w.settled();
  expect(w.row(w.group("Second club")).id).toBe(second.id);
  expect(w.group("Second club").clientData).toEqual([
    { key: markerKey, value: expect.any(String) as string },
  ]);
});

test("a label whose name is taken isn't said to have made nothing where asking whose it is meets a refused sign-in", async () => {
  w.people.addGroup("Club");
  w.make({ title: "Club" }, groupType);
  w.people.onCall = (call) => {
    if (/^POST .*\/contactGroups$/.test(call))
      w.people.arm(/^GET /, { kind: "ended" }, 100);
  };
  await w.once();
  w.people.onCall = undefined;
  const [held] = w.harness.kept()["outbound"] as object[];
  expect(held).toMatchObject({ request: { op: "create" } });
  expect(held).not.toHaveProperty("requestNotApplied");
});

test("a contact that Google can't take is refused, and made once it can", async () => {
  const ada = w.make({
    name: "Ada",
    custom_fields: [{ label: "More", value: "x".repeat(90_000) }],
    notes: "x".repeat(90_000),
  });
  await w.once();
  expect(w.problems).toContain("128 KB");
  expect(w.called("Ada")).toEqual([]);
  w.soon();
  w.marfa.edit(ada.id, { notes: "Short" });
  await w.settled();
  expect(w.linked(ada).fields["biographies"]).toEqual([{ value: "Short" }]);
  expect(w.harness.problems()).toEqual({});
});

test.each([
  ["every request", /./],
  ["the creates alone", /^POST .*(:createContact|\/contactGroups)$/],
])(
  "a create and a restore go on the first run after Google accepts the sign-in it refused for %s",
  async (_, on) => {
    w.people.add(named("Grace"));
    await w.settled();
    const grace = w.row(w.called("Grace")[0]);
    w.marfa.trash(grace.id);
    await w.settled();
    expect(w.called("Grace")).toEqual([]);

    const ada = w.make({ name: "Ada" });
    const club = w.make({ title: "Club" }, groupType);
    w.into(ada, club);
    w.marfa.restore(grace.id);
    const token = w.google.door();
    w.google.onToken = () => token;
    w.people.arm(on, { kind: "ended" }, 100);
    await w.once();
    w.soon();
    w.people.add(named("Seen"));
    await w.once();
    expect(w.called("Ada")).toEqual([]);
    expect(w.problems).toContain("marfa plugins sign-in google-contacts");
    expect(w.problems).not.toContain("refused");
    expect(w.problems).not.toContain("never said whether it made");

    w.soon();
    w.people.disarm();
    w.google.onToken = () => undefined;
    await w.once();
    expect(w.called("Ada")).toEqual([w.linked(ada)]);
    expect(w.called("Grace")).toEqual([w.linked(grace)]);
    expect(w.row(w.group("Club")).id).toBe(club.id);
    await w.settled();
    expect(w.harness.problems()).toEqual({});
  },
);
