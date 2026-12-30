import { expect, test } from "vitest";
import type { Row } from "../../../kit/test/scripted-server.js";
import { groupType, inCollection, personType } from "../src/config.js";
import { showContact } from "../src/contact.js";
import { canonical } from "../src/json.js";
import type {
  Fault,
  Form,
  StubGroup,
  StubPerson,
} from "../../../scripts/proof/google-contacts-stub.js";
import { Random } from "./random.js";
import { minute, World } from "./world.js";

// Every word entered is one of its own, so that each can be looked for once all
// has settled. `SEED=<n>` runs one seed and prints all it did. `SEEDS=<n>`, with
// `FROM=<n>`, runs that many.

interface List {
  readonly field: string;
  readonly google: string;
  readonly row: string;
  readonly member: string;
  readonly words: (word: string) => string;
  readonly more?: Form;
}

const lists: readonly List[] = [
  {
    field: "emails",
    google: "emailAddresses",
    row: "value",
    member: "value",
    words: (word) => `${word}@example.com`,
  },
  {
    field: "phones",
    google: "phoneNumbers",
    row: "value",
    member: "value",
    words: (word) => word,
  },
  {
    field: "websites",
    google: "urls",
    row: "value",
    member: "value",
    words: (word) => `https://${word}.example.com`,
  },
  {
    field: "relations",
    google: "relations",
    row: "name",
    member: "person",
    words: (word) => word,
  },
  {
    field: "addresses",
    google: "addresses",
    row: "street_address",
    member: "streetAddress",
    words: (word) => `1 ${word} Street`,
  },
  {
    field: "other_organizations",
    google: "organizations",
    row: "name",
    member: "name",
    words: (word) => `${word} Ltd`,
  },
];

const singles = [
  { field: "notes", google: "biographies", member: "value" },
  { field: "nickname", google: "nicknames", member: "value" },
  { field: "organization", google: "organizations", member: "name" },
] as const;

const wordsIn = (from: unknown): string[] =>
  JSON.stringify([from]).match(/t\d+x/g) ?? [];

const without = <T>(from: Readonly<Record<string, T>>, key: string) =>
  Object.fromEntries(Object.entries(from).filter(([one]) => one !== key));

type Entries = Record<string, string>[];

interface Also {
  /** The list that the mapping leaves out, which Google alone then holds. */
  readonly unmapped?: string;
  /** Whether genders and pronouns change too. */
  readonly genders?: true;
}

class Trial {
  readonly random: Random;
  // Its own numbers, so the seeds' other changes stay as they were.
  private readonly side: Random;
  readonly said: string[] = [];
  private words = 0;
  private readonly alive = new Set<string>();
  private readonly inSeveral = new Set<string>();
  private readonly joinedSince = new Map<
    string,
    { marfa?: boolean; google?: boolean }
  >();
  private readonly joinedBefore = new Map<string, boolean>();
  private readonly unseen = new Set<string>();
  private readonly binned = new Set<string>();
  private killed = false;
  private readonly personType: string = personType;

  constructor(
    readonly w: World,
    seed: number,
    private readonly also: Also = {},
  ) {
    this.random = new Random(seed * 7_919 + 1);
    this.side = new Random(seed * 104_729 + 3);
    if (this.unmapped !== undefined) this.personType = w.mapped(this.unmapped);
  }

  private get unmapped(): string | undefined {
    return this.also.unmapped;
  }

  private get inMapping(): readonly List[] {
    return lists.filter(({ field }) => field !== this.unmapped);
  }

  private say(what: string): void {
    this.said.push(what);
  }

  private word(): string {
    const word = `t${String((this.words += 1))}x`;
    this.alive.add(word);
    return word;
  }

  private over(from: unknown): void {
    for (const word of wordsIn(from)) this.alive.delete(word);
  }

  private label(): string | undefined {
    return this.random.pick(["home", "work", "other", ""]) || undefined;
  }

  // Marfa's clock runs on by itself, and the later of two changes must be so on both.
  tick(ms = 20_000): void {
    const { marfa, harness } = this.w;
    // eslint-disable-next-line @typescript-eslint/dot-notation -- it is private
    const ahead = marfa["clock"] - harness.clock.now().getTime();
    if (ahead > 0) harness.clock.advance(ahead);
    else marfa.advance(-ahead);
    this.w.later(ms);
  }

