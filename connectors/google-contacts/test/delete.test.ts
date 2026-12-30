import { afterEach, beforeEach, expect, test } from "vitest";
import type { StubPerson } from "../../../scripts/proof/google-contacts-stub.js";
import { later, named, World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(() => w.close());

const remove = /^DELETE .*:deleteContact$/;
const create = /^POST .*:createContact$/;

const full = {
  names: [{ givenName: "Ada", familyName: "King", honorificPrefix: "Lady" }],
  emailAddresses: [{ value: "ada@example.com", displayName: "Ada" }],
  imClients: [{ username: "ada", protocol: "jabber" }],
  clientData: [{ key: "another-app", value: "1" }],
};

async function trashed(person: StubPerson): Promise<string> {
  const { id } = w.row(person);
  w.marfa.trash(id);
  w.soon();
  await w.settled();
  expect(person.gone).toBe("binned");
  expect(w.marfa.byId(id).state).toBe("trashed");
  return id;
}

test("a contact binned in Marfa goes to Google's Trash, and a restore makes the same contact again", async () => {
  const club = w.people.addGroup("Club");
  const person = w.people.add(full, [club, w.people.group("starred")]);
  await w.once();
  const before = structuredClone(person.fields);
  const id = await trashed(person);

  w.marfa.restore(id);
  w.soon();
  await w.settled();
  const again = w.linked(w.marfa.byId(id));
  expect(again).not.toBe(person);
  expect({
    ...again.fields,
    clientData: again.fields["clientData"]?.slice(0, 1),
  }).toEqual(before);
  expect([...again.groups].sort()).toEqual([...person.groups].sort());
  expect(w.people.live).toEqual([again]);
  expect(w.marfa.byId(id).state).toBe("active");
  expect(w.harness.problems()).toEqual({});
});

test("a star that Google got just before the bin, which no run had read, is there again after a restore", async () => {
  const person = w.people.add(named("Ada"));
  person.photo = "https://photos.example.com/ada";
  await w.once();
  person.groups.add("starred");
  const id = await trashed(person);
  // The photo, which this reading doesn't have, is no change of Google's.
  expect(w.harness.agreement(id)).not.toHaveProperty("newer");
  w.marfa.restore(id);
  w.soon();
  await w.settled();
  expect(w.linked(w.marfa.byId(id)).groups).toContain("starred");
  expect(w.marfa.tags.get(id)).toContain("favorite");
  expect(w.problems).toBe("{}");
});

test("a label that Google took off just before the bin, which no run had read, stays off after a restore", async () => {
  const club = w.people.addGroup("Club");
  const choir = w.people.addGroup("Choir");
  const person = w.people.add(named("Ada"), [club, choir]);
  await w.once();
  person.groups.delete(club.id);
  const id = await trashed(person);
  w.marfa.restore(id);
  w.soon();
  await w.settled();
  const { groups } = w.linked(w.marfa.byId(id));
  expect(groups).toContain(choir.id);
  expect(groups).not.toContain(club.id);
  expect(w.problems).toBe("{}");
});

test("a contact keeps, over its restore, a label that Google has deleted and Marfa has in the bin", async () => {
  const club = w.people.addGroup("Club");
  const person = w.people.add(named("Ada"), [
    club,
    w.people.group("myContacts"),
  ]);
  await w.once();
  const label = w.row(club).id;
  w.marfa.trash(label);
  w.soon();
  await w.settled();
  const id = await trashed(person);
  expect(w.harness.agreement(id)).not.toHaveProperty("newer");
});

test("an edit that a trash overtook waits with nothing said, and goes with the restore", async () => {
  const person = w.people.add(named("Ada"));
  await w.once();
  const { id } = w.row(person);
  w.marfa.edit(id, { given_name: "Grace" });
  await trashed(person);
  await w.once();
  expect(w.problems).toBe("{}");
  w.marfa.restore(id);
  w.soon();
  await w.settled();
  const again = w.linked(w.marfa.byId(id));
  expect(again.fields["names"]?.[0]?.["givenName"]).toBe("Grace");
  expect(w.problems).toBe("{}");
});

test("a contact recovered from Google's Trash brings its row back, and is left by a purge of it", async () => {
  const person = w.people.add(full);
  await w.once();
  const id = await trashed(person);
  w.people.recover(person);
  w.soon();
  await w.settled();
  expect(w.marfa.byId(id).state).toBe("active");

  await trashed(person);
  w.people.recover(person);
  w.marfa.purgeById(id);
  await w.once();
  expect(person.gone).toBeUndefined();
  expect(w.problems).toContain("deleted for good in Marfa");
});

test("a contact recovered after its row was made again is told of until a whole read finds it gone", async () => {
  const person = w.people.add(full);
  await w.once();
  w.marfa.restore(await trashed(person));
  w.soon();
  await w.settled();
  w.people.recover(person);
  w.soon();
  await w.once();
  expect(w.problems).toContain("so it is not written");
  w.people.bin(person);
  w.soon();
  await w.settled();
  expect(w.problems).toContain("so it is not written");
  w.later();
  await w.once();
  expect(w.harness.problems()).toEqual({});
});

test("a contact purged in Marfa is deleted in Google, and its row does not come back", async () => {
  const person = w.people.add(full);
  await w.once();
  const { id } = w.row(person);
  w.marfa.trash(id);
  w.marfa.purgeById(id);
  w.soon();
  await w.settled();
  expect(person.gone).toBe("binned");
  expect(w.marfa.rows).toEqual([]);
});

test("a contact that changed in Google before its trash arrived is deleted only where the row holds it all", async () => {
  const more = w.people.add(named("More"));
  const less = w.people.add({
    ...named("Less"),
    nicknames: [{ value: "Gone" }],
  });
  const other = w.people.add({
    ...named("Other"),
    nicknames: [{ value: "Was" }],
  });
  const labelled = w.people.add(named("Labelled"));
  const club = w.people.addGroup("Club");
  await w.once();
  w.soon();
  for (const one of [more, less, other, labelled]) w.marfa.trash(w.row(one).id);
  let once = true;
  w.people.onCall = (call) => {
    if (!once || !call.startsWith(`GET /v1/people/`)) return;
    once = false;
    w.people.edit(more, { phoneNumbers: [{ value: "1234" }] });
    w.people.edit(less, { nicknames: [] });
    w.people.edit(other, { nicknames: [{ value: "Is" }] });
    w.people.join(labelled, club);
  };
  await w.once();
  expect([more, less, other, labelled].map((one) => one.gone)).toEqual([
    undefined,
    "binned",
    undefined,
    undefined,
  ]);
  expect(w.problems).toContain("couldn't bring it back whole");
});

test("a trash right after an edit that hasn't gone deletes, and the restore brings the edit", async () => {
  const person = w.people.add(full);
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, { notes: "Mine" });
  const id = await trashed(person);
  w.marfa.restore(id);
  w.soon();
  await w.settled();
  expect(w.linked(w.marfa.byId(id)).fields).toMatchObject({
    ...full,
    biographies: [{ value: "Mine" }],
    clientData: [{ key: "another-app" }, {}],
  });
});

