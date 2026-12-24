import { expect, test } from "vitest";
import { named, World } from "./world.js";

const reads = /^GET|\/(heartbeat|lookup|normalize|bulk-get|access-token)$/;

/** Everything the connector writes, in one run: what each side should hold after. */
async function busy(): Promise<{ w: World; held: () => unknown }> {
  const w = await World.open();
  const { people } = w;
  const club = people.addGroup("Club");
  const other = people.addGroup("Other");
  const back = people.addGroup("Back");
  const ada = people.add(named("Ada"), [club]);
  const bea = people.add({
    ...named("Bea"),
    emailAddresses: [{ value: "bea@example.com", displayName: "Hidden" }],
  });
  people.leave(ada, people.group("myContacts"));
  const grace = people.add(named("Grace"), [back]);
  const gone = people.add(named("Gone"), [other]);
  const leaving = people.add(named("Leaving"), [other]);
  for (let at = 0; at < 3; at += 1) people.add(named(`Other ${String(at)}`));
  await w.once();
  w.soon();
  w.marfa.trash(w.row(gone).id);
  const binned = w.row(back).id;
  w.marfa.trash(binned);
  await w.settled();

  w.marfa.restore(w.row(gone).id);
  w.marfa.restore(binned);
  w.marfa.trash(w.row(leaving).id);
  w.marfa.trash(w.row(club).id);
  w.marfa.edit(w.row(bea).id, {
    emails: [{ value: "bea@example.com" }, { value: "b2@example.com" }],
  });
  w.into(w.row(bea), w.row(other));
  w.star(w.row(grace));
  w.marfa.edit(w.row(other).id, { title: "Renamed" });
  w.into(w.make({ name: "New" }), w.row(other));

  const held = () => ({
    google: people.live
      .map(({ fields, groups }) =>
        JSON.stringify([
          fields["names"]?.[0]?.["displayName"],
          [...groups].map((id) => people.group(id).name).sort(),
          fields["emailAddresses"],
        ]),
      )
      .sort(),
    marfa: w.marfa.rows
      .filter((one) => one.state !== "trashed")
      .map((one) =>
        JSON.stringify([
          one.properties["name"] ?? one.properties["title"],
          w.groupsOf(one),
          one.properties["emails"],
          w.starred(one),
        ]),
      )
      .sort(),
  });
  return { w, held };
}

test("a stop before any write to Google or Marfa ends in the same place", async () => {
  const whole = await busy();
  await whole.w.settled();
  const expected = whole.held();
  expect(whole.w.harness.problems()).toEqual({});
  await whole.w.close();
  expect(expected).toMatchInlineSnapshot(`
    {
      "google": [
        "["Ada",["myContacts"],null]",
        "["Bea",["Renamed","myContacts"],[{"value":"bea@example.com","displayName":"Hidden"},{"value":"b2@example.com"}]]",
        "["Gone",["Renamed","myContacts"],null]",
        "["Grace",["Back","myContacts","starred"],null]",
        "["New",["Renamed","myContacts"],null]",
        "["Other 0",["myContacts"],null]",
        "["Other 1",["myContacts"],null]",
        "["Other 2",["myContacts"],null]",
      ],
      "marfa": [
        "["Ada",["Club"],null,false]",
        "["Back",[],null,false]",
        "["Bea",["Renamed"],[{"value":"bea@example.com"},{"value":"b2@example.com"}],false]",
        "["Gone",["Renamed"],null,false]",
        "["Grace",["Back"],null,true]",
        "["New",["Renamed"],null,false]",
        "["Other 0",[],null,false]",
        "["Other 1",[],null,false]",
        "["Other 2",[],null,false]",
        "["Renamed",[],null,false]",
      ],
    }
  `);

  for (let stop = 1; ; stop += 1) {
    const { w, held } = await busy();
    let killed: string | undefined;
    let writes = 0;
    const last = (call: string) => {
      if (reads.test(call) || (writes += 1) !== stop) return false;
      killed = call;
      return true;
    };
    await w.killedWhen(last);
    w.soon();
    await w.settled();
    expect(held(), killed).toEqual(expected);
    expect(w.harness.problems(), killed).toEqual({});
    await w.close();
    if (killed === undefined) break;
  }
  // The scenario runs again for each write it makes, which can pass the default
  // limit on a busy runner.
}, 120_000);