  private get rows(): Row[] {
    const { marfa } = this.w;
    return marfa.rows.filter(
      (one) => marfa.tags.get(one.id)?.includes("conflicted-copy") !== true,
    );
  }

  private some<T>(from: readonly T[]): T | undefined {
    return from.length === 0 ? undefined : this.random.pick(from);
  }

  private inMarfa(type: string, ...states: string[]): Row | undefined {
    return this.some(
      this.rows.filter(
        (one) => one.type === type && states.includes(one.state),
      ),
    );
  }

  private get labels(): StubGroup[] {
    return [...this.w.people.groups.values()].filter((one) => !one.system);
  }

  private contactOf(row: Row): StubPerson | undefined {
    return this.w.people.people.get(String(row.properties["contact_id"]));
  }

  // Where each side changed one member of the main organization, both are kept.
  private bothKept(row: Row | undefined, field: string): void {
    const main = row && this.contactOf(row)?.fields["organizations"]?.[0];
    const member = field === "job_title" ? "title" : field;
    if (main !== undefined && main[member] !== row?.properties[field])
      for (const word of wordsIn(main["name"])) this.inSeveral.add(word);
  }

  // Another organization with some of the main one's name, title and
  // department.
  private likeMain(
    list: List,
    main: readonly unknown[],
    keys: readonly [string, string, string],
    label: string,
  ): Record<string, string> | undefined {
    const { side } = this;
    if (list.google !== "organizations" || !side.chance(40)) return undefined;
    const whole = side.chance(50);
    const made: Record<string, string> = {};
    for (const [at, key] of keys.entries()) {
      const value = main[at];
      if (typeof value === "string" && (whole || side.chance(60)))
        made[key] = value;
    }
    if (Object.keys(made).length === 0) return undefined;
    for (const word of wordsIn(made[keys[0]])) this.inSeveral.add(word);
    made[keys[0]] ??= list.words(this.word());
    const type = side.pick(["home", "work", "previous", ""]);
    return { ...made, ...(type !== "" && { [label]: type }) };
  }

  private entries(list: List, word = this.word()): Entries[number] {
    const label = this.label();
    return {
      [list.row]: list.words(word),
      ...(label !== undefined && { label }),
    };
  }

  private raw(list: List): Form {
    const type = this.label();
    return {
      [list.member]: list.words(this.word()),
      ...(type !== undefined && { type }),
      ...(list.google === "emailAddresses" &&
        this.random.chance(30) && { displayName: this.word() }),
    };
  }

  private changeList<T extends object>(
    all: readonly T[],
    made: () => T,
    reword: (one: T) => T,
    relabel: (one: T) => T,
  ): T[] {
    const { random } = this;
    const next = [...all];
    const at = random.below(Math.max(next.length, 1));
    const one = next[at];
    const act = random.below(one === undefined ? 1 : 6);
    if (act <= 1 || one === undefined)
      next.splice(random.below(next.length + 1), 0, made());
    else if (act === 2) {
      this.over(one);
      next.splice(at, 1);
    } else if (act === 3) next[at] = reword(one);
    else if (act === 4) next[at] = relabel(one);
    else next.reverse();
    return next;
  }

  private editRow(row: Row): void {
    const { random, w } = this;
    if (this.side.chance(10)) {
      const field = this.side.pick(["job_title", "department"]);
      this.over(row.properties[field]);
      this.bothKept(row, field);
      const value = this.word();
      this.say(`marfa sets ${field} of ${row.id.slice(-3)} to ${value}`);
      w.marfa.edit(row.id, { [field]: value });
      return;
    }
    if (random.chance(65)) {
      const list = random.pick(this.inMapping);
      const held = (row.properties[list.field] ?? []) as Entries;
      const { organization, job_title, department } = row.properties;
      const next = this.changeList(
        held,
        () =>
          this.likeMain(
            list,
            [organization, job_title, department],
            ["name", "job_title", "department"],
            "label",
          ) ?? this.entries(list),
        (one) => {
          this.over(one[list.row]);
          return { ...one, [list.row]: list.words(this.word()) };
        },
        (one) => {
          this.over(one["label"]);
          const rest = without(one, "label");
          const label = this.label();
          return {
            ...rest,
            ...(label !== undefined && { label }),
          };
        },
      );
      // What Google alone holds of an entry goes with it.
      const left = new Set(next.flatMap(wordsIn));
      for (const one of this.contactOf(row)?.fields[list.google] ?? [])
        if (
          wordsIn(one[list.member]).some(
            (word) => !left.has(word) && !this.alive.has(word),
          )
        )
          this.over(one);
      this.say(
        `marfa edits ${list.field} of ${row.id.slice(-3)}: ${JSON.stringify(held)} -> ${JSON.stringify(next)}`,
      );
      w.marfa.edit(row.id, { [list.field]: next.length === 0 ? null : next });
      return;
    }
    if (random.chance(30)) {
      const field = random.pick([
        "name",
        "given_name",
        "family_name",
        "job_title",
        "birthday",
      ]);
      const value =
        field === "birthday"
          ? `19${String(10 + random.below(80))}-02-03`
          : `N${String((this.words += 1))}`;
      this.over(row.properties[field]);
      if (field === "job_title") this.bothKept(row, field);
      this.say(`marfa sets ${field} of ${row.id.slice(-3)} to ${value}`);
      w.marfa.edit(row.id, { [field]: value });
      return;
    }
    const { field, google, member } = random.pick(singles);
    this.over(row.properties[field]);
    // Where the same field changed in Google before, the later change wins.
    const theirs = this.contactOf(row)?.fields[google]?.[0]?.[member];
    if (field !== "organization") this.over(theirs);
    const value = this.word();
    this.say(`marfa sets ${field} of ${row.id.slice(-3)} to ${value}`);
    w.marfa.edit(row.id, { [field]: value });
  }