test("a trash that a whole read runs beside purges for good, with no second row", async () => {
  const person = w.people.add(full);
  w.people.add(named("Witness"));
  await w.once();
  w.later();
  const { id } = w.row(person);
  w.marfa.trash(id);
  w.marfa.purgeById(id);
  await w.once();
  expect(person.gone).toBe("binned");
  expect(w.rowsOf(person.id)).toEqual([]);
});

test.each([["notes"], ["original_values"], ["phones"]])(
  "a mapping that drops %s keeps in Google what the row can't bring back",
  async (field) => {
    w.mapped(field);
    const person = w.people.add({
      ...full,
      biographies: [{ value: "Theirs" }],
      phoneNumbers: [{ value: "1234" }],
    });
    const plain = w.people.add(named("Plain"));
    await w.once();
    w.soon();
    for (const one of [person, plain]) w.marfa.trash(w.row(one).id);
    await w.once();
    expect([person.gone, plain.gone]).toEqual([undefined, "binned"]);
    expect(w.problems).toContain("Your mapping leaves out");
    expect(w.problems).toContain("Delete it in Google Contacts");
    expect(w.problems).not.toContain("Restore");
  },
);

test("a contact whose trash was declined stays once its row is purged, and a condition finds it", async () => {
  w.mapped("phones");
  const person = w.people.add({ ...full, phoneNumbers: [{ value: "1234" }] });
  await w.once();
  const { id } = w.row(person);
  w.soon();
  w.marfa.trash(id);
  await w.settled();
  w.later(61 * later);
  w.marfa.purgeById(id);
  await w.once();
  expect(person.gone).toBeUndefined();
  expect(w.problems).toContain("Marfa may not have held all of it");
  expect(w.problems).toContain(`/person/${person.id}`);
  expect(w.problems).not.toContain("Ada");
});

