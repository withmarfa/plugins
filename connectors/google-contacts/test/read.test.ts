import { afterEach, beforeEach, expect, test } from "vitest";
import { groupType, personType } from "../src/config.js";
import { groupsFrom } from "../src/api.js";
import { minute, named, World } from "./world.js";
import type { StubPerson } from "../../../scripts/proof/google-contacts-stub.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(() => w.close());

const name = (person: StubPerson): unknown => w.row(person).properties["name"];

/** Whole reads of the account since this was last asked. */
function wholeReads(): number {
  const found = w.people.calls.filter(
    (one) =>
      one.includes("/connections?") &&
      one.includes("phoneNumbers") &&
      !one.includes("pageToken="),
  ).length;
  w.people.calls.length = 0;
  return found;
}

test("a contact comes in with its details, labels, star and photo, and nothing of the linked account's", async () => {
  const climbing = w.people.addGroup("Climbing");
  const ada = w.people.add(
    {
      ...named("Ada King"),
      emailAddresses: [{ value: "ada@example.com", type: "home" }],
      birthdays: [{ date: { month: 12, day: 10 } }],
      imClients: [{ username: "ada", protocol: "jabber" }],
    },
    [climbing, w.people.group("starred"), w.people.group("family")],
  );
  ada.photo = "https://photos.example.com/ada";
  ada.profile = { name: "Someone Else" };
  const linked = w.people.add(named("Linked"));
  linked.profile = {
    name: "Someone Else",
    photo: "https://photos.example.com/profile",
  };
  const plain = w.people.add(named("Plain"));
  await w.once();

  expect(w.row(ada)).toMatchObject({
    type: personType,
    properties: {
      name: "Ada King",
      given_name: "Ada",
      family_name: "King",
      emails: [{ value: "ada@example.com", label: "home" }],
      birthday_without_year: "--12-10",
      image_url: ada.photo,
      original_values: { imClients: [{ username: "ada", protocol: "jabber" }] },
      contact_url: `https://contacts.google.com/person/${ada.id}`,
    },
  });
  expect(w.row(ada).properties["thumbnail"]).toMatch(/^data:image\//);
  expect(w.row(linked).properties).toMatchObject({
    name: "Linked",
    image_url: "https://photos.example.com/profile",
  });
  expect(w.row(plain).properties["image_url"]).toBeUndefined();
  expect(w.groupsOf(w.row(ada))).toEqual(["Climbing", "Family"]);
  expect([w.starred(w.row(ada)), w.starred(w.row(plain))]).toEqual([
    true,
    false,
  ]);
  expect(
    w.marfa.rows
      .filter((one) => one.type === groupType)
      .map((one) => one.properties["title"])
      .sort(),
  ).toEqual(["Climbing", "Family"]);

  w.soon();
  w.people.edit(ada, { biographies: [{ value: "Met in Turin" }] });
  await w.settled();
  expect(w.row(ada).properties["notes"]).toBe("Met in Turin");
  expect(w.row(ada).properties["thumbnail"]).toMatch(/^data:image\//);
  expect(w.pictured).toHaveLength(2);
  expect(w.harness.problems()).toEqual({});
});

test("more than 100 emails and phones come in whole, and none is lost by an edit", async () => {
  const emailAddresses = Array.from({ length: 130 }, (_, at) => ({
    value: `n${String(at)}@example.com`,
  }));
  const person = w.people.add({ ...named("Many"), emailAddresses });
  await w.once();
  const emails = w.row(person).properties["emails"] as unknown[];
  expect(emails).toHaveLength(130);
  w.soon();
  w.marfa.edit(w.row(person).id, {
    emails: [...emails.slice(1), { value: "new@example.com" }],
  });
  await w.settled();
  expect(person.fields["emailAddresses"]?.map((one) => one["value"])).toEqual([
    ...emailAddresses.slice(1).map((one) => one.value),
    "new@example.com",
  ]);
});

test("a run reads what changed, and the whole account once a day or where the token is no good", async () => {
  const [one, two] = ["One", "Two"].map((each) => w.people.add(named(each)));
  if (one === undefined || two === undefined) throw new Error("not made");
  await w.once();
  expect(wholeReads()).toBe(1);

  w.soon();
  w.people.edit(one, named("One edited"));
  await w.once();
  expect([wholeReads(), name(one)]).toEqual([0, "One edited"]);

  w.later();
  await w.once();
  expect(wholeReads()).toBe(1);

  // Past the seven days that Google keeps a token for.
  w.soon();
  w.later(8 * 24 * 60 * minute);
  w.people.edit(two, named("Two edited"));
  await w.once();
  expect([wholeReads(), name(two)]).toEqual([1, "Two edited"]);

  for (const status of [400, 410]) {
    w.soon();
    w.people.edit(two, named(`Two ${String(status)}`));
    w.people.refuseToken = status;
    await w.once();
    expect([wholeReads(), name(two)]).toEqual([1, `Two ${String(status)}`]);
  }
  w.people.refuseToken = undefined;
  expect(w.harness.problems()).toEqual({});
});

test("a feed that is behind its writes loses no change", async () => {
  const person = w.people.add(named("One"));
  w.soon();
  await w.once();
  w.people.behindMs = 5 * minute;
  w.people.edit(person, named("Two"));
  await w.once();
  expect(name(person)).toBe("One");
  w.later(6 * minute);
  await w.once();
  expect(name(person)).toBe("Two");
});

test("only what Google says itself is gone is archived", async () => {
  const people = ["One", "Two", "Three"].map((one) => w.people.add(named(one)));
  const [one, two, three] = people;
  const club = w.people.addGroup("Club");
  w.people.addGroup("Another");
  if (one === undefined || two === undefined || three === undefined)
    throw new Error("not made");
  await w.once();
  const states = (): string[] => [...people, club].map((of) => w.row(of).state);

  // A whole read that answers nobody, and a group list without one of them.
  w.later();
  w.people.hidden = new Set([...people, club].map((of) => of.id));
  await w.once();
  expect(states()).toEqual(["active", "active", "active", "active"]);
  // A contact that Google's answer says nothing of.
  w.later();
  w.people.inBatch = () => "left out";
  await w.once();
  expect(states()).toEqual(["active", "active", "active", "active"]);
  w.people.inBatch = undefined;
  w.people.hidden = new Set();

  w.soon();
  w.people.bin(one);
  await w.once();
  expect(w.row(one).state).toBe("archived");

  w.later();
  w.people.bin(two);
  w.people.dropGroup(club);
  await w.settled();
  expect(states()).toEqual(["archived", "archived", "active", "archived"]);

  // Recovered from Google's Trash.
  w.soon();
  w.people.recover(one);
  await w.settled();
  expect(w.row(one).state).toBe("active");
  expect(
    w.people.calls.filter((call) => /^(POST|PATCH|DELETE)/.test(call)),
  ).toHaveLength(0);
  expect(w.harness.problems()).toEqual({});
});

test("a list without Google's own groups is an error, not an account with none", async () => {
  await expect(
    groupsFrom(() => Promise.resolve({ contactGroups: [] })),
  ).rejects.toMatchObject({ kind: "passing" });
});

test("a contact whose id Google changed keeps its row", async () => {
  const person = w.people.add(named("Ada"));
  await w.once();
  const { id } = w.row(person);
  w.soon();
  const moved = w.people.add(named("Ada"));
  moved.previous = [person.id];
  w.people.bin(person);
  await w.settled();
  expect(w.row(moved).id).toBe(id);
  expect(w.marfa.rows.filter((one) => one.type === personType)).toHaveLength(1);
});

test("a run looks for changes between runs, and takes none of its own writes for one", async () => {
  const person = w.people.add(named("One"));
  await w.once();
  await w.running(async (wake) => {
    const runs = (): number => w.marfa.runs.length;
    const still = async (): Promise<number> => {
      const before = runs();
      for (let each = 0; each < 13; each += 1) await wake(5_000);
      return runs() - before;
    };
    expect(await still()).toBe(0);
    w.marfa.edit(w.row(person).id, { notes: "Mine" });
    expect(await still()).toBe(1);
    expect(person.fields["biographies"]).toEqual([{ value: "Mine" }]);
    expect(await still()).toBe(0);
    w.people.edit(person, named("Two"));
    expect(await still()).toBe(1);
    expect(name(person)).toBe("Two");
  });
});