  private note(
    side: "marfa" | "google",
    person: string,
    group: string,
    on: boolean,
  ): void {
    const key = `${person} ${group}`;
    this.joinedSince.set(key, { ...this.joinedSince.get(key), [side]: on });
    // Each is made again with the star and the people it has in Marfa.
    const its = this.w.marfa.byId(group === "star" ? person : group);
    if (side === "google" && its.state === "trashed") this.unread(key);
  }

  // What Google alone was told of a row or label is lost with it where no run
  // read it before.
  private unread(id: string | undefined): void {
    for (const [key, { google, marfa }] of this.joinedSince)
      if (
        id !== undefined &&
        key.includes(id) &&
        google !== undefined &&
        marfa === undefined
      )
        this.joinedSince.set(key, { google, marfa: google });
  }

  private marfaActs(): void {
    const { random, w } = this;
    const { marfa } = w;
    const act = random.below(100);
    const person = this.inMarfa(this.personType, "active");
    const group = this.inMarfa(groupType, "active");
    if (act < 45) {
      if (person !== undefined) this.editRow(person);
    } else if (act < 55) {
      // One made on a type of the owner's own is no contact of the connector's.
      if (this.unmapped !== undefined) return;
      const list = random.pick(lists);
      const made = w.make({
        name: random.chance(30) ? "Same Name" : `N${String((this.words += 1))}`,
        ...(random.chance(40) && { notes: this.word() }),
        ...(random.chance(20)
          ? { emails: [{ value: "same@example.com" }] }
          : { [list.field]: [this.entries(list)] }),
      });
      this.say(
        `marfa makes ${made.id.slice(-3)} ${JSON.stringify(made.properties)}`,
      );
      if (group !== undefined && random.chance(50)) {
        this.say(`  in ${group.id.slice(-3)}`);
        w.into(made, group);
      }
    } else if (act < 65) {
      if (person === undefined || group === undefined) return;
      const on = !marfa.edges.some(
        (one) => one.from_id === person.id && one.to_id === group.id,
      );
      this.say(
        `marfa ${on ? "puts" : "takes"} ${person.id.slice(-3)} ${on ? "in" : "out of"} ${group.id.slice(-3)}`,
      );
      if (on) w.into(person, group);
      else w.apart(person, group);
      this.note("marfa", person.id, group.id, on);
    } else if (act < 70) {
      if (person === undefined) return;
      const on = !w.starred(person);
      this.say(`marfa ${on ? "stars" : "unstars"} ${person.id.slice(-3)}`);
      w.star(person, on);
      this.note("marfa", person.id, "star", on);
    } else if (act < 76) {
      if (person === undefined) return;
      this.say(`marfa trashes ${person.id.slice(-3)}`);
      marfa.trash(person.id);
    } else if (act < 84) {
      const row = this.inMarfa(
        random.chance(60) ? this.personType : groupType,
        "trashed",
        "archived",
      );
      if (row === undefined) return;
      this.say(`marfa brings back ${row.state} ${row.id.slice(-3)}`);
      if (row.state === "trashed") marfa.restore(row.id);
      else marfa.transition(row.id, "active");
    } else if (act < 86) {
      const row = this.inMarfa(
        random.chance(60) ? this.personType : groupType,
        "trashed",
      );
      if (row === undefined) return;
      this.say(`marfa purges ${row.id.slice(-3)}`);
      this.over(row.properties);
      // One that Google changed since stays there, told of once.
      this.unseen.add(String(row.properties["contact_id"]));
      marfa.purgeById(row.id);
    } else if (act < 88) {
      if (person === undefined) return;
      this.say(`marfa archives ${person.id.slice(-3)}`);
      marfa.transition(person.id, "archived");
    } else if (act < 92) {
      const made = w.make(
        { title: `G${String((this.words += 1))}` },
        groupType,
      );
      this.say(`marfa makes label ${made.id.slice(-3)}`);
    } else if (act < 95) {
      if (group === undefined) return;
      const title = `G${String((this.words += 1))}`;
      this.say(`marfa renames label ${group.id.slice(-3)} to ${title}`);
      marfa.edit(group.id, { title });
    } else {
      if (group === undefined) return;
      this.say(`marfa trashes label ${group.id.slice(-3)}`);
      this.unread(group.id);
      marfa.trash(group.id);
    }
  }