test("a contact with a label that Marfa didn't keep stays, though labels are on again before the purge", async () => {
  const labels = (enabled: boolean): void => {
    w.marfa.mapping.version += 1;
    w.marfa.mapping.kinds["group"] = { enabled };
  };
  labels(false);
  const club = w.people.addGroup("Club");
  const person = w.people.add(named("Ada"), [club]);
  const plain = w.people.add(named("Plain"));
  await w.once();
  const ids = [person, plain].map((one) => w.row(one).id);
  w.soon();
  w.marfa.trash(w.row(person).id);
  await w.settled();
  labels(true);
  w.soon();
  await w.settled();
  for (const id of ids) w.marfa.purgeById(id);
  await w.once();
  expect([person.gone, plain.gone]).toEqual([undefined, "binned"]);
});

test.each([["phones"], ["updated_in_google_at"]])(
  "of the contacts binned and purged between two runs, a mapping that drops %s keeps only those it can't bring back",
  async (field) => {
    w.mapped("phones", field);
    const person = w.people.add({ ...full, phoneNumbers: [{ value: "1234" }] });
    const plain = w.people.add(full);
    await w.once();
    w.soon();
    for (const one of [person, plain]) w.marfa.purgeById(w.row(one).id);
    await w.settled();
    expect([person.gone, plain.gone]).toEqual([undefined, "binned"]);
  },
);

test("a condition finds a contact that is known only by its address", async () => {
  w.mapped("phones");
  const person = w.people.add({
    emailAddresses: [{ value: "ada@example.com" }],
    phoneNumbers: [{ value: "1234" }],
  });
  await w.once();
  const { id } = w.row(person);
  w.soon();
  w.marfa.trash(id);
  await w.settled();
  expect(w.harness.problems()[`declined:${id}`]).toContain(id);
});

test("purges of contacts that stay don't count toward the delete safety stop", async () => {
  w.marfa.mapping.version += 1;
  w.marfa.mapping.kinds["group"] = { enabled: false };
  const club = w.people.addGroup("Club");
  const kept = Array.from({ length: 30 }, (_, at) =>
    w.people.add(named(`Kept ${String(at)}`), [club]),
  );
  const rest = Array.from({ length: 40 }, (_, at) =>
    w.people.add(named(`Rest ${String(at)}`)),
  );
  await w.once();
  const ids = kept.map((one) => w.row(one).id);
  w.soon();
  for (const id of ids) w.marfa.trash(id);
  await w.once();
  const value = w.confirmation("google_contacts_confirm_deletes");
  await w.once({ google_contacts_confirm_deletes: value });
  w.later(61 * later);
  await w.once();
  const [other] = rest;
  if (other === undefined) throw new Error("no other contact");
  for (const id of ids) w.marfa.purgeById(id);
  w.soon();
  w.marfa.trash(w.row(other).id);
  await w.once();
  expect(w.harness.problems()).not.toHaveProperty("deletes-held");
  expect(other.gone).toBe("binned");
});

