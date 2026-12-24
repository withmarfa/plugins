import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { bundleProof } from "./bundle-proof.js";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  create,
  edit,
  hostMintedKey,
  item,
  purge,
  registration,
  restore,
  setTags,
  tagsOf,
  trash,
  type Item,
} from "./connector.js";
import {
  kept,
  PeopleStub,
  type Form,
  type StubGroup,
  type StubPerson,
} from "./google-contacts-stub.js";
import {
  clientId,
  clientSecret,
  GoogleProvider,
  signInToGoogle,
} from "./google-provider.js";
import { managerKeyAt, setSettings } from "./host.js";
import type { ProofServer } from "./server.js";

const plugin = "google-contacts";
const personType = "google.contacts.person";
const groupType = "google.contacts.group";
const source = resolve(
  import.meta.dirname,
  "../../proof/google-contacts-connector.ts",
);
const day = 86_400_000;

const named = (name: string): Record<string, Form[]> => ({
  names: [{ unstructuredName: name }],
});
const addresses = (...names: string[]): Form[] =>
  names.map((one) => ({ value: `${one}@example.com` }));

export async function proveGoogleContacts(
  marfa: MarfaClient,
  url: string,
  armFault: ProofServer["armFault"],
): Promise<void> {
  // Google's own clock, moved on to expire a token.
  let skew = 0;
  const google = await new PeopleStub(() => Date.now() + skew).start();
  const provider = new GoogleProvider([
    "https://www.googleapis.com/auth/contacts",
  ]);
  google.other = (path, body) => provider.answer(path, body);
  const directory = await mkdtemp(join(tmpdir(), "proof-google-contacts-"));
  const owner = createClient({ baseUrl: url, credential: managerKeyAt(url) });
  try {
    await armFault("sign-in-provider", google.url);
    const key = await hostMintedKey(url, plugin);
    await setSettings(url, plugin, {
      google_client_id: clientId,
      google_client_secret: clientSecret,
    });
    await signInToGoogle(url, plugin, "proof-code");
    const entry = join(directory, "google-contacts.connector.mjs");
    await bundleProof(source, entry);
    const connector = new ConnectorUnderProof(
      plugin,
      url,
      key.key,
      { PROOF_GOOGLE_URL: google.url },
      entry,
      false,
    );
    const run = async (code = 0): Promise<void> => {
      const ran = await connector.once();
      assert.equal(ran.code, code, ran.output);
    };
    const problems = async (): Promise<string> =>
      Object.entries((await registration(owner, key.id)).problems)
        .map(([name, said]) => `${name}: ${said}`)
        .join("\n");
    const confirm = async (value: string | null): Promise<void> => {
      const set = await owner.PATCH("/plugins/{name}/connector/settings", {
        params: { path: { name: plugin } },
        body: { google_contacts_confirm_deletes: value },
      });
      assert.ok(set.data, JSON.stringify(set.error));
    };

    const only = <T>(found: readonly T[], what: string): T => {
      assert.equal(found.length, 1, what);
      return found[0] as T;
    };
    const note = (person: StubPerson): unknown =>
      person.fields["biographies"]?.[0]?.["value"];

    const rows = async (type: string): Promise<Item[]> => {
      const { data, error } = await marfa.GET("/items", {
        params: { query: { type, state: "any", limit: 200 } },
      });
      assert.ok(data, JSON.stringify(error));
      return data.data.map((row) => ("item" in row ? row.item : row));
    };
    const rowOf = async (of: StubPerson | StubGroup): Promise<Item> => {
      const person = "fields" in of;
      const found = (await rows(person ? personType : groupType)).filter(
        (row) => row.properties[person ? "contact_id" : "group_id"] === of.id,
      );
      return only(found, `the rows of ${of.id}`);
    };
    const stateOf = async (row: Item): Promise<string | undefined> =>
      [...(await rows(personType)), ...(await rows(groupType))].find(
        (one) => one.id === row.id,
      )?.state;
    const edgesOf = async (row: Item) => {
      const { data, error } = await marfa.GET("/items/{id}/edges", {
        params: { path: { id: row.id }, query: { edge_type: "in-collection" } },
      });
      assert.ok(data, JSON.stringify(error));
      return data.data;
    };
    /** The titles of the labels a contact's row is in. */
    const labelsOf = async (row: Item): Promise<string[]> => {
      const all = await rows(groupType);
      return (await edgesOf(row))
        .map(
          (edge) =>
            all.find((one) => one.id === edge.to_id)?.properties["title"],
        )
        .map(String)
        .sort();
    };
    const connect = async (from: Item, to: Item): Promise<void> => {
      const { error, response } = await marfa.POST("/edges", {
        body: { from_id: from.id, to_id: to.id, edge_type: "in-collection" },
      });
      assert.ok(response.ok, JSON.stringify(error));
    };
    const disconnect = async (from: Item, to: Item): Promise<void> => {
      for (const edge of await edgesOf(from)) {
        if (edge.to_id !== to.id) continue;
        const { error, response } = await marfa.DELETE("/edges/{id}", {
          params: { path: { id: edge.id } },
        });
        assert.ok(response.ok, JSON.stringify(error));
      }
    };
    const star = async (row: Item, on: boolean): Promise<void> =>
      setTags(marfa, row.id, on ? ["favorite"] : []);
    const starred = async (row: Item): Promise<boolean> =>
      (await tagsOf(marfa, row.id)).includes("favorite");

    const labelsIn = (person: StubPerson): string[] =>
      [...person.groups]
        .filter((id) => !["myContacts", "starred"].includes(id))
        .map((id) => google.group(id).name)
        .sort();
    const called = (name: string): StubPerson[] =>
      google.live.filter(
        (one) => one.fields["names"]?.[0]?.["displayName"] === name,
      );
    /** The contact in Google that a row is linked to, which may be a new one. */
    const linked = async (row: Item): Promise<StubPerson> => {
      const id = (await item(marfa, row.id)).properties["contact_id"];
      const found = google.live.find((one) => one.id === id);
      assert.ok(found, `Google holds no contact ${String(id)}`);
      return found;
    };
    const creates = (): number =>
      google.calls.filter((call) => /^POST .*:createContact/.test(call)).length;
    const sent = (): number =>
      google.calls.filter((call) => !call.startsWith("GET ")).length;
    const picture = async (): Promise<string[]> =>
      [...(await rows(groupType)), ...(await rows(personType))].map(
        ({ id, version, state }) => `${id} ${String(version)} ${state}`,
      );
    /** Runs until a run changes nothing on either side: one writes, the next reads what it wrote. */
    const settled = async (): Promise<void> => {
      await run();
      await run();
      const before = [await picture(), sent()];
      await run();
      assert.deepEqual([await picture(), sent()], before);
    };
    const pick = (row: Item, ...keys: string[]): unknown[] =>
      keys.map((one) => row.properties[one]);

    const home = {
      streetAddress: "1 Lane",
      extendedAddress: "Flat 2",
      city: "London",
      region: "Greater London",
      postalCode: "N1",
      country: "United Kingdom",
      type: "home",
    };
    const climbing = google.addGroup("Climbing");
    const club = google.addGroup("Book club");
    const ada = google.add(
      {
        names: [
          {
            honorificPrefix: "Lady",
            givenName: "Ada",
            middleName: "Augusta",
            familyName: "King",
            honorificSuffix: "Esq",
            phoneticGivenName: "Ayda",
          },
        ],
        nicknames: [{ value: "Enchantress" }],
        organizations: [
          {
            name: "Analytical Society",
            title: "Analyst",
            department: "Engines",
          },
          { name: "Royal Society", title: "Fellow", type: "school" },
        ],
        emailAddresses: [
          { value: "ada@example.com", type: "home" },
          { value: "ada@work.example.com", type: "work" },
        ],
        phoneNumbers: [{ value: "+44 20 7946 0000", type: "workFax" }],
        addresses: [home],
        birthdays: [{ date: { year: 1815, month: 12, day: 10 } }],
        events: [
          { date: { year: 1835, month: 7, day: 8 }, type: "anniversary" },
        ],
        urls: [{ value: "ada.example.com", type: "homePage" }],
        relations: [{ person: "Charles", type: "friend" }],
        userDefined: [{ key: "Likes", value: "Tea" }],
        biographies: [{ value: "Met in Turin" }],
        genders: [{ value: "female", addressMeAs: "she/her" }],
        imClients: [{ username: "ada", protocol: "jabber" }],
        clientData: [{ key: "another-app", value: "1" }],
      },
      [climbing, google.group("starred")],
    );
    const nameless = google.add({
      emailAddresses: [{ value: "no.name@example.com" }],
    });
    const blank = google.add({ emailAddresses: addresses("blank") });
    const grace = google.add({
      ...named("Grace"),
      emailAddresses: [
        { value: "grace@example.com" },
        { value: "not an address" },
      ],
    });
    const plain = google.add(named("Plain"));
    const both = google.add({
      ...named("Both"),
      emailAddresses: addresses("a", "b", "c", "d"),
    });
    const alone = google.add(named("Alone"), [club]);
    google.leave(alone, google.group("myContacts"));
    const listed = google.add(named("Listed"), [club]);
    const fillers = Array.from({ length: 24 }, (_, at) =>
      google.add(named(`Person ${String(at)}`)),
    );

    await check(
      "google-contacts: the first sync reads every contact and label, one with every field, one starred, one with no name, and the runs after change nothing on either side",
      async () => {
        await run();
        const row = await rowOf(ada);
        assert.deepEqual(
          pick(
            row,
            "name",
            "prefix",
            "given_name",
            "middle_name",
            "family_name",
            "suffix",
            "phonetic_given_name",
            "nickname",
            "organization",
            "job_title",
            "department",
            "birthday",
            "gender",
            "pronouns",
            "notes",
          ),
          [
            "Lady Ada Augusta King Esq",
            "Lady",
            "Ada",
            "Augusta",
            "King",
            "Esq",
            "Ayda",
            "Enchantress",
            "Analytical Society",
            "Analyst",
            "Engines",
            "1815-12-10",
            "female",
            "she/her",
            "Met in Turin",
          ],
        );
        assert.deepEqual(
          pick(
            row,
            "emails",
            "phones",
            "websites",
            "relations",
            "custom_fields",
            "dates",
            "other_organizations",
          ),
          [
            [
              { value: "ada@example.com", label: "home" },
              { value: "ada@work.example.com", label: "work" },
            ],
            [{ value: "+44 20 7946 0000", label: "work fax" }],
            [{ value: "ada.example.com", label: "home page" }],
            [{ name: "Charles", label: "friend" }],
            [{ label: "Likes", value: "Tea" }],
            [{ label: "anniversary", date: "1835-07-08" }],
            [{ name: "Royal Society", job_title: "Fellow", label: "school" }],
          ],
        );
        assert.deepEqual((row.properties["addresses"] as Form[])[0], {
          label: "home",
          street_address: "1 Lane\nFlat 2",
          locality: "London",
          region: "Greater London",
          postal_code: "N1",
          country: "United Kingdom",
        });
        assert.deepEqual(row.properties["original_values"], {
          addresses: [home],
          imClients: [{ username: "ada", protocol: "jabber" }],
          clientData: [{ key: "another-app", value: "1" }],
        });
        assert.deepEqual(await labelsOf(row), ["Climbing"]);
        assert.equal(await starred(row), true);
        assert.equal(await starred(await rowOf(plain)), false);
        assert.equal(
          (await rowOf(nameless)).properties["name"],
          "no.name@example.com",
        );
        assert.deepEqual(
          (await rows(groupType)).map((one) => one.properties["title"]).sort(),
          ["Book club", "Climbing"],
        );
        assert.equal((await rows(personType)).length, google.live.length);
        assert.equal(await problems(), "");
        await settled();
        assert.equal(sent(), 0);
        return `${String(google.live.length)} contacts and 2 labels, and the runs after changed nothing on either side`;
      },
    );

    await check(
      "google-contacts: each kind of change made in Google reaches Marfa",
      async () => {
        google.edit(plain, { biographies: [{ value: "Climber" }] });
        google.edit(nameless, named("Found a name"));
        google.join(plain, climbing);
        google.leave(ada, climbing);
        google.join(plain, google.group("starred"));
        google.leave(ada, google.group("starred"));
        climbing.name = "Climbing 2031";
        const made = google.add(named("Made in Google"), [club]);
        const gone = google.add(named("Gone in Google"));
        await run();
        google.bin(gone);
        await run();
        assert.deepEqual(pick(await rowOf(plain), "notes"), ["Climber"]);
        assert.deepEqual(pick(await rowOf(nameless), "name"), ["Found a name"]);
        assert.deepEqual(await labelsOf(await rowOf(plain)), ["Climbing 2031"]);
        assert.deepEqual(await labelsOf(await rowOf(ada)), []);
        assert.deepEqual(await labelsOf(await rowOf(made)), ["Book club"]);
        assert.deepEqual(
          [await starred(await rowOf(plain)), await starred(await rowOf(ada))],
          [true, false],
        );
        assert.equal((await rowOf(gone)).state, "archived");
        assert.equal(
          (await rowOf(climbing)).properties["title"],
          "Climbing 2031",
        );
        await settled();
        assert.equal(sent(), 0);
        return "an edit, a list edit, a name given, a label joined and left, a star and its removal, a label renamed, a contact made and a contact deleted";
      },
    );

    await check(
      "google-contacts: each kind of change made in Marfa reaches Google once",
      async () => {
        const plainRow = await rowOf(plain);
        await edit(marfa, plainRow, { name: "Grace Hopper" });
        await edit(marfa, await rowOf(ada), {
          job_title: "Countess",
          notes: "Met in Turin, twice",
        });
        await edit(marfa, await rowOf(blank), { notes: "No name" });
        await connect(await rowOf(ada), await rowOf(club));
        await disconnect(plainRow, await rowOf(climbing));
        await star(plainRow, false);
        await star(await rowOf(listed), true);
        await edit(marfa, await rowOf(climbing), { title: "Climbing" });
        const garden = await create(marfa, groupType, { title: "Garden" });
        const fresh = await create(marfa, personType, {
          name: "Made in Marfa",
          emails: [{ value: "fresh@example.com", label: "home" }],
        });
        await connect(fresh, garden);
        await star(fresh, true);
        await settled();
        assert.deepEqual(
          [
            plain.fields["names"]?.[0]?.["displayName"],
            plain.fields["names"]?.[0]?.["familyName"],
          ],
          ["Grace Hopper", "Hopper"],
        );
        assert.deepEqual(
          [
            ada.fields["organizations"]?.[0]?.["title"],
            ada.fields["biographies"],
          ],
          ["Countess", [{ value: "Met in Turin, twice" }]],
        );
        assert.deepEqual(
          [blank.fields["names"], blank.fields["biographies"]],
          [undefined, [{ value: "No name" }]],
        );
        assert.deepEqual([labelsIn(ada), labelsIn(plain)], [["Book club"], []]);
        assert.equal(climbing.name, "Climbing");
        assert.deepEqual(
          [plain.groups.has("starred"), listed.groups.has("starred")],
          [false, true],
        );
        const made = only(called("Made in Marfa"), "Made in Marfa");
        assert.deepEqual(
          [labelsIn(made), made.groups.has("starred")],
          [["Garden"], true],
        );
        assert.equal(creates(), 1);
        assert.equal(await problems(), "");
        return "a name, an edit, a note on a contact with no name, a label joined and left, a star set and cleared, a label renamed, and a label and a starred contact in it made";
      },
    );

    await check(
      "google-contacts: a list changed on both sides keeps what each side added and removed",
      async () => {
        const row = await rowOf(both);
        await edit(marfa, row, { emails: addresses("a", "c", "d", "mine") });
        google.edit(both, {
          emailAddresses: addresses("a", "b", "d", "theirs"),
        });
        await settled();
        const wanted = addresses("a", "d", "mine", "theirs").map(
          (one) => one["value"],
        );
        const held = (both.fields["emailAddresses"] ?? []).map(
          (one) => one["value"],
        );
        assert.deepEqual([...held].sort(), [...wanted].sort());
        assert.deepEqual(
          ((await rowOf(both)).properties["emails"] as Form[]).map(
            (one) => one["value"],
          ),
          held,
        );
        assert.equal(await problems(), "");
        return "a and d stayed, mine and theirs were added, and b and c were taken out, on both sides";
      },
    );

    await check(
      "google-contacts: an email Marfa refuses stays in Google through an edit of the list beside it",
      async () => {
        const shown = await rowOf(grace);
        assert.deepEqual(pick(shown, "emails"), [
          [{ value: "grace@example.com" }],
        ]);
        assert.deepEqual(
          (shown.properties["original_values"] as Form)["emailAddresses"],
          grace.fields["emailAddresses"],
        );
        await edit(marfa, shown, {
          emails: [
            { value: "grace@example.com" },
            { value: "more@example.com" },
          ],
        });
        await settled();
        assert.deepEqual(
          (grace.fields["emailAddresses"] ?? [])
            .map((one) => one["value"])
            .sort(),
          ["grace@example.com", "more@example.com", "not an address"],
        );
        assert.equal(await problems(), "");
        return "the entry Google holds that Marfa shows in no field was still there after the list beside it was edited";
      },
    );

    await check(
      "google-contacts: a contact edited and put in Marfa's bin before a run is deleted in Google, and a restore makes it again whole, with the edit, in its labels and starred",
      async () => {
        const row = await rowOf(ada);
        google.join(ada, climbing);
        google.join(ada, google.group("starred"));
        await run();
        await settled();
        const held = structuredClone(ada.fields);
        const groups = [...ada.groups].sort();
        const { phones } = (await rowOf(ada)).properties;
        const added = { value: "+44 20 7946 0999", label: "home" };
        await edit(marfa, await rowOf(ada), {
          phones: [...(phones as unknown[]), added],
        });
        await trash(marfa, row.id);
        await settled();
        assert.equal(ada.gone, "binned");
        assert.equal(await stateOf(row), "trashed");
        await restore(marfa, row.id);
        await settled();
        const again = await linked(row);
        assert.notEqual(again, ada);
        assert.deepEqual(
          {
            ...again.fields,
            clientData: again.fields["clientData"]?.slice(0, 1),
          },
          kept({
            ...held,
            phoneNumbers: [
              ...(held["phoneNumbers"] ?? []),
              { value: added.value, type: added.label },
            ],
          }),
        );
        assert.deepEqual([...again.groups].sort(), groups);
        assert.equal(await stateOf(row), "active");
        assert.equal(google.live.filter((one) => one === again).length, 1);
        assert.equal(await problems(), "");
        return `a new contact with the same ${String(Object.keys(held).length)} kinds of detail, in its label and starred, linked to the same row`;
      },
    );

    await check(
      "google-contacts: a label in Marfa's bin is deleted in Google and takes no one with it, and a restore brings it back with its people, archived ones too",
      async () => {
        const row = await rowOf(club);
        const people = [alone, listed];
        const before = people.map((one) => one.groups.has(club.id));
        assert.deepEqual(before, [true, true]);
        const put = await rowOf(listed);
        const move = async (state: "active" | "archived"): Promise<void> => {
          const { error, response } = await marfa.POST(
            "/items/{id}/transition",
            { params: { path: { id: put.id } }, body: { state } },
          );
          assert.ok(response.ok, JSON.stringify(error));
        };
        await move("archived");
        await trash(marfa, row.id);
        await settled();
        assert.equal(google.groups.has(club.id), false);
        assert.deepEqual(
          people.map((one) => one.gone),
          [undefined, undefined],
        );
        assert.equal(alone.groups.has("myContacts"), true);
        await restore(marfa, row.id);
        await settled();
        const back = only(
          [...google.groups.values()].filter((one) => one.name === "Book club"),
          "Book club",
        );
        assert.deepEqual(
          people.map((one) => one.groups.has(back.id)),
          [true, true],
        );
        assert.equal(await stateOf(row), "active");
        assert.deepEqual(await labelsOf(await rowOf(alone)), ["Book club"]);
        assert.equal(await stateOf(put), "archived");
        await move("active");
        assert.equal(await problems(), "");
        return "the contact in no other label stayed, and the label came back with it and the archived one beside it";
      },
    );

    await check(
      "google-contacts: a label takes the name of one binned before it and purged after it, in one run",
      async () => {
        const old = google.addGroup("Allotment");
        const plot = google.addGroup("Plot");
        await settled();
        const binned = await rowOf(old);
        await trash(marfa, binned.id);
        await edit(marfa, await rowOf(plot), { title: "Allotment" });
        await purge(marfa, binned.id);
        await run();
        assert.equal(google.groups.has(old.id), false);
        assert.equal(google.group(plot.id).name, "Allotment");
        assert.doesNotMatch(await problems(), /change-refused/);
        await settled();
        assert.equal(await problems(), "");
        return "Google deleted the one before it renamed the other";
      },
    );

    await check(
      "google-contacts: a create whose answer is lost is made once",
      async () => {
        const row = await create(marfa, personType, {
          name: "Answer lost",
          notes: "Mine",
        });
        const before = creates();
        google.arm(/^POST .*:createContact$/, { kind: "lost" });
        await connector.once();
        await settled();
        const found = called("Answer lost");
        assert.equal(found.length, 1);
        assert.equal((await linked(row)).id, found[0]?.id);
        assert.equal(creates() - before, 1);
        return "one contact in Google, held by the row it was made from";
      },
    );

    await check(
      "google-contacts: a sync token Google calls expired leads to a read of every contact, and nothing Google still holds is archived",
      async () => {
        const hidden = [listed, grace];
        const dropped = google.add(named("Dropped"));
        await run();
        google.hidden = new Set([...hidden.map((one) => one.id), climbing.id]);
        google.bin(dropped);
        skew = 8 * day;
        google.calls.length = 0;
        await run();
        skew = 0;
        const reads = google.calls.filter((call) =>
          call.includes("/connections?"),
        );
        assert.deepEqual(
          reads.slice(0, 2).map((call) => call.includes("syncToken")),
          [true, false],
          reads.join("\n"),
        );
        google.hidden = new Set();
        const states = await Promise.all(
          [...hidden, climbing, dropped].map(
            async (one) => (await rowOf(one)).state,
          ),
        );
        assert.deepEqual(states, ["active", "active", "active", "archived"]);
        await settled();
        assert.equal(await problems(), "");
        return "two contacts and a label that Google left out of its lists stayed, and the one it deleted was archived";
      },
    );

    await check(
      "google-contacts: once access is removed the connector stops with exit 4, archives nothing and asks for a sign-in, and after it the edit that waited goes",
      async () => {
        const away = google.add(named("Away"));
        await run();
        await provider.end();
        const before = await picture();
        await run(4);
        assert.match(await problems(), /google:reconnect: /);
        assert.deepEqual(await picture(), before);
        google.bin(away);
        await edit(marfa, await rowOf(plain), { notes: "Waiting in Marfa" });
        await run(4);
        assert.equal((await rowOf(away)).state, "active");
        assert.equal(note(plain), "Climber");
        provider.ended = false;
        await signInToGoogle(url, plugin, "proof-code-2");
        await settled();
        assert.equal(note(plain), "Waiting in Marfa");
        assert.equal((await rowOf(away)).state, "archived");
        assert.equal(await problems(), "");
        return "nothing archived while away, then the edit went and the deleted contact was archived";
      },
    );

    await check(
      "google-contacts: a large batch of contacts put in Marfa's bin waits in Google until its owner confirms it, then goes",
      async () => {
        const batch = fillers.slice(0, 22);
        for (const one of batch) await trash(marfa, (await rowOf(one)).id);
        await edit(marfa, await rowOf(plain), {
          notes: "Sent while they wait",
        });
        await run(1);
        await run(1);
        assert.equal(batch.filter((one) => one.gone === undefined).length, 22);
        assert.equal(note(plain), "Waiting in Marfa");
        const said = await problems();
        const value = /google_contacts_confirm_deletes=([^\s`]+)/.exec(
          said,
        )?.[1];
        assert.ok(value, said);
        await confirm(value);
        await run();
        await confirm(null);
        await settled();
        assert.equal(batch.filter((one) => one.gone === "binned").length, 22);
        assert.equal(note(plain), "Sent while they wait");
        assert.equal(
          fillers.slice(22).filter((one) => one.gone === undefined).length,
          2,
        );
        assert.equal(await problems(), "");
        return `22 of ${String(google.live.length + 22)} contacts waited two runs as ${value}, then went`;
      },
    );
  } finally {
    await google.stop();
    await rm(directory, { recursive: true, force: true });
  }
}