  private editContact(person: StubPerson): void {
    const { random, w } = this;
    const [main, ...rest] = person.fields["organizations"] ?? [];
    if (main !== undefined && this.side.chance(15)) {
      const member = this.side.pick(["title", "department", "type", "type"]);
      this.over(main[member]);
      if (member !== "type")
        this.bothKept(
          this.w.rowsOf(person.id)[0],
          member === "title" ? "job_title" : member,
        );
      const value =
        member === "type" && this.side.chance(30)
          ? this.side.pick(["home", "work", "other"])
          : this.word();
      this.say(
        `google sets the ${member} of ${person.id.slice(-3)}'s main organization to ${value}`,
      );
      w.people.edit(person, {
        organizations: [{ ...main, [member]: value }, ...rest],
      });
      return;
    }
    if (random.chance(70)) {
      const list = random.pick(lists);
      const held = person.fields[list.google] ?? [];
      const next = this.changeList(
        held,
        () =>
          this.likeMain(
            list,
            [main?.["name"], main?.["title"], main?.["department"]],
            ["name", "title", "department"],
            "type",
          ) ?? this.raw(list),
        (one) => {
          this.over(one[list.member]);
          const rest = without(one, "formattedValue");
          return { ...rest, [list.member]: list.words(this.word()) };
        },
        (one) => {
          this.over(one["type"]);
          return { ...one, type: this.label() ?? "" };
        },
      );
      this.say(
        `google edits ${list.google} of ${person.id.slice(-3)}: ${JSON.stringify(held)} -> ${JSON.stringify(next)}`,
      );
      w.people.edit(person, { [list.google]: next });
      return;
    }
    if (random.chance(30)) {
      const name = `N${String((this.words += 1))} F${String(this.words)}`;
      this.say(`google names ${person.id.slice(-3)} ${name}`);
      w.people.edit(person, { names: [{ unstructuredName: name }] });
      return;
    }
    const { field, google, member } = random.pick(singles);
    const [first = {}, ...others] = person.fields[google] ?? [];
    this.over(first[member]);
    const value = this.word();
    this.say(`google sets ${field} of ${person.id.slice(-3)} to ${value}`);
    w.people.edit(person, {
      [google]: [{ ...first, [member]: value }, ...others],
    });
  }

  private rowIdOf(link: string): string | undefined {
    return this.w.rowsOf(link)[0]?.id;
  }

