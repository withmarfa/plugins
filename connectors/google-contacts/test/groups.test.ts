import { afterEach, beforeEach, expect, test } from "vitest";
import { groupType } from "../src/config.js";
import type {
  StubGroup,
  StubPerson,
} from "../../../scripts/proof/google-contacts-stub.js";
import { account, later, minute, named, World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(() => w.close());

const deleteGroup = /^DELETE .*\/contactGroups\/[^/]+$/;
const createGroup = /^POST .*\/contactGroups$/;
const modify = /^POST .*\/members:modify$/;

const inGoogle = (person: StubPerson): string[] =>
  [...person.groups]
    .filter((id) => !["myContacts", "starred"].includes(id))
    .map((id) => w.people.group(id).name)
    .sort();

/** A group with someone in no other, and with someone Google lists besides. */
async function clubbed(): Promise<{
  club: StubGroup;
  alone: StubPerson;
  listed: StubPerson;
  people: StubPerson[];
}> {
  const club = w.people.addGroup("Club");
  w.people.addGroup("Other");
  const alone = w.people.add(named("Alone"), [club]);
  w.people.leave(alone, w.people.group("myContacts"));
  const listed = w.people.add(named("Listed"), [club]);
  await w.once();
  w.soon();
  return { club, alone, listed, people: [alone, listed] };
}

async function trashed(group: StubGroup): Promise<string> {
  const { id } = w.row(group);
  w.marfa.trash(id);
  w.soon();
  await w.settled();
  expect(w.people.groups.has(group.id)).toBe(false);
  return id;
}

test("a label takes the name of one trashed just before, which a contact just left", async () => {
  const { club, listed } = await clubbed();
  const other = w.group("Other");
  w.apart(w.row(listed), w.row(club));
  w.marfa.trash(w.row(club).id);
  w.marfa.edit(w.row(other).id, { title: "Club" });
  await w.settled();
  expect(w.people.groups.has(club.id)).toBe(false);
  expect(w.group("Club").id).toBe(other.id);
  expect(w.problems).toBe("{}");
});

test.each(["before", "after"])(
  "a label takes the name of one that is purged %s it, in the same run",
  async (when) => {
    const { club, listed } = await clubbed();
    const other = w.group("Other");
    const { id } = w.row(club);
    w.apart(w.row(listed), w.row(club));
    w.marfa.trash(id);
    if (when === "before") w.marfa.purgeById(id);
    w.marfa.edit(w.row(other).id, { title: "Club" });
    if (when === "after") w.marfa.purgeById(id);
    await w.once();
    expect(w.people.groups.has(club.id)).toBe(false);
    expect(w.group("Club").id).toBe(other.id);
    expect(Object.keys(w.harness.problems())).toEqual(["remembered"]);
  },
);

test("a label is joined, left and renamed both ways", async () => {
  const { club, listed } = await clubbed();
  const other = w.group("Other");
  const row = w.row(listed);
  w.into(row, w.row(other));
  w.apart(row, w.row(club));
  w.marfa.edit(w.row(other).id, { title: "Renamed" });
  await w.settled();
  expect(inGoogle(listed)).toEqual(["Renamed"]);
  expect(w.groupsOf(row)).toEqual(["Renamed"]);

  w.soon();
  w.people.join(listed, club);
  w.people.leave(listed, other);
  club.name = "Their club";
  await w.settled();
  expect(w.groupsOf(row)).toEqual(["Their club"]);
  expect(w.harness.problems()).toEqual({});
});

test("a label whose change got no answer is as the person left it since", async () => {
  const { club, listed } = await clubbed();
  const other = w.group("Other");
  const row = w.row(listed);
  w.into(row, w.row(other));
  w.apart(row, w.row(club));
  w.people.arm(modify, { kind: "lost" }, 3);
  await w.once();
  w.people.disarm();
  w.soon();
  w.apart(row, w.row(other));
  w.into(row, w.row(club));
  await w.settled();
  await w.settled();
  expect(inGoogle(listed)).toEqual(["Club"]);
  expect(w.groupsOf(row)).toEqual(["Club"]);
});

test("a contact taken out of its last label stays in Google", async () => {
  const { alone, club } = await clubbed();
  w.apart(w.row(alone), w.row(club));
  await w.settled();
  expect([...alone.groups]).toEqual(["myContacts"]);
  expect(w.groupsOf(w.row(alone))).toEqual([]);
  expect(w.harness.problems()).toEqual({});
});

test("Google's own labels can't be changed from Marfa, and what was is put back", async () => {
  const family = w.people.group("family");
  const person = w.people.add(named("Ada"), [family]);
  const other = w.people.add(named("Grace"));
  await w.once();
  w.soon();
  w.apart(w.row(person), w.row(family));
  w.into(w.row(other), w.row(family));
  await w.once();
  expect(w.problems).toContain("Only Google Contacts can add or remove");
  await w.settled();
  expect([person, other].map((one) => w.groupsOf(w.row(one)))).toEqual([
    ["Family"],
    [],
  ]);
  w.marfa.trash(w.row(family).id);
  await w.once();
  expect(w.problems).toContain("one of Google's own labels");
  expect(person.gone).toBeUndefined();
});

test("a label deleted in Marfa takes no one with it, and comes back with the same people", async () => {
  const { club, people } = await clubbed();
  const id = await trashed(club);
  expect(people.map((one) => one.gone)).toEqual([undefined, undefined]);
  for (const one of people) {
    // A read of them since must not forget the label.
    w.people.edit(one, { biographies: [{ value: "Since" }] });
    w.soon();
  }
  await w.settled();
  const late = w.people.add(named("Late"));
  await w.settled();

  w.marfa.restore(id);
  w.soon();
  await w.settled();
  expect([...people, late].map(inGoogle)).toEqual([["Club"], ["Club"], []]);
  expect(people.map((one) => w.groupsOf(w.row(one)))).toEqual([
    ["Club"],
    ["Club"],
  ]);
  expect(w.row(w.group("Club")).id).toBe(id);
  expect(w.harness.problems()).toEqual({});
});

test("a label Google doesn't know at once after making it gets its people all the same", async () => {
  const { club, people } = await clubbed();
  const id = await trashed(club);
  w.people.settling = 2;
  w.marfa.restore(id);
  await w.once();
  expect(people.map(inGoogle)).toEqual([["Club"], ["Club"]]);
});

test("a label deleted and restored while Google still answers for the old one is made again", async () => {
  const { club, people } = await clubbed();
  const { id } = w.row(club);
  w.people.settling = 20;
  await w.running(async (wake) => {
    for (const change of [() => w.marfa.trash(id), () => w.marfa.restore(id)]) {
      change();
      for (let each = 0; each < 13; each += 1) await wake(5_000);
    }
  });
  w.people.settling = 0;
  w.soon();
  await w.settled();
  expect(w.marfa.byId(id).state).toBe("active");
  expect(people.map(inGoogle)).toEqual([["Club"], ["Club"]]);
});

test("a label renamed in Google while it is being made again has that name in Marfa", async () => {
  const { club } = await clubbed();
  const id = await trashed(club);
  w.marfa.restore(id);
  expect(await w.killedAt(modify)).toBe("killed");
  w.group("Club").name = "Theirs";
  w.soon();
  await w.settled();
  expect(w.marfa.byId(id).properties["title"]).toBe("Theirs");
});

test("a label renamed in Google just before the bin, which no run had read, has that name when it is made again", async () => {
  const { club } = await clubbed();
  const { id } = w.row(club);
  club.name = "Theirs";
  w.marfa.trash(id);
  await w.once();
  w.soon();
  w.marfa.restore(id);
  await w.settled();
  expect(w.group("Theirs").gone).toBeUndefined();
  expect(w.marfa.byId(id).properties["title"]).toBe("Theirs");
});

test("a label deleted in Google keeps its people in Marfa, and a restore puts them back", async () => {
  const { club, listed } = await clubbed();
  w.people.dropGroup(club);
  w.soon();
  await w.settled();
  const { id } = w.row(club);
  expect(w.marfa.byId(id).state).toBe("archived");
  w.marfa.edit(w.row(listed).id, { notes: "Since" });
  await w.settled();
  w.later();
  await w.settled();
  w.marfa.transition(id, "active");
  await w.settled();
  expect(inGoogle(listed)).toEqual(["Club"]);
  expect(w.row(w.group("Club")).id).toBe(id);
});

test("a label deleted in Google keeps its people in Marfa while Google still answers for it", async () => {
  const { club, people } = await clubbed();
  const { id } = w.row(club);
  for (const one of people) w.people.join(one, w.people.group("myContacts"));
  w.people.settling = 1;
  w.people.dropGroup(club);
  w.soon();
  await w.settled();
  expect(w.marfa.byId(id).state).toBe("archived");
  expect(people.map((one) => w.groupsOf(w.row(one)))).toEqual([
    ["Club"],
    ["Club"],
  ]);
});

test.each([0, later])(
  "a label deleted in Google while its people are read keeps them in Marfa, %i ms on",
  async (ms) => {
    const { club, people } = await clubbed();
    const { id } = w.row(club);
    for (const one of people) w.people.join(one, w.people.group("myContacts"));
    w.later(ms);
    w.people.onCall = (call) => {
      if (!call.includes("/connections?")) return;
      w.people.onCall = undefined;
      w.people.dropGroup(club);
    };
    await w.settled();
    expect(w.marfa.byId(id).state).toBe("archived");
    expect(people.map((one) => w.groupsOf(w.row(one)))).toEqual([
      ["Club"],
      ["Club"],
    ]);
  },
);

test("a label made again gets back the people who are archived in Marfa", async () => {
  const { club, listed, people } = await clubbed();
  w.marfa.transition(w.row(listed).id, "archived");
  const id = await trashed(club);
  w.marfa.restore(id);
  w.soon();
  await w.settled();
  expect(people.map(inGoogle)).toEqual([["Club"], ["Club"]]);
  expect(w.row(listed).state).toBe("archived");
  expect(w.groupsOf(w.row(listed))).toEqual(["Club"]);
});

test("someone who joins a label while it is being deleted is not deleted with it", async () => {
  const { club, people } = await clubbed();
  const joining = w.people.add(named("Joining"));
  const { id } = w.row(club);
  w.marfa.trash(id);
  let once = true;
  w.people.onCall = (call) => {
    if (!once || !call.includes("/members:modify")) return;
    once = false;
    w.people.join(joining, club);
    w.people.leave(joining, w.people.group("myContacts"));
  };
  await w.settled();
  expect(w.people.groups.has(club.id)).toBe(false);
  expect([...people, joining].map((one) => one.gone)).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});

test("a label that people keep joining waits", async () => {
  const { club, people } = await clubbed();
  w.marfa.trash(w.row(club).id);
  w.people.onCall = (call) => {
    if (call.includes("/members:modify"))
      people.push(w.people.add(named("Another"), [club]));
  };
  await w.once();
  expect(w.people.groups.has(club.id)).toBe(true);
  w.people.onCall = undefined;
  w.soon();
  await w.settled();
  expect(w.people.groups.has(club.id)).toBe(false);
  expect(people.filter((one) => one.gone !== undefined)).toEqual([]);
});

test.each([
  ["lost", "after", deleteGroup],
  ["down", "before", deleteGroup],
  ["throttled", "before", deleteGroup],
  ["hung", "before", deleteGroup],
  ["hung", "after", deleteGroup],
  ["lost", "after", modify],
  ["hung", "after", modify],
] as const)(
  "a label's delete %s (%s) at %s is started again from its people",
  async (kind, when, on) => {
    const { club, people } = await clubbed();
    w.marfa.trash(w.row(club).id);
    if (kind === "hung") await w.killedAt(on, when);
    else {
      w.people.arm(on, { kind });
      await w.once();
    }
    // One who joins by this label alone before the next try.
    const late = w.people.groups.has(club.id)
      ? w.people.add(named("Late"), [club])
      : undefined;
    if (late !== undefined) w.people.leave(late, w.people.group("myContacts"));
    w.soon();
    await w.settled();
    expect(w.people.groups.has(club.id)).toBe(false);
    for (const one of [...people, late]) expect(one?.gone).toBeUndefined();
    expect(w.harness.problems()).toEqual({});
  },
);

test.each([
  ["lost", "after", createGroup],
  ["hung", "before", createGroup],
  ["hung", "after", createGroup],
  ["lost", "after", modify],
  ["down", "before", modify],
  ["hung", "before", modify],
  ["hung", "after", modify],
] as const)(
  "a label's restore %s (%s) at %s is one label with its people",
  async (kind, when, on) => {
    const { club, people } = await clubbed();
    const id = await trashed(club);
    w.people.settling = 2;
    w.marfa.restore(id);
    if (kind === "hung") await w.killedAt(on, when);
    else {
      w.people.arm(on, { kind });
      await w.once();
    }
    w.soon();
    await w.settled();
    expect(w.row(w.group("Club")).id).toBe(id);
    expect(people.map(inGoogle)).toEqual([["Club"], ["Club"]]);
    expect(people.map((one) => w.groupsOf(w.row(one)))).toEqual([
      ["Club"],
      ["Club"],
    ]);
    expect(w.harness.problems()).toEqual({});
  },
);

test.each(["lost", "down"] as const)(
  "a label restored after its delete was %s is in Google with its people",
  async (kind) => {
    const { club, people } = await clubbed();
    const { id } = w.row(club);
    w.marfa.trash(id);
    w.soon();
    w.people.arm(deleteGroup, { kind });
    await w.once();
    w.marfa.restore(id);
    w.soon();
    await w.settled();
    expect(people.map(inGoogle)).toEqual([["Club"], ["Club"]]);
    expect(w.marfa.byId(id).state).toBe("active");
    expect(w.problems).toBe("{}");
  },
);

test("a label made again and deleted in Google before its people were back holds nothing up", async () => {
  const { club } = await clubbed();
  const id = await trashed(club);
  w.marfa.restore(id);
  await w.killedAt(modify);
  w.people.dropGroup(w.group("Club"));
  w.soon();
  await w.settled();
  expect(w.marfa.byId(id).state).toBe("archived");
  expect(w.harness.problems()).toEqual({});
});

test.each(["person first", "label first", "together"])(
  "a contact and its label, both binned and restored, %s, are joined again",
  async (order) => {
    const { club, alone } = await clubbed();
    const person = w.row(alone).id;
    w.marfa.trash(person);
    const label = await trashed(club);
    const first = order === "person first" ? person : label;
    w.marfa.restore(first);
    if (order !== "together") {
      w.soon();
      await w.settled();
    }
    w.marfa.restore(first === person ? label : person);
    w.soon();
    await w.settled();
    const again = w.linked(w.marfa.byId(person));
    expect(inGoogle(again)).toEqual(["Club"]);
    expect(w.groupsOf(w.row(again))).toEqual(["Club"]);
    expect(w.harness.problems()).toEqual({});
  },
);

test("a label renamed on both sides takes the later name", async () => {
  const { club } = await clubbed();
  w.marfa.edit(w.row(club).id, { title: "Mine" });
  w.later(5 * minute);
  club.name = "Theirs";
  club.updated = new Date(w.google.now()).toISOString();
  await w.settled();
  expect([club.name, w.row(club).properties["title"]]).toEqual([
    "Theirs",
    "Theirs",
  ]);
  w.soon();
  w.marfa.edit(w.row(club).id, { title: "Other" });
  await w.once();
  expect(w.problems).toContain("takes each label name once");
  expect(w.marfa.rows.filter((one) => one.type === groupType)).toHaveLength(2);
});

test("a label purged in Marfa goes from Google and leaves its people", async () => {
  const { club, people } = await clubbed();
  w.marfa.purge(`${account}:${club.id}`);
  await w.settled();
  expect(w.people.groups.has(club.id)).toBe(false);
  expect(w.rowsOf(club.id)).toEqual([]);
  expect(people.map((one) => one.gone)).toEqual([undefined, undefined]);
  expect(people.map((one) => w.groupsOf(w.row(one)))).toEqual([[], []]);
});

test("nothing waits between a label's last read and its delete", async () => {
  const groups = Array.from({ length: 30 }, (_, at) =>
    w.people.addGroup(`Club ${String(at)}`),
  );
  w.people.add(named("Ada"), groups);
  w.people.addGroup("Other");
  await w.once();
  w.soon();
  for (const one of groups) w.marfa.trash(w.row(one).id);
  const before: (string | undefined)[] = [];
  const said: string[] = [];
  w.people.onCall = (call) => {
    if (deleteGroup.test(call.split("?")[0] ?? "")) before.push(said.at(-1));
    said.push(call);
  };
  w.onWait = () => said.push("waited");
  await w.settled();
  expect(said).toContain("waited");
  expect(before).toHaveLength(30);
  for (const one of before) expect(one).toMatch(/^GET .*maxMembers/);
});

test("a process that keeps running sends each change as it is made", async () => {
  const { club, listed, people } = await clubbed();
  await w.running(async (wake) => {
    const sent = async (change: () => void): Promise<void> => {
      change();
      for (let each = 0; each < 13; each += 1) await wake(5_000);
    };
    await sent(() => {
      w.marfa.trash(w.row(club).id);
    });
    expect(w.people.groups.has(club.id)).toBe(false);
    const { id } = w.row(club);
    await sent(() => {
      w.marfa.restore(id);
    });
    expect(people.map(inGoogle)).toEqual([["Club"], ["Club"]]);
    await sent(() => {
      w.marfa.trash(w.row(listed).id);
      w.into(w.make({ name: "New" }), w.marfa.byId(id));
    });
    expect(listed.gone).toBe("binned");
    expect(w.called("New").map(inGoogle)).toEqual([["Club"]]);
  });
  expect(w.harness.problems()).toEqual({});
});

/** Labels on a type that holds nobody, so Marfa keeps no contact's labels. */
function labelsHoldNobody(): void {
  w.marfa.types.set("owner.label", {
    id: "owner.label",
    fields: { title: { type: "string" } },
  });
  w.marfa.mapping.version += 1;
  w.marfa.mapping.kinds["group"] = {
    enabled: true,
    target_type: "owner.label",
    tier: "feed",
  };
}

const labelRows = () =>
  w.marfa.rows.filter((row) => row.type === "owner.label");

const mappingProblem = "mapping-connection:person:in-collection";

test("with labels on a type that holds nobody, a labeled contact in the bin stays in Google with a condition, changed there or not, and one without a label is deleted", async () => {
  labelsHoldNobody();
  const club = w.people.addGroup("Club");
  const changed = w.people.add(named("Changed"), [club]);
  const same = w.people.add(named("Same"), [club]);
  const alone = w.people.add(named("Alone"));
  for (let runs = 0; runs < 3; runs += 1) expect(await w.once()).toBe(0);
  expect(labelRows().map((row) => row.properties["group_id"])).toEqual([
    club.id,
  ]);
  expect(w.marfa.edges).toEqual([]);
  expect(Object.keys(w.harness.problems())).toEqual([mappingProblem]);

  const ids = [changed, same, alone].map((one) => w.row(one).id);
  for (const id of ids) w.marfa.trash(id);
  w.people.edit(changed, { nicknames: [{ value: "New" }] });
  w.soon();
  expect(await w.once()).toBe(0);
  expect([changed.gone, same.gone, alone.gone]).toEqual([
    undefined,
    undefined,
    "binned",
  ]);
  expect(w.problems).toContain("Your mapping leaves out some of what Google");
  for (let runs = 0; runs < 2; runs += 1) {
    w.soon();
    expect(await w.once()).toBe(0);
  }
  expect([changed, same].map(inGoogle)).toEqual([["Club"], ["Club"]]);
});

test("with labels on a type that holds nobody, a label binned and restored is made again, and says its people are not in it", async () => {
  labelsHoldNobody();
  const club = w.people.addGroup("Club");
  const person = w.people.add(named("Ada"), [club]);
  await w.once();
  const id = String(labelRows()[0]?.id);
  w.marfa.trash(id);
  w.soon();
  await w.settled();
  expect(person.gone).toBeUndefined();
  w.marfa.restore(id);
  w.soon();
  expect(await w.once()).toBe(0);
  expect(w.group("Club").id).not.toBe(club.id);
  expect(w.problems).toContain(
    "made again in Google Contacts without its people",
  );
});

test("with labels turned off, a labeled contact in the bin stays in Google, and one without a label is deleted", async () => {
  const club = w.people.addGroup("Club");
  const labeled = w.people.add(named("Labeled"), [club]);
  const alone = w.people.add(named("Alone"));
  await w.once();
  w.marfa.mapping.version += 1;
  w.marfa.mapping.kinds["group"] = { enabled: false };
  expect(await w.once()).toBe(0);
  for (const one of [labeled, alone]) w.marfa.trash(w.row(one).id);
  w.soon();
  expect(await w.once()).toBe(0);
  expect([labeled.gone, alone.gone]).toEqual([undefined, "binned"]);
  expect(w.problems).toContain("Your mapping leaves out some of what Google");
});

test("labels that Google has again leave a held batch in a run that reads one changed contact", async () => {
  const person = w.people.add(named("Ada"));
  const labels = Array.from({ length: 25 }, (_, at) =>
    w.people.addGroup(`Label ${String(at)}`),
  );
  await w.settled();
  for (const label of labels) w.people.dropGroup(label);
  w.soon();
  await w.settled();
  await w.running(async (wake) => {
    expect(w.harness.kept()["gathered"]).toBeDefined();
    for (const label of labels) w.people.groups.set(label.id, label);
    w.marfa.edit(w.row(person).id, { notes: "Edited" });
    await wake(5_000);
    expect(w.harness.kept()["gathered"]).toBeUndefined();
  });
});

test.each([false, true])(
  "keeps Google's later name of a label, and sends one Google didn't change, where a create got no answer: %s",
  async (lost) => {
    const group = w.people.addGroup("First");
    const other = w.people.addGroup("Second");
    await w.once();
    w.marfa.edit(w.row(group).id, { title: "From Marfa" });
    w.marfa.edit(w.row(other).id, { title: "From Marfa too" });
    w.later();
    group.name = "From Google, later";
    group.updated = new Date(w.google.now()).toISOString();
    if (lost) {
      w.make({ title: "Made in Marfa" }, groupType);
      w.people.arm(createGroup, { kind: "lost" });
    }
    await w.once();
    const names = ["From Google, later", "From Marfa too"];
    expect([group.name, other.name]).toEqual(names);
    expect([group, other].map((one) => w.row(one).properties["title"])).toEqual(
      names,
    );
    await w.settled();
  },
);

test.each([
  ["taken off again", false],
  ["put back on", true],
])(
  "a label whose change Google took before it failed at the next one, and that is then %s, stays so",
  async (_, isOn) => {
    const [one, two] = ["One", "Two"].map((title) =>
      w.people.addGroup(title),
    ) as [StubGroup, StubGroup];
    const start = isOn ? [one, two] : [];
    const person = w.people.add(named("Ada"), start);
    await w.once();
    const row = w.row(person);
    const change = (group: StubGroup, on: boolean): void => {
      if (on) w.into(row, w.row(group));
      else w.apart(row, w.row(group));
    };
    change(one, !isOn);
    change(two, !isOn);
    let writes = 0;
    w.people.onCall = (call) => {
      if (modify.test(call) && (writes += 1) === 2)
        w.people.arm(modify, { kind: "down" });
    };
    w.soon();
    await w.once();
    w.people.onCall = undefined;
    expect(w.problems).toContain("Google answered 503");
    const [took] = [one, two].filter(
      (group) => person.groups.has(group.id) !== isOn,
    );
    if (took === undefined) throw new Error("Google took none");
    change(took, isOn);
    w.soon();
    await w.settled();
    expect(inGoogle(person)).toEqual(
      isOn ? [took.name] : [took === one ? "Two" : "One"],
    );
    expect(w.groupsOf(row)).toEqual(inGoogle(person));
    expect(w.problems).toBe("{}");
  },
);