test("a contact restored after its trash was declined goes with a later purge", async () => {
  const person = w.people.add({ ...full, phoneNumbers: [{ value: "1234" }] });
  await w.once();
  const { id } = w.row(person);
  w.soon();
  w.marfa.edit(id, { phones: null });
  w.marfa.trash(id);
  await w.once();
  expect(person.gone).toBeUndefined();
  w.marfa.restore(id);
  w.soon();
  await w.settled();
  w.marfa.purgeById(id);
  await w.once();
  expect(person.gone).toBe("binned");
});

test("a trash before a merged list is read back keeps the contact until it is", async () => {
  const person = w.people.add({ ...full, phoneNumbers: [{ value: "1" }] });
  await w.once();
  w.soon();
  const { id } = w.row(person);
  w.marfa.edit(id, { phones: [{ value: "1" }, { value: "2" }] });
  w.people.edit(person, { phoneNumbers: [{ value: "1" }, { value: "3" }] });
  // Both changed it, so the row has Google's entry only once the result is read.
  await w.once();
  expect(person.fields["phoneNumbers"]).toHaveLength(3);
  expect(w.row(person).properties["phones"]).toHaveLength(2);
  w.marfa.trash(id);
  w.soon();
  await w.once();
  expect(person.gone).toBeUndefined();
  expect(w.problems).toContain("Restore it");

  w.marfa.restore(id);
  w.soon();
  await w.settled();
  expect(w.row(person).properties["phones"]).toHaveLength(3);
  await trashed(person);
});

test("an unsent edit of every single value is no reason to keep the contact, and a restore brings it", async () => {
  const person = w.people.add({
    ...full,
    birthdays: [{ date: { year: 1990, month: 6, day: 4 } }],
    organizations: [{ name: "Analytical", location: "B2" }],
  });
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, {
    name: "Grace Hopper",
    birthday_without_year: "--06-05",
    job_title: "Admiral",
    nickname: "Amazing",
  });
  const id = await trashed(person);
  w.marfa.restore(id);
  w.soon();
  await w.settled();
  expect(w.linked(w.marfa.byId(id)).fields).toMatchObject({
    names: [
      { displayName: "Grace Hopper", givenName: "Grace", familyName: "Hopper" },
    ],
    birthdays: [{ date: { month: 6, day: 5 } }],
    organizations: [{ name: "Analytical", title: "Admiral", location: "B2" }],
    nicknames: [{ value: "Amazing" }],
  });
  expect(w.marfa.byId(id).properties).toMatchObject({
    given_name: "Grace",
    birthday_without_year: "--06-05",
  });
  expect(w.marfa.byId(id).properties["birthday"]).toBeUndefined();
  expect(w.harness.problems()).toEqual({});
});

test.each([
  [{ notes: null }, { phoneNumbers: [{ value: "1" }, { value: "2" }] }],
  [
    { phones: [{ value: "1" }] },
    { biographies: [{ value: "Theirs" }], phoneNumbers: [{ value: "1" }] },
  ],
])(
  "%o just before a trash is taken out of Google before the contact goes",
  async (change, left) => {
    const person = w.people.add({
      ...full,
      biographies: [{ value: "Theirs" }],
      phoneNumbers: [{ value: "1" }, { value: "2" }],
    });
    await w.once();
    w.soon();
    const { id } = w.row(person);
    w.marfa.edit(id, change);
    w.marfa.trash(id);
    await w.once();
    expect(person.gone).toBeUndefined();
    expect(w.problems).toContain("Restore it");
    w.marfa.restore(id);
    w.soon();
    await w.settled();
    const { biographies, phoneNumbers } = person.fields;
    expect({
      ...(biographies?.length && { biographies }),
      phoneNumbers: phoneNumbers?.map(({ value }) => ({ value })),
    }).toEqual(left);
    await trashed(person);
  },
);