  private googleActs(): void {
    const { random, w } = this;
    const { people } = w;
    const act = random.below(100);
    const person = this.some(people.live);
    const label = this.some(this.labels);
    if (act < 50) {
      if (person !== undefined) this.editContact(person);
    } else if (act < 58) {
      const list = random.pick(lists);
      const made = people.add(
        {
          ...(random.chance(80) && {
            names: [
              {
                unstructuredName: random.chance(30)
                  ? "Same Name"
                  : `N${String((this.words += 1))}`,
              },
            ],
          }),
          [list.google]: random.many(3, () => this.raw(list)),
        },
        label !== undefined && random.chance(50) ? [label] : [],
      );
      this.say(
        `google makes ${made.id.slice(-3)} ${JSON.stringify(made.fields)} ${[...made.groups].join()}`,
      );
      if (made.groups.size > 1 && random.chance(40)) {
        this.say("  in that label alone");
        people.leave(made, people.group("myContacts"));
      }
    } else if (act < 70) {
      if (person === undefined || label === undefined) return;
      const on = !person.groups.has(label.id);
      if (!on && person.groups.size === 1) return;
      this.say(
        `google ${on ? "puts" : "takes"} ${person.id.slice(-3)} ${on ? "in" : "out of"} ${label.name}`,
      );
      if (on) people.join(person, label);
      else {
        people.join(person, people.group("myContacts"));
        people.leave(person, label);
      }
      const row = this.rowIdOf(person.id);
      const group = this.rowIdOf(label.id);
      if (row !== undefined && group !== undefined)
        this.note("google", row, group, on);
    } else if (act < 75) {
      if (person === undefined) return;
      const on = !person.groups.has("starred");
      this.say(`google ${on ? "stars" : "unstars"} ${person.id.slice(-3)}`);
      if (on) people.join(person, people.group("starred"));
      else people.leave(person, people.group("starred"));
      const row = this.rowIdOf(person.id);
      if (row !== undefined) this.note("google", row, "star", on);
    } else if (act < 80) {
      if (person === undefined || people.live.length < 6) return;
      this.say(`google bins ${person.id.slice(-3)}`);
      const inMarfa = new Set(
        wordsIn(w.marfa.rows.map((one) => one.properties)),
      );
      for (const word of wordsIn(person.fields))
        if (!inMarfa.has(word)) this.alive.delete(word);
      this.unread(this.rowIdOf(person.id));
      people.bin(person);
    } else if (act < 84) {
      const gone = this.some(
        [...people.people.values()].filter((one) => one.gone === "binned"),
      );
      if (gone === undefined) return;
      this.say(`google recovers ${gone.id.slice(-3)}`);
      // Another may have been made of the same row since.
      for (const word of wordsIn(gone.fields)) this.inSeveral.add(word);
      for (const id of [...gone.groups])
        if (!people.groups.has(id)) gone.groups.delete(id);
      gone.groups.add("myContacts");
      // It comes back without a label made again since.
      for (const key of [...this.joinedBefore.keys()])
        if (key.startsWith(this.rowIdOf(gone.id) ?? "?"))
          this.joinedBefore.delete(key);
      // Its row was made into another contact since.
      if (w.rowsOf(gone.id).length === 0) this.unseen.add(gone.id);
      people.recover(gone);
    } else if (act < 88) {
      const other = this.some(people.live.filter((one) => one !== person));
      if (person === undefined || other === undefined || people.live.length < 6)
        return;
      this.say(
        `google merges ${other.id.slice(-3)} into ${person.id.slice(-3)}`,
      );
      for (const word of wordsIn(other.fields)) this.inSeveral.add(word);
      for (const row of w.rowsOf(other.id))
        for (const word of wordsIn(row.properties)) this.inSeveral.add(word);
      const fields: Record<string, Form[]> = {};
      for (const { google } of lists)
        fields[google] = [
          ...(person.fields[google] ?? []),
          ...(other.fields[google] ?? []),
        ];
      for (const { google } of singles)
        if (google !== "organizations") {
          if (person.fields[google] === undefined)
            fields[google] = other.fields[google] ?? [];
          else {
            const inMarfa = new Set(
              wordsIn(w.marfa.rows.map((one) => one.properties)),
            );
            for (const word of wordsIn(other.fields[google]))
              if (!inMarfa.has(word)) this.alive.delete(word);
          }
        }
      const kept = new Set(wordsIn(w.marfa.rows.map((one) => one.properties)));
      for (const word of wordsIn(other.fields["genders"]))
        if (!kept.has(word)) this.alive.delete(word);
      people.edit(person, fields);
      const row = this.rowIdOf(person.id);
      for (const id of other.groups) {
        const group = id === "starred" ? "star" : this.rowIdOf(id);
        if (!person.groups.has(id) && row !== undefined && group !== undefined)
          this.note("google", row, group, true);
        people.join(person, people.group(id));
      }
      this.unread(this.rowIdOf(other.id));
      people.bin(other);
    } else if (act < 92) {
      this.say("google makes a label");
      people.addGroup(`G${String((this.words += 1))}`);
    } else if (act < 96) {
      if (label === undefined) return;
      const name = `G${String((this.words += 1))}`;
      this.say(`google renames ${label.name} to ${name}`);
      label.name = name;
    } else {
      if (label === undefined) return;
      this.say(`google deletes label ${label.name} and keeps its people`);
      for (const one of people.membersOf(label))
        people.join(one, people.group("myContacts"));
      this.unread(this.rowIdOf(label.id));
      people.dropGroup(label);
    }
  }

