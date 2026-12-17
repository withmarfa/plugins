import { afterEach, beforeEach, expect, test } from "vitest";
import type { StubPerson } from "../../../scripts/proof/google-contacts-stub.js";
import { named, World } from "./world.js";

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
  await w.once();
  w.soon();
  for (const one of [more, less]) w.marfa.trash(w.row(one).id);
  let once = true;
  w.people.onCall = (call) => {
    if (!once || !call.startsWith(`GET /v1/people/`)) return;
    once = false;
    w.people.edit(more, { phoneNumbers: [{ value: "1234" }] });
    w.people.edit(less, { nicknames: [] });
  };
  await w.once();
  expect([more.gone, less.gone]).toEqual([undefined, "binned"]);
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

test("a large batch of deletes waits to be confirmed", async () => {
  const people = Array.from({ length: 30 }, (_, at) =>
    w.people.add(named(`Person ${String(at)}`)),
  );
  await w.once();
  w.soon();
  for (const one of people.slice(0, 25)) w.marfa.trash(w.row(one).id);
  await w.once();
  expect(w.people.live).toHaveLength(30);
  const value = w.confirmation("google_contacts_confirm_deletes");
  await w.once({ google_contacts_confirm_deletes: value });
  expect(w.people.live).toHaveLength(5);
});
