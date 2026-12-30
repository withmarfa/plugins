import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type {
  Form,
  StubPerson,
} from "../../../scripts/proof/google-contacts-stub.js";
import type { Row } from "../../../kit/test/scripted-server.js";
import { later, minute, named, World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(() => w.close());

const edit = /^PATCH .*:updateContact$/;

const emails = (person: StubPerson): unknown[] =>
  (person.fields["emailAddresses"] ?? []).map((one) => one["value"]);
const rowEmails = (person: StubPerson): unknown[] =>
  ((w.row(person).properties["emails"] ?? []) as Form[]).map(
    (one) => one["value"],
  );
const addresses = (...names: string[]): Form[] =>
  names.map((one) => ({ value: `${one}@example.com` }));
const valuesOf = (all: readonly Form[]): unknown[] =>
  all.map((one) => one["value"]);

test("an edit changes what it names and leaves everything else of the contact's", async () => {
  const person = w.people.add({
    ...named("Ada King"),
    emailAddresses: [
      { value: "ada@example.com", type: "home", displayName: "Ada at home" },
      { value: "not an address" },
      { value: "work@example.com", type: "work" },
    ],
    organizations: [{ name: "Analytical", title: "Analyst", location: "B2" }],
    birthdays: [{ date: { year: 1990, month: 12, day: 10 } }],
    sipAddresses: [{ value: "sip:ada" }],
    clientData: [{ key: "another-app", value: "1" }],
  });
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, {
    family_name: "Lovelace",
    job_title: "Countess",
    birthday: "1990-12-11",
    emails: [
      { value: "ada@example.com", label: "main" },
      { value: "work@example.com", label: "work" },
    ],
  });
  await w.settled();
  expect(person.fields).toMatchObject({
    names: [{ displayName: "Ada Lovelace", familyName: "Lovelace" }],
    emailAddresses: [
      { value: "ada@example.com", type: "main", displayName: "Ada at home" },
      { value: "not an address" },
      { value: "work@example.com", type: "work" },
    ],
    organizations: [{ name: "Analytical", title: "Countess", location: "B2" }],
    birthdays: [{ date: { year: 1990, month: 12, day: 11 } }],
    sipAddresses: [{ value: "sip:ada" }],
    clientData: [{ key: "another-app", value: "1" }],
  });
  expect(w.row(person).properties["name"]).toBe("Ada Lovelace");

  // Google makes the parts of a name sent whole.
  w.soon();
  w.marfa.edit(w.row(person).id, { name: "Grace Hopper", notes: "Navy" });
  await w.settled();
  expect(w.row(person).properties).toMatchObject({
    name: "Grace Hopper",
    given_name: "Grace",
    family_name: "Hopper",
  });
  expect(w.harness.problems()).toEqual({});
});

test.each([
  [
    "an edit",
    edit,
    (id: string) => {
      w.marfa.edit(id, { notes: "Mine" });
    },
    (id: string) => {
      w.marfa.edit(id, { notes: null });
    },
  ],
  [
    "a star",
    /members:modify$/,
    (id: string) => {
      w.marfa.setTags(id, ["favorite"]);
    },
    (id: string) => {
      w.marfa.setTags(id, []);
    },
  ],
])(
  "%s that Google took without an answer, and that was undone, stays undone though the feed tells of it late",
  async (_, call, change, undo) => {
    const person = w.people.add(named("Ada"));
    await w.once();
    const { id } = w.row(person);
    const starred = w.people.group("starred");
    const now = (): unknown[] => [
      person.fields["biographies"]?.[0]?.["value"],
      person.groups.has(starred.id),
      w.row(person).properties["notes"],
      w.marfa.tags.get(id) ?? [],
    ];
    const before = now();
    w.people.behindMs = 5 * minute;
    w.later(minute);
    change(id);
    w.people.arm(call, { kind: "lost" });
    await w.once();
    expect(now()).not.toEqual(before);
    w.later(minute);
    undo(id);
    await w.once();
    w.later(6 * minute);
    await w.once();
    await w.once();
    expect(now()).toEqual(before);
  },
);