  // Google holds the pronouns in the entry of the gender, and none without it.
  private genderActs(): boolean {
    const { random, w } = this;
    if (this.also.genders !== true || !random.chance(35)) return false;
    const gender = random.pick(["female", "male", ""]) || undefined;
    if (random.chance(65)) {
      const row = this.inMarfa(this.personType, "active");
      if (row === undefined) return true;
      const theirs = this.contactOf(row)?.fields["genders"];
      if (random.chance(50)) {
        this.say(
          `marfa sets gender of ${row.id.slice(-3)} to ${String(gender)}`,
        );
        if (gender === undefined && row.properties["pronouns"] === undefined)
          this.over(theirs);
        w.marfa.edit(row.id, { gender: gender ?? null });
        return true;
      }
      this.over(row.properties["pronouns"]);
      this.over(theirs);
      const pronouns = random.chance(75) ? this.word() : null;
      this.say(
        `marfa sets pronouns of ${row.id.slice(-3)} to ${String(pronouns)}`,
      );
      w.marfa.edit(row.id, { pronouns });
      return true;
    }
    const person = this.some(w.people.live);
    if (person === undefined) return true;
    this.over(person.fields["genders"]);
    const pronouns = random.chance(50) ? this.word() : undefined;
    if (gender === undefined) this.over(pronouns);
    else if (pronouns !== undefined)
      this.over(w.rowsOf(person.id)[0]?.properties["pronouns"]);
    this.say(
      `google sets ${person.id.slice(-3)} to ${String(gender)} ${String(pronouns)}`,
    );
    w.people.edit(person, {
      genders:
        gender === undefined
          ? []
          : [{ value: gender, ...(pronouns && { addressMeAs: pronouns }) }],
    });
    return true;
  }

  act(): void {
    this.tick();
    if (this.genderActs()) return;
    if (this.random.chance(50)) this.marfaActs();
    else this.googleActs();
  }

  async run(faulty: boolean): Promise<void> {
    const { random, w } = this;
    const { people, marfa } = w;
    this.tick();
    people.behindMs = random.chance(30) ? random.below(10) * minute : 0;
    people.settling = random.chance(30) ? random.below(3) : 0;
    const at = new Map<number, Fault | "act" | "stop" | "stop after">();
    if (faulty)
      for (let more = random.below(3); more > 0; more -= 1)
        at.set(
          1 + random.below(random.chance(50) ? 12 : 40),
          random.pick([
            { kind: "lost" } as const,
            { kind: "garbled" } as const,
            { kind: "down" } as const,
            { kind: "throttled" } as const,
            "act" as const,
            "act" as const,
            "stop" as const,
            "stop after" as const,
          ]),
        );
    const reused = !this.killed && random.chance(50);
    this.say(
      `run${reused ? " (same process)" : ""}, feed ${String(people.behindMs / minute)} min behind`,
    );
    let calls = 0;
    this.killed = await new Promise<boolean>((done, fail) => {
      const step = (call: string, google: boolean): boolean => {
        this.noteBinned();
        const what = at.get((calls += 1));
        if (what === undefined) return false;
        if (what === "act") {
          // Its README names the one gap that Google leaves no way to close.
          if (/^DELETE .*contactGroups/.test(call)) return false;
          this.say(`  at ${call.slice(0, 90)}`);
          this.act();
          return false;
        }
        if (typeof what === "object") {
          if (google) {
            this.say(`  ${what.kind} at ${call.slice(0, 90)}`);
            people.arm(/./, what);
          }
          return false;
        }
        this.say(`  ${what} ${call.slice(0, 90)}`);
        if (google) {
          people.arm(
            /./,
            what === "stop" ? { kind: "hung" } : { kind: "hung", after: true },
          );
          setImmediate(done, true);
        } else done(true);
        return true;
      };
      people.onCall = (call) => void step(call, true);
      marfa.beforeAnswer = async ({ method, path }) => {
        if (path.includes("heartbeat")) return;
        if (step(`${method} ${path}`, false))
          await new Promise(() => undefined);
      };
      (reused ? w.again() : w.once()).then(() => {
        done(false);
      }, fail);
    });
    people.onCall = undefined;
    marfa.beforeAnswer = undefined;
    people.disarm();
    if (this.killed) marfa.holder = undefined;
    for (const line of Object.values(w.harness.problems()))
      this.say(`  says ${line.slice(0, 160)}`);
  }