test("a part of a name edited just before its trash comes back in the name", async () => {
  const person = w.people.add(full);
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, { family_name: "Lovelace" });
  const id = await trashed(person);
  w.marfa.restore(id);
  w.soon();
  await w.settled();
  expect(w.linked(w.marfa.byId(id)).fields["names"]).toMatchObject([
    { displayName: "Lady Ada Lovelace", familyName: "Lovelace" },
  ]);
});

test("an edit over a value Marfa can't show, then a trash, deletes, and a restore brings the edit", async () => {
  const person = w.people.add({ ...full, birthdays: [{ text: "in June" }] });
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, { birthday: "1990-06-04" });
  const id = await trashed(person);
  w.marfa.restore(id);
  w.soon();
  await w.settled();
  expect(w.linked(w.marfa.byId(id)).fields["birthdays"]).toEqual([
    { date: { year: 1990, month: 6, day: 4 } },
  ]);
});

test("a contact made again takes the row's value over one Marfa couldn't show", async () => {
  const hiddenIn = {
    emailAddresses: [{ value: "ada@example.com" }],
    names: [{ unstructuredName: "Ada\u0000", givenName: "Ada" }],
    birthdays: [{ text: "in June" }],
    biographies: [{ value: "a\u0000b" }],
  };
  const person = w.people.add(hiddenIn);
  const left = w.people.add(hiddenIn);
  w.people.add(named("Witness"));
  await w.once();
  w.soon();
  for (const one of [person, left]) w.people.bin(one);
  await w.settled();
  const mine = w.row(person);
  const theirs = w.row(left);
  expect(mine.state).toBe("archived");
  w.marfa.edit(mine.id, {
    name: "Ada King",
    birthday: "1990-06-04",
    notes: "Mine",
  });
  for (const { id } of [mine, theirs]) w.marfa.transition(id, "active");
  w.soon();
  await w.settled();
  expect(w.linked(mine).fields).toMatchObject({
    names: [{ displayName: "Ada King", givenName: "Ada", familyName: "King" }],
    birthdays: [{ date: { year: 1990, month: 6, day: 4 } }],
    biographies: [{ value: "Mine" }],
  });
  // What nobody changed comes back as Google had it.
  expect(w.linked(theirs).fields).toMatchObject(hiddenIn);
  expect(w.harness.problems()).toEqual({});
});

test.each([
  ["lost", "after"],
  ["down", "before"],
  ["throttled", "before"],
  ["hung", "before"],
  ["hung", "after"],
] as const)("a delete %s (%s) is finished once", async (kind, when) => {
  const person = w.people.add(full);
  const other = w.people.add(named("Other"));
  await w.once();
  w.soon();
  w.marfa.trash(w.row(person).id);
  if (kind === "hung") await w.killedAt(remove, when);
  else {
    w.people.arm(remove, { kind });
    await w.once();
  }
  w.soon();
  await w.settled();
  expect([person.gone, other.gone]).toEqual(["binned", undefined]);
  expect(w.row(person).state).toBe("trashed");
  expect(w.harness.problems()).toEqual({});
});

const removals = (): number =>
  w.people.calls.filter((call) => remove.test(call)).length;

test.each([
  ["trash", "lost"],
  ["trash", "hung"],
  ["purge", "lost"],
] as const)(
  "a contact recovered after its %s was %s stays, and is not deleted again",
  async (act, kind) => {
    const person = w.people.add(full);
    await w.once();
    const { id } = w.row(person);
    w.soon();
    w.marfa.trash(id);
    if (act === "purge") w.marfa.purgeById(id);
    if (kind === "hung") await w.killedAt(remove, "after");
    else {
      w.people.arm(remove, { kind });
      await w.once();
    }
    expect(person.gone).toBe("binned");
    w.people.recover(person);
    w.soon();
    await w.once();
    expect(w.problems).toContain(
      act === "purge" ? "restored or changed there" : "so it was brought back",
    );
    await w.settled();
    expect([person.gone, removals()]).toEqual([undefined, 1]);
    if (act === "trash") expect(w.marfa.byId(id).state).toBe("active");
    expect(w.harness.kept()["outbound"]).toBeUndefined();
  },
);