test.each([
  ["whose answer was lost", "leaves the contact out of its next answer"],
  ["as the run was killed", "tells of them late"],
])(
  "notes that Google took %s, and that were undone, stay undone where Google %s",
  async (how, then) => {
    const person = w.people.add({
      ...named("Ada"),
      biographies: [{ value: "First" }],
    });
    await w.once();
    const { id } = w.row(person);
    const now = () => [
      person.fields["biographies"]?.[0]?.["value"],
      w.row(person).properties["notes"],
    ];
    if (then.startsWith("tells")) w.people.behindMs = 5 * minute;
    else w.people.inBatch = () => "left out";
    w.later(minute);
    w.marfa.edit(id, { notes: "Second" });
    if (how.endsWith("killed")) await w.killedAt(edit, "after");
    else {
      w.people.arm(edit, { kind: "lost" });
      await w.once();
    }
    expect(now()).toEqual(["Second", "Second"]);
    w.later(minute);
    w.marfa.edit(id, { notes: "First" });
    await w.once();
    w.people.inBatch = undefined;
    w.later(6 * minute);
    await w.settled();
    expect(now()).toEqual(["First", "First"]);
  },
);

test("an edit of a contact that Google leaves out of its answer is sent", async () => {
  const person = w.people.add(named("Ada"));
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, { notes: "Mine" });
  w.star(w.row(person));
  w.people.arm(edit, { kind: "down" });
  await w.once();
  w.people.inBatch = () => "left out";
  await w.once();
  expect(person.fields["biographies"]).toMatchObject([{ value: "Mine" }]);
  expect(person.groups.has("starred")).toBe(true);
});

test("a new first email becomes the main one in Google", async () => {
  const person = w.people.add({
    ...named("Ada"),
    emailAddresses: addresses("a", "b", "c"),
  });
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, { emails: addresses("b", "a", "c") });
  await w.settled();
  expect(emails(person)).toEqual(valuesOf(addresses("b", "a", "c")));
  expect(rowEmails(person)).toEqual(emails(person));
});

test("a birthday's year can be left out, and given again", async () => {
  const person = w.people.add({
    ...named("Ada"),
    birthdays: [{ date: { year: 1990, month: 6, day: 4 } }],
  });
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, { birthday_without_year: "--06-05" });
  await w.settled();
  expect(person.fields["birthdays"]).toEqual([{ date: { month: 6, day: 5 } }]);
  expect(w.row(person).properties["birthday"]).toBeUndefined();
  w.soon();
  w.marfa.edit(w.row(person).id, { birthday: "1990-06-05" });
  await w.settled();
  expect(person.fields["birthdays"]).toEqual([
    { date: { year: 1990, month: 6, day: 5 } },
  ]);
  expect(w.row(person).properties["birthday_without_year"]).toBeUndefined();
});

describe.each([
  ["organization", "name"],
  ["job_title", "title"],
  ["department", "department"],
])("a %s cleared or changed in Marfa", (field, key) => {
  const held = { name: "Acme", title: "Cook", department: "Kitchen" };
  const others = Object.entries(held).filter(([one]) => one !== key);
  const kept = { ...Object.fromEntries(others), location: "B2" };
  // Without `updated_in_google_at` on the row, the first run only reads again.
  const landed = async () => {
    await w.once();
    await w.settled();
  };

  test.each(["on its own type", "mapped alone", "mapped with another"])(
    "is so in Google, which keeps the other two, %s",
    async (how) => {
      if (how !== "on its own type") {
        const also = field === "job_title" ? "department" : "job_title";
        w.marfa.mapping.version += 1;
        w.marfa.mapping.kinds["person"] = {
          enabled: true,
          target_type: "core.entity.person",
          tier: "feed",
          fields: {
            name: { from: "name" },
            [field]: { from: field },
            ...(how === "mapped with another" && { [also]: { from: also } }),
          },
        };
      }
      const person = w.people.add({
        ...named("Ada King"),
        organizations: [{ ...held, location: "B2" }],
      });
      await w.once();
      const { id } = w.row(person);
      expect(w.marfa.byId(id).properties[field]).toBe(
        held[key as keyof typeof held],
      );
      w.soon();
      w.marfa.edit(id, { [field]: "New" });
      await landed();
      expect(person.fields["organizations"]).toEqual([
        { ...kept, [key]: "New" },
      ]);
      w.soon();
      w.marfa.edit(id, { [field]: null });
      await landed();
      expect(person.fields["organizations"]).toEqual([kept]);
      expect(w.marfa.byId(id).properties[field] ?? null).toBeNull();
      expect(w.harness.problems()).toEqual({});
    },
  );
});