  // Google may empty a label's people out of its Trash too, when the label goes.
  private noteBinned(): void {
    for (const one of this.w.people.people.values())
      if (one.gone === "binned") this.binned.add(one.id);
  }

  async settle(): Promise<void> {
    this.tick();
    this.say("settles");
    this.w.people.behindMs = 0;
    this.w.people.settling = 0;
    this.w.people.onCall = () => {
      this.noteBinned();
    };
    await this.w.settled();
    const setting = "google_contacts_confirm_archives";
    while (this.w.problems.includes(`${setting}=`)) {
      await this.w.once({ [setting]: this.w.confirmation(setting) });
      this.tick();
      await this.w.settled();
    }
    this.w.people.onCall = undefined;
    this.check();
    this.joinedSince.clear();
    this.remember();
  }

  private remember(): void {
    this.joinedBefore.clear();
    // Google goes on changing a contact whose trash was declined.
    const declined = this.rows.filter(
      (one) =>
        one.state === "trashed" && this.contactOf(one)?.gone === undefined,
    );
    for (const [key, on] of this.memberships())
      if (!declined.some(({ id }) => key.startsWith(id)))
        this.joinedBefore.set(key, on);
  }

  private memberships(): Map<string, boolean> {
    const found = new Map<string, boolean>();
    const people = this.rows.filter((one) => one.type === this.personType);
    const groups = this.rows.filter((one) => one.type === groupType);
    const held = new Set(
      this.w.marfa.edges.map((one) => `${one.from_id} ${one.to_id}`),
    );
    for (const person of people) {
      found.set(`${person.id} star`, this.w.starred(person));
      for (const group of groups)
        found.set(
          `${person.id} ${group.id}`,
          held.has(`${person.id} ${group.id}`),
        );
    }
    return found;
  }

  private check(): void {
    const { w } = this;
    const { people, marfa } = w;
    const wrong: string[] = [];
    const waits = "google-contacts-pronouns:";
    const problems = JSON.stringify(
      Object.entries(w.harness.problems()).filter(
        ([key]) => !key.startsWith(waits),
      ),
    );
    for (const [key, said] of Object.entries(w.harness.problems()))
      if (
        said.includes("so the next run reads it again") &&
        this.rows.some((one) => key.includes(one.id) && one.state === "active")
      )
        wrong.push(`no read ends ${key}`);
    const google = people.live.map((one) => one.fields);
    const held = new Set([
      ...wordsIn(google),
      ...wordsIn(marfa.rows.map((one) => one.properties)),
    ]);
    for (const word of this.alive)
      if (!held.has(word)) {
        wrong.push(`${word} is nowhere`);
        this.alive.delete(word);
      }
    for (const one of people.people.values())
      if (one.gone === "purged" && !this.binned.has(one.id))
        wrong.push(`${one.id} was deleted for good with its label`);

    const seen = new Map<string, string>();
    for (const { fields, id } of people.live) {
      const rest = without(fields, "names");
      const all = [
        ...lists.flatMap(({ google: field, member }) =>
          (rest[field] ?? []).map((one) => one[member]),
        ),
        rest["biographies"],
        rest["nicknames"],
      ].flatMap(wordsIn);
      for (const word of all) {
        if (this.inSeveral.has(word)) continue;
        const other = seen.get(word);
        if (other !== undefined)
          wrong.push(`${word} is twice in Google, in ${other} and ${id}`);
        seen.set(word, id);
      }
      const rows = w.rowsOf(id);
      if (rows.length === 0 && this.unseen.has(id)) continue;
      if (rows.length !== 1 && !problems.includes(id))
        wrong.push(`${String(rows.length)} rows hold ${id}`);
    }
    for (const row of this.rows) {
      const short = row.id.slice(-3);
      if (row.state !== "active" || problems.includes(row.id)) continue;
      if (row.type === groupType) {
        const label = people.groups.get(String(row.properties["group_id"]));
        if (label === undefined) wrong.push(`label ${short} is not in Google`);
        else if (label.name !== row.properties["title"])
          wrong.push(`label ${short} has two names`);
        continue;
      }
      const contact = this.contactOf(row);
      if (contact === undefined || contact.gone !== undefined) {
        wrong.push(`${short} is not in Google`);
        continue;
      }
      const shown = showContact(contact.fields);
      const isWaiting = w.problems.includes(waits + row.id);
      const isOnlyHere =
        shown["pronouns"] === null && row.properties["pronouns"] !== undefined;
      if (isWaiting !== isOnlyHere)
        wrong.push(`${short} waits: ${String(isWaiting)}`);
      for (const [field, value] of Object.entries(shown))
        if (
          field !== this.unmapped &&
          !(field === "pronouns" && isWaiting) &&
          canonical(value) !== canonical(row.properties[field])
        )
          wrong.push(
            `${field} of ${short}: Marfa ${canonical(row.properties[field])}, Google ${canonical(value)}`,
          );
      if (w.starred(row) !== contact.groups.has("starred"))
        wrong.push(`the star of ${short} differs`);
      for (const group of this.rows) {
        if (group.type !== groupType || group.state !== "active") continue;
        const inGoogle = contact.groups.has(
          String(group.properties["group_id"]),
        );
        const inMarfa = marfa.edges.some(
          (one) =>
            one.from_id === row.id &&
            one.to_id === group.id &&
            one.edge_type === inCollection,
        );
        if (inGoogle !== inMarfa)
          wrong.push(
            `${short} in label ${group.id.slice(-3)}: Marfa ${String(inMarfa)}, Google ${String(inGoogle)}`,
          );
      }
    }
    const now = this.memberships();
    for (const [key, last] of this.joinedSince) {
      const [person = "", group = ""] = key.split(" ");
      if (last.marfa !== undefined && last.google !== undefined) continue;
      const active = [person, group].every(
        (id) =>
          id === "star" ||
          this.rows.some((one) => one.id === id && one.state === "active"),
      );
      const on = last.marfa ?? last.google;
      if (active && now.get(key) !== on)
        wrong.push(
          `${person.slice(-3)} and ${group.slice(-4)}: ${String(on)} by a person, ${String(now.get(key))} now`,
        );
    }
    for (const [key, on] of this.joinedBefore)
      if (!this.joinedSince.has(key) && on && now.get(key) === false)
        wrong.push(`${key} was dropped by nobody`);
    if (wrong.length > 0) throw new Error(wrong.join("\n"));
  }