test.each(["trash", "purge"] as const)(
  "a label and a person who has it both go by a %s, though Google was down for the person",
  async (act) => {
    const club = w.people.addGroup("Club");
    const [ada, bob] = ["Ada", "Bob"].map((name) =>
      w.people.add({ names: [{ givenName: name }] }, [club]),
    ) as [ReturnType<typeof w.people.add>, ReturnType<typeof w.people.add>];
    await w.once();
    const ids = [w.row(ada).id, w.row(club).id];
    w.soon();
    for (const id of ids) {
      w.marfa.trash(id);
      if (act === "purge") w.marfa.purgeById(id);
    }
    w.people.arm(remove, { kind: "down" });
    await w.once();
    w.soon();
    await w.once();
    await w.settled();
    expect([ada.gone, bob.gone]).toEqual(["binned", undefined]);
    expect(w.people.groups.has(club.id)).toBe(false);
    expect(w.problems).not.toContain("restored");
  },
);

test.each([
  ["lost", "after"],
  ["hung", "before"],
  ["hung", "after"],
] as const)("a restore %s (%s) makes one contact", async (kind, when) => {
  const person = w.people.add(full);
  await w.once();
  const id = await trashed(person);
  w.marfa.restore(id);
  if (kind === "hung") await w.killedAt(create, when);
  else {
    w.people.arm(create, { kind });
    await w.once();
  }
  w.soon();
  await w.settled();
  expect(w.people.live).toEqual([w.linked(w.marfa.byId(id))]);
  expect(w.harness.problems()).toEqual({});
});

test("one 404 is no proof that a restored contact is gone", async () => {
  const person = w.people.add(full);
  await w.once();
  w.soon();
  w.marfa.trash(w.row(person).id);
  await w.settled();
  w.people.recover(person);
  w.marfa.restore(w.row(person).id);
  w.people.arm(/^GET .*\/people\/c\d+$/, { kind: "missing" });
  w.soon();
  await w.settled();
  expect(w.people.people.size).toBe(1);
  expect(w.row(person).state).toBe("active");
});

test("what Google changed while it refused a contact's delete comes with the restore", async () => {
  const person = w.people.add(named("Ada"));
  await w.once();
  const { id } = w.row(person);
  w.soon();
  w.marfa.trash(id);
  w.people.arm(remove, { kind: "invalid" });
  await w.once();
  expect(w.problems).toContain("was refused");
  w.soon();
  w.people.edit(person, named("Grace"));
  await w.once();
  w.soon();
  w.marfa.restore(id);
  await w.settled();
  expect(w.marfa.byId(id).properties["given_name"]).toBe("Grace");
  expect(w.people.live).toEqual([person]);
  expect(w.harness.problems()).toEqual({});
});

test("a large batch of deletes waits to be confirmed", async () => {
  const people = Array.from({ length: 30 }, (_, at) =>
    w.people.add(named(`Person ${String(at)}`)),
  );
  await w.once();
  w.soon();
  for (const one of people.slice(0, 25)) w.marfa.trash(w.row(one).id);
  // One that Google's answer leaves out is still to be deleted.
  w.people.inBatch = () => "left out";
  await w.once();
  expect(w.people.live).toHaveLength(30);
  expect(w.problems).toContain(
    "25 of the 30 contacts you have in Google Contacts,",
  );
  const value = w.confirmation("google_contacts_confirm_deletes");
  await w.once({ google_contacts_confirm_deletes: value });
  expect(w.people.live).toHaveLength(5);
});