describe.each(["on its own type", "mapped alone"])(
  "a company cleared where Google holds no title or department, %s",
  (how) => {
    const second = { name: "Second", title: "Host" };
    const clear = async (organizations: Form[]) => {
      if (how === "mapped alone") {
        w.marfa.mapping.version += 1;
        w.marfa.mapping.kinds["person"] = {
          enabled: true,
          target_type: "core.entity.person",
          tier: "feed",
          fields: {
            name: { from: "name" },
            organization: { from: "organization" },
          },
        };
      }
      const person = w.people.add({ ...named("Ada King"), organizations });
      await w.once();
      w.soon();
      const { id } = w.row(person);
      w.marfa.edit(id, { organization: null });
      await w.once();
      await w.settled();
      expect(w.harness.problems()).toEqual({});
      return { held: person.fields["organizations"], id };
    };

    test("keeps the organization with its location, and the next one", async () => {
      const acme = { name: "Acme", type: "work", location: "B2" };
      const { held, id } = await clear([acme, second]);
      expect(held).toEqual([
        { type: "work", formattedType: "WORK", location: "B2" },
        second,
      ]);
      expect(w.marfa.byId(id).properties["organization"] ?? null).toBeNull();
    });

    test("takes away an organization that holds nothing else, and keeps the next one", async () => {
      const { held } = await clear([{ name: "Acme", type: "work" }, second]);
      expect(held).toEqual([second]);
    });
  },
);

test("a main organization moved among the others keeps its location", async () => {
  const person = w.people.add({
    ...named("Ada"),
    organizations: [{ name: "Acme", type: "work", location: "B2" }],
  });
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, {
    organization: null,
    other_organizations: [{ name: "Acme", label: "work" }],
  });
  await w.settled();
  expect(person.fields["organizations"]).toMatchObject([
    { name: "Acme", type: "work", location: "B2" },
  ]);
});

test("an organization that both sides changed keeps Google's beside Marfa's later one", async () => {
  const person = w.people.add({
    ...named("Ada"),
    organizations: [{ name: "First", title: "Analyst" }],
  });
  await w.once();
  w.soon();
  w.people.edit(person, {
    organizations: [{ name: "Theirs", title: "Countess", location: "B2" }],
  });
  w.soon();
  w.marfa.edit(w.row(person).id, { organization: "Mine" });
  await w.settled();
  expect(person.fields["organizations"]).toEqual([
    { name: "Mine", title: "Countess" },
    { name: "Theirs", title: "Countess", location: "B2" },
  ]);
  expect(w.row(person).properties).toMatchObject({
    organization: "Mine",
    other_organizations: [{ name: "Theirs", job_title: "Countess" }],
  });
});