  async whole(): Promise<void> {
    const { people } = this.w;
    const labels = [people.addGroup("G-a"), people.addGroup("G-b")];
    for (let at = 0; at < 8; at += 1)
      people.add(
        {
          names: [{ unstructuredName: `N-${String(at)}` }],
          ...Object.fromEntries(
            lists
              .filter(() => this.random.chance(50))
              .map((list) => [
                list.google,
                this.random.many(3, () => this.raw(list)),
              ]),
          ),
        },
        labels.filter(() => this.random.chance(40)),
      );
    for (const one of people.live)
      this.say(
        `at first ${one.id.slice(-3)} ${JSON.stringify(one.fields)} ${[...one.groups].join()}`,
      );
    await this.w.once();
    this.remember();
    for (let epoch = 0; epoch < 4; epoch += 1) {
      for (let runs = 1 + this.random.below(4); runs > 0; runs -= 1) {
        for (let acts = this.random.below(6); acts > 0; acts -= 1) this.act();
        await this.run(true);
      }
      for (let acts = this.random.below(3); acts > 0; acts -= 1) this.act();
      await this.settle();
    }
  }
}

const one = process.env["SEED"];
const from = Number(process.env["FROM"] ?? 1);
const seeds =
  one === undefined
    ? Array.from(
        { length: Number(process.env["SEEDS"] ?? 25) },
        (_, at) => from + at,
      )
    : [Number(one)];

const variants: readonly Also[] = [
  {},
  { unmapped: "phones" },
  { genders: true },
];

test.concurrent.each(
  variants.flatMap((also) => seeds.map((seed) => ({ seed, also }))),
)(
  "nothing a person entered is lost or doubled, seed $seed $also",
  async ({ seed, also }) => {
    const world = await World.open();
    const trial = new Trial(world, seed, also);
    try {
      await trial.whole();
    } catch (error) {
      expect.fail(
        `seed ${String(seed)}: ${error instanceof Error ? error.message : String(error)}\n\n${one === undefined ? trial.said.slice(-25).join("\n") : trial.said.join("\n")}`,
      );
    } finally {
      await world.close();
    }
  },
);