describe("another organization of a contact with no main one", () => {
  const x = { name: "X", job_title: "Cook" };
  const organizations = (row: Row) => {
    const { organization, other_organizations } = w.marfa.byId(
      row.id,
    ).properties;
    return { organization, other_organizations };
  };

  test.each([
    ["lost", [x], { name: "X", title: "Cook" }],
    [
      "lost",
      [{ ...x, label: "home" }],
      { name: "X", title: "Cook", type: "home" },
    ],
    ["killed", [x], { name: "X", title: "Cook" }],
    [
      undefined,
      [{ ...x, label: "home" }],
      { name: "X", title: "Cook", type: "home" },
    ],
    [undefined, [{ name: "Y" }], { name: "Y" }],
  ] as const)(
    "becomes its main one once, its answer %s and %j there by the next read",
    async (kind, then, held) => {
      const person = w.people.add(named("Ada"));
      await w.once();
      w.soon();
      const row = w.row(person);
      w.marfa.edit(row.id, { other_organizations: [x] });
      if (kind === "killed")
        expect(await w.killedAt(edit, "after")).toBe("killed");
      else {
        if (kind !== undefined) w.people.arm(edit, { kind });
        await w.once();
      }
      w.soon();
      w.marfa.edit(row.id, { other_organizations: then });
      await w.settled();
      expect(person.fields["organizations"]).toEqual([
        expect.objectContaining(held),
      ]);
      expect(organizations(row)).toEqual({ organization: held.name });
      expect(w.harness.problems()).toEqual({});
    },
  );

  test("taken out before its answer, is like any other when added again", async () => {
    const person = w.people.add(named("Ada"));
    await w.once();
    w.soon();
    const row = w.row(person);
    w.marfa.edit(row.id, { other_organizations: [x] });
    w.people.arm(edit, { kind: "lost" });
    await w.once();
    w.soon();
    w.marfa.edit(row.id, { other_organizations: null });
    await w.settled();
    expect(organizations(row)).toEqual({ organization: "X" });
    w.soon();
    const again = [{ ...x, label: "previous" }];
    w.marfa.edit(row.id, { other_organizations: again });
    await w.settled();
    expect(person.fields["organizations"]).toMatchObject([
      { name: "X", title: "Cook" },
      { name: "X", title: "Cook", type: "previous" },
    ]);
    expect(organizations(row)).toEqual({
      organization: "X",
      other_organizations: again,
    });
  });

  test("is in Marfa and Google after a trash and a restore", async () => {
    const person = w.people.add(named("Ada"));
    await w.once();
    w.soon();
    const row = w.row(person);
    w.marfa.edit(row.id, { other_organizations: [x] });
    w.marfa.trash(row.id);
    await w.settled();
    w.marfa.restore(row.id);
    w.soon();
    await w.settled();
    expect(w.linked(row).fields["organizations"]).toEqual([
      { name: "X", title: "Cook" },
    ]);
    expect(organizations(row)).toEqual({ organization: "X" });
  });

  test("stays beside a main one added before the next read", async () => {
    const person = w.people.add(named("Ada"));
    await w.once();
    w.soon();
    const row = w.row(person);
    w.marfa.edit(row.id, { other_organizations: [x] });
    await w.once();
    w.soon();
    w.marfa.edit(row.id, { organization: "Main" });
    await w.settled();
    expect(person.fields["organizations"]).toMatchObject([
      { name: "Main" },
      { name: "X", title: "Cook" },
    ]);
    expect(organizations(row)).toEqual({
      organization: "Main",
      other_organizations: [x],
    });
  });
});

test("another organization like the main one is added beside it", async () => {
  const person = w.people.add({
    ...named("Ada"),
    organizations: [{ name: "Acme", type: "work" }, { name: "B" }],
  });
  await w.once();
  w.soon();
  const row = w.row(person);
  const others = [{ name: "B" }, { name: "Acme", label: "previous" }];
  w.marfa.edit(row.id, { other_organizations: others });
  await w.settled();
  expect(person.fields["organizations"]).toMatchObject([
    { name: "Acme", type: "work" },
    { name: "B" },
    { name: "Acme", type: "previous" },
  ]);
  expect(w.marfa.byId(row.id).properties).toMatchObject({
    organization: "Acme",
    other_organizations: others,
  });
  expect(w.harness.problems()).toEqual({});
});

test("an organization made the main one in Marfa keeps what Google alone holds of each", async () => {
  const person = w.people.add({
    ...named("Ada"),
    organizations: [
      { name: "A", type: "work", location: "B2" },
      { name: "B", type: "school", location: "C3" },
    ],
  });
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, {
    organization: "B",
    other_organizations: [{ name: "A", label: "work" }],
  });
  await w.settled();
  expect(person.fields["organizations"]).toMatchObject([
    { name: "B", type: "school", location: "C3" },
    { name: "A", type: "work", location: "B2" },
  ]);
});

// Who changed it later must make no difference to a list.
describe.each(["Marfa", "Google"])("with the later change in %s", (last) => {
  async function both(marfa: () => void, google: () => void): Promise<void> {
    const order = last === "Marfa" ? [google, marfa] : [marfa, google];
    for (const change of order) {
      w.soon();
      change();
    }
    await w.settled();
  }

  test("an entry added, changed and removed on each side all stand", async () => {
    const person = w.people.add({
      ...named("Ada"),
      emailAddresses: addresses("a", "b", "c", "d", "e"),
    });
    await w.once();
    await both(
      () => {
        w.marfa.edit(w.row(person).id, {
          emails: addresses("a2", "c", "d", "e", "mine"),
        });
      },
      () => {
        w.people.edit(person, {
          emailAddresses: addresses("a", "b", "c2", "e", "theirs"),
        });
      },
    );
    const wanted = valuesOf(addresses("a2", "c2", "e", "mine", "theirs"));
    expect([...emails(person)].sort()).toEqual([...wanted].sort());
    expect(rowEmails(person)).toEqual(emails(person));
    expect(w.harness.problems()).toEqual({});
  });

  test("another field each stands, and so does the later change of one", async () => {
    const person = w.people.add({
      ...named("Ada"),
      nicknames: [{ value: "A" }],
    });
    await w.once();
    await both(
      () => {
        w.marfa.edit(w.row(person).id, { notes: "Mine", nickname: "Marfa" });
      },
      () => {
        w.people.edit(person, {
          organizations: [{ name: "Theirs" }],
          nicknames: [{ value: "Google" }],
        });
      },
    );
    expect(person.fields).toMatchObject({
      biographies: [{ value: "Mine" }],
      organizations: [{ name: "Theirs" }],
      nicknames: [{ value: last }],
    });
    expect(w.row(person).properties).toMatchObject({
      notes: "Mine",
      organization: "Theirs",
      nickname: last,
    });
  });
});

test("the same addition on both sides counts once, and reaches the row", async () => {
  const person = w.people.add({
    ...named("Ada"),
    emailAddresses: addresses("a"),
  });
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, { emails: addresses("a", "new") });
  w.people.edit(person, { emailAddresses: addresses("a", "new", "more") });
  await w.settled();
  expect(emails(person)).toEqual(valuesOf(addresses("a", "new", "more")));
  expect(rowEmails(person)).toEqual(emails(person));
});

test("a second edit of a list before Google's comes back takes nothing of Google's out", async () => {
  const person = w.people.add({
    ...named("Ada"),
    emailAddresses: addresses("a", "b"),
  });
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, { emails: addresses("a", "b", "one") });
  w.people.edit(person, { emailAddresses: addresses("a", "b", "theirs") });
  await w.once();
  w.soon();
  // Made from what the row showed, whether or not the merge had reached it.
  const shown = w.row(person).properties["emails"] as Form[];
  w.marfa.edit(w.row(person).id, { emails: [...shown, ...addresses("two")] });
  await w.settled();
  expect([...emails(person)].sort()).toEqual(
    valuesOf(addresses("a", "b", "one", "theirs", "two")),
  );
  expect(rowEmails(person)).toEqual(emails(person));
});

test("a list emptied in Google while Marfa added to it keeps only the addition", async () => {
  const person = w.people.add({
    ...named("Ada"),
    emailAddresses: addresses("a"),
  });
  await w.once();
  w.soon();
  w.people.edit(person, { emailAddresses: [] });
  w.soon();
  w.marfa.edit(w.row(person).id, { emails: addresses("a", "new") });
  await w.settled();
  expect(emails(person)).toEqual(valuesOf(addresses("new")));
  expect(rowEmails(person)).toEqual(emails(person));
});

test("a contact that Google changed since the read waits, whatever the feed says", async () => {
  const person = w.people.add(named("Ada"));
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, { notes: "Mine" });
  let once = true;
  w.people.onCall = (call) => {
    // As the write reads the contact again.
    if (!once || !call.startsWith(`GET /v1/people/${person.id}`)) return;
    once = false;
    w.people.behindMs = 60 * minute;
    w.soon();
    w.people.edit(person, { biographies: [{ value: "Theirs" }] });
  };
  await w.once();
  expect(person.fields["biographies"]).toEqual([{ value: "Theirs" }]);
  w.soon();
  await w.settled();
  // Google's was the later, and Marfa's is kept in a copy.
  expect(w.row(person).properties["notes"]).toBe("Theirs");
  expect(w.marfa.rows.map((one) => one.properties["notes"]).sort()).toEqual([
    "Mine",
    "Theirs",
  ]);
  expect(w.people.live).toHaveLength(1);
});

test("a contact changed between the write's read and the write itself is not written over", async () => {
  const person = w.people.add({
    ...named("Ada"),
    emailAddresses: addresses("a"),
  });
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, { emails: addresses("a", "mine") });
  let once = true;
  w.people.onCall = (call) => {
    if (!once || !call.startsWith("PATCH")) return;
    once = false;
    w.people.edit(person, { emailAddresses: addresses("a", "theirs") });
  };
  await w.once();
  expect(emails(person)).toEqual(valuesOf(addresses("a", "theirs")));
  await w.settled();
  expect([...emails(person)].sort()).toEqual(
    valuesOf(addresses("a", "mine", "theirs")),
  );
});

test.each([
  ["lost", () => w.once()],
  ["garbled", () => w.once()],
  ["down", () => w.once()],
  ["throttled", () => w.once()],
  ["hung", () => w.killedAt(edit)],
  ["hung after", () => w.killedAt(edit, "after")],
] as const)("an edit %s lands once and for good", async (kind, run) => {
  const person = w.people.add({
    ...named("Ada"),
    emailAddresses: addresses("a"),
  });
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, {
    notes: "Mine",
    emails: addresses("a", "mine"),
  });
  if (!kind.startsWith("hung"))
    w.people.arm(edit, { kind: kind as "lost" | "down" });
  await run();
  w.soon();
  await w.settled();
  expect(person.fields).toMatchObject({
    biographies: [{ value: "Mine" }],
    emailAddresses: addresses("a", "mine"),
  });
  expect(w.row(person).properties["notes"]).toBe("Mine");
  expect(w.harness.problems()).toEqual({});
});

test("what Google can't take is refused, and says why", async () => {
  const person = w.people.add({
    ...named("Ada"),
    birthdays: [{ text: "in the spring" }],
  });
  const large = w.people.add(named("Large"));
  const control = { value: "a\u0000b" };
  const noted = w.people.add({ ...named("Noted"), biographies: [control] });
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, { birthday: "1990-12-10" });
  w.marfa.edit(w.row(noted).id, { notes: "Mine" });
  w.marfa.edit(w.row(large).id, { notes: "x".repeat(99_000), gender: "y" });
  w.marfa.edit(w.row(large).id, {
    custom_fields: [{ label: "More", value: "x".repeat(99_000) }],
  });
  await w.once();
  expect(w.problems).toContain("a birthday that Marfa can't show");
  expect(w.problems).toContain("a notes that Marfa can't show");
  expect(noted.fields["biographies"]).toEqual([control]);
  expect(w.problems).toContain("128 KB");
  expect(person.fields["birthdays"]).toEqual([{ text: "in the spring" }]);

  w.marfa.edit(w.row(large).id, { notes: null, custom_fields: null });
  w.people.arm(edit, { kind: "invalid" });
  await w.once();
  expect(w.problems).toContain("invalid argument");
});

test("a contact deleted in Google is archived with the edit it never took", async () => {
  const person = w.people.add(named("Ada"));
  w.people.add(named("Grace"));
  await w.once();
  w.soon();
  w.marfa.edit(w.row(person).id, { notes: "Mine" });
  w.people.bin(person);
  await w.settled();
  expect(w.row(person)).toMatchObject({
    state: "archived",
    properties: { notes: "Mine" },
  });
  expect(w.harness.problems()).toEqual({});
});

test("a star goes both ways", async () => {
  const person = w.people.add(named("Ada"));
  await w.once();
  w.soon();
  w.star(w.row(person));
  await w.settled();
  expect(person.groups.has("starred")).toBe(true);
  w.soon();
  w.people.leave(person, w.people.group("starred"));
  await w.settled();
  expect(w.starred(w.row(person))).toBe(false);
  w.people.join(person, w.people.group("starred"));
  await w.settled();
  w.soon();
  w.star(w.row(person), false);
  await w.settled();
  expect(person.groups.has("starred")).toBe(false);
});

test("a mapping onto another type that drops what the connector leans on still writes, and loses nothing", async () => {
  const target = w.mapped("updated_in_google_at", "original_values");
  const person = w.people.add({
    ...named("Ada"),
    emailAddresses: addresses("a"),
    sipAddresses: [{ value: "sip:ada" }],
  });
  const plain = w.people.add(named("Plain"));
  await w.once();
  expect(w.row(person).type).toBe(target);
  w.soon();
  w.marfa.edit(w.row(person).id, { emails: addresses("a", "mine") });
  w.people.edit(person, { emailAddresses: addresses("a", "theirs") });
  await w.settled();
  expect([...emails(person)].sort()).toEqual(
    valuesOf(addresses("a", "mine", "theirs")),
  );
  w.marfa.trash(w.row(person).id);
  w.marfa.trash(w.row(plain).id);
  await w.once();
  // The row can't bring back the one, and can the other.
  expect([person.gone, plain.gone]).toEqual([undefined, "binned"]);
  expect(w.problems).toContain("Your mapping leaves out");
});

test("read only changes nothing in Google", async () => {
  const person = w.people.add(named("Ada"));
  await w.once({ google_contacts_read_only: true });
  w.soon();
  w.marfa.edit(w.row(person).id, { notes: "Mine" });
  w.make({ name: "New" });
  await w.once({ google_contacts_read_only: true });
  expect(w.people.calls.filter((one) => !one.startsWith("GET"))).toEqual([]);
});

test("a contact whose row Marfa refused is not written over", async () => {
  const person = w.people.add(named("Ada"));
  await w.once();
  w.soon();
  w.people.edit(person, { biographies: [{ value: "Theirs" }] });
  const route = `PATCH /items/${w.row(person).id}`;
  w.marfa.refuseWhere(route, () => true, 400, "validation_error");
  w.marfa.edit(w.row(person).id, { notes: "Mine", nickname: "A" });
  await w.once();
  await w.once();
  expect(person.fields["biographies"]).toEqual([{ value: "Theirs" }]);
  expect(person.fields["nicknames"]).toBeUndefined();
  w.marfa.stopRefusing();
  w.soon();
  await w.settled();
  expect(person.fields["nicknames"]).toEqual([{ value: "A" }]);
});

test("a contact with no name gets none from an edit or a restore", async () => {
  const person = w.people.add({
    emailAddresses: [{ value: "ada@example.com" }],
  });
  w.people.add(named("Grace"));
  await w.once();
  w.soon();
  const row = w.row(person);
  expect(row.properties["name"]).toBe("ada@example.com");
  w.marfa.edit(row.id, { notes: "Mine" });
  await w.settled();
  expect(person.fields).toEqual({
    emailAddresses: [{ value: "ada@example.com" }],
    biographies: [{ value: "Mine" }],
  });
  w.marfa.trash(row.id);
  await w.settled();
  w.marfa.restore(row.id);
  w.soon();
  await w.settled();
  expect(w.linked(row).fields["names"]).toBeUndefined();
  w.marfa.edit(row.id, { name: "Ada" });
  await w.settled();
  expect(w.linked(row).fields["names"]?.[0]?.["displayName"]).toBe("Ada");
});

test("a contact with only a phonetic name is read, edited and made again", async () => {
  const phonetic = {
    phoneticGivenName: "ayda",
    phoneticMiddleName: "ogusta",
    phoneticFamilyName: "king",
  };
  const people = [
    w.people.add({ names: [phonetic], nicknames: [{ value: "Al" }] }),
    w.people.add({ names: [{ phoneticFamilyName: "king" }] }),
  ];
  await w.once();
  const rows = people.map((one) => w.row(one));
  expect(rows.map((one) => one.properties["name"])).toEqual([
    "Al",
    "Unnamed contact",
  ]);
  w.soon();
  for (const row of rows) w.marfa.edit(row.id, { phonetic_given_name: "aida" });
  await w.settled();
  for (const row of rows) w.marfa.trash(row.id);
  await w.settled();
  expect(w.people.live).toEqual([]);
  for (const row of rows) w.marfa.restore(row.id);
  w.soon();
  await w.settled();
  expect(rows.map((row) => w.linked(row).fields["names"])).toEqual([
    [{ ...phonetic, phoneticGivenName: "aida" }],
    [{ phoneticFamilyName: "king", phoneticGivenName: "aida" }],
  ]);
  expect(w.harness.problems()).toEqual({});
});

describe("an edit whose answer is lost", () => {
  const lose = async (
    person: StubPerson,
    values: Record<string, unknown>,
  ): Promise<void> => {
    w.soon();
    w.marfa.edit(w.row(person).id, values);
    w.people.arm(edit, { kind: "lost" });
    await w.once();
  };

  test.each([
    ["stay in Marfa", "she/her", undefined],
    ["go where a person takes them back", undefined, null],
  ])("pronouns with no gender %s", async (_what, kept, since) => {
    const person = w.people.add(named("Ada King"));
    await w.once();
    await lose(person, { pronouns: "she/her", job_title: "Countess" });
    if (since !== undefined) {
      w.soon();
      w.marfa.edit(w.row(person).id, { pronouns: since });
    }
    await w.settled();
    expect(w.row(person).properties["pronouns"]).toBe(kept);
    expect(w.row(person).properties["job_title"]).toBe("Countess");
    expect(Object.keys(w.harness.problems())).toEqual(
      kept === undefined
        ? []
        : [`google-contacts-pronouns:${w.row(person).id}`],
    );
  });

  test.each(["Marfa", "Google"])(
    "pronouns wait, and say so, until a person sets a gender in %s",
    async (where) => {
      const person = w.people.add(named("Ada King"));
      await w.once();
      const { id } = w.row(person);
      w.soon();
      w.marfa.edit(id, { pronouns: "she/her" });
      for (const wait of [2 * minute, later, 2 * minute]) {
        await w.once();
        expect(w.problems).toContain(`The pronouns of ${id} are only in Marfa`);
        w.later(wait);
      }
      if (where === "Marfa") w.marfa.edit(id, { gender: "female" });
      else w.people.edit(person, { genders: [{ value: "female" }] });
      await w.settled();
      expect(person.fields["genders"]).toMatchObject([
        { value: "female", addressMeAs: "she/her" },
      ]);
      expect(w.row(person).properties).toMatchObject({
        gender: "female",
        pronouns: "she/her",
      });
      expect(w.harness.problems()).toEqual({});
    },
  );

  test("pronouns go from Marfa where Google lets go of them with the gender, and stay where a person clears the gender", async () => {
    const genders = [{ value: "female", addressMeAs: "she/her" }];
    const [ada, bea] = ["Ada", "Bea"].map((name) =>
      w.people.add({ ...named(name), genders }),
    ) as [StubPerson, StubPerson];
    await w.once();
    w.soon();
    w.people.edit(ada, { genders: [] });
    w.marfa.edit(w.row(bea).id, { gender: null });
    await w.settled();
    expect(w.row(ada).properties["pronouns"]).toBeUndefined();
    expect(bea.fields["genders"] ?? []).toEqual([]);
    expect(w.row(bea).properties["pronouns"]).toBe("she/her");
    const wait = `google-contacts-pronouns:${w.row(bea).id}`;
    expect(Object.keys(w.harness.problems())).toEqual([wait]);

    w.soon();
    w.marfa.edit(w.row(bea).id, { gender: "female" });
    await w.settled();
    expect(bea.fields["genders"]).toMatchObject(genders);
    expect(w.harness.problems()).toEqual({});
  });

  test.each(["down", "lost"] as const)(
    "pronouns set with a gender reach Google once it answers again, where it was %s",
    async (kind) => {
      const person = w.people.add(named("Ada King"));
      await w.once();
      w.soon();
      const values = { pronouns: "she/her", gender: "female" };
      w.marfa.edit(w.row(person).id, values);
      w.people.arm(edit, { kind }, 50);
      await w.once();
      w.people.disarm();
      await w.settled();
      expect(person.fields["genders"]).toMatchObject([
        { value: "female", addressMeAs: "she/her" },
      ]);
      expect(w.row(person).properties).toMatchObject(values);
      expect(w.harness.problems()).toEqual({});
    },
  );

  test.each(["", null])(
    "notes emptied as %j are back on both sides where a person puts them back",
    async (emptied) => {
      const person = w.people.add({
        ...named("Ada King"),
        biographies: [{ value: "Words" }],
      });
      await w.once();
      await lose(person, { notes: emptied });
      w.soon();
      w.marfa.edit(w.row(person).id, { notes: "Words" });
      await w.settled();
      expect(w.row(person).properties["notes"]).toBe("Words");
      expect(person.fields["biographies"]).toMatchObject([{ value: "Words" }]);
      expect(w.harness.problems()).toEqual({});
    },
  );
});
