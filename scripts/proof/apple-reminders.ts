import type { MarfaClient } from "@withmarfa/client";
import { AppleBridgeStub, stubKey } from "./apple-bridge-stub.js";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  create,
  edit,
  hostMintedKey,
  moved,
  restore,
  rowsOf,
  setTags,
  tagsOf,
  trash,
  type Item,
} from "./connector.js";

const reminderType = "apple.reminders.reminder";
const listType = "apple.reminders.list";
const source = "apple-reminders";

export async function proveAppleReminders(
  marfa: MarfaClient,
  url: string,
): Promise<void> {
  const bridge = await new AppleBridgeStub().start();
  try {
    const { key } = await hostMintedKey(url, "apple-reminders");
    const runner = new ConnectorUnderProof("apple-reminders", url, key, {
      apple_bridge_key: stubKey,
      MARFA_APPLE_BRIDGE_PORT: bridge.port,
    });
    const once = async (): Promise<void> => {
      const { code, output } = await runner.once();
      if (code !== 0)
        throw new Error(`the run exited ${String(code)}: ${output}`);
    };
    const reminders = (): Promise<Map<string, Item>> =>
      rowsOf(marfa, reminderType, source);
    const lists = (): Promise<Map<string, Item>> =>
      rowsOf(marfa, listType, source);
    const must = <T>(value: T | undefined, what: string): T => {
      if (value === undefined) throw new Error(`no ${what}`);
      return value;
    };
    const targets = async (from: Item, type: string): Promise<string[]> => {
      const { data, error } = await marfa.GET("/items/{id}/edges", {
        params: { path: { id: from.id }, query: { edge_type: type } },
      });
      if (data === undefined)
        throw new Error(`the edges were refused: ${JSON.stringify(error)}`);
      return data.data
        .filter((edge) => edge.from_id === from.id)
        .map((edge) => edge.to_id);
    };
    const connect = async (
      from: Item,
      to: Item,
      type: string,
    ): Promise<void> => {
      const { error, response } = await marfa.POST("/edges", {
        body: { from_id: from.id, to_id: to.id, edge_type: type },
      });
      if (!response.ok)
        throw new Error(`the edge was refused: ${JSON.stringify(error)}`);
    };

    bridge.account("iCloud");
    const inbox = bridge.list("Reminders");
    const errands = bridge.list("Errands", { sectionNames: ["This week"] });
    const family = bridge.list("Family", { shared: true });
    const parcel = bridge.reminder("Collect the parcel", errands, {
      notes: "Bring the card",
      due: { date: "2031-03-14", time: "09:30", timeZone: "Europe/London" },
      priority: 1,
      tags: ["errand"],
      flagged: true,
      section: errands.sections[0]?.id ?? null,
    });
    const card = bridge.reminder("Find the card", errands, {
      parent: parcel.id,
      due: { date: "2031-03-13", time: null, timeZone: null },
    });
    const call = bridge.reminder("Call", inbox, {
      due: { date: "2031-03-15", time: "18:00", timeZone: null },
    });
    const milk = bridge.reminder("Milk", family);
    const plants = bridge.reminder("Water the plants", inbox, {
      repeat: [{ frequency: 0, interval: 1 }],
      due: { date: "2031-03-14", time: null, timeZone: null },
    });
    for (let at = 0; at < 20; at += 1)
      bridge.reminder(`Reminder ${String(at)}`, inbox);

    await check(
      "apple-reminders: the first run reads every list and reminder, the shared list's marked read only, with the three date forms, tags, the flag, the list and the parent",
      async () => {
        await once();
        const rows = await reminders();
        const listRows = await lists();
        const row = must(rows.get(`reminder:${parcel.id}`), "the parcel");
        const sub = must(rows.get(`reminder:${card.id}`), "the card");
        const floating = must(rows.get(`reminder:${call.id}`), "the call");
        const shared = must(rows.get(`reminder:${milk.id}`), "the milk");
        const errandsRow = must(listRows.get(`list:${errands.id}`), "Errands");
        const problems: string[] = [];
        const expect = (what: string, got: unknown, want: unknown): void => {
          if (JSON.stringify(got) !== JSON.stringify(want))
            problems.push(
              `${what} is ${JSON.stringify(got)}, not ${JSON.stringify(want)}`,
            );
        };
        expect(
          "the timed due",
          [row.properties["due_at"], row.properties["timezone"]],
          ["2031-03-14T09:30:00.000Z", "Europe/London"],
        );
        expect(
          "the all-day due",
          [sub.properties["due_at"], sub.properties["precision"]],
          ["2031-03-13", "day"],
        );
        expect(
          "the floating due",
          [floating.properties["due_at"], floating.properties["timezone"]],
          ["2031-03-15T18:00:00.000Z", "Europe/London"],
        );
        expect("the section", row.properties["section"], "This week");
        expect(
          "the shared reminder's mark",
          shared.read_only_reason,
          "The list is shared, and Marfa never changes a shared list.",
        );
        expect("the tags", await tagsOf(marfa, row.id), ["errand", "favorite"]);
        expect("the list", await targets(row, "in-collection"), [
          errandsRow.id,
        ]);
        expect("the subtask", await targets(row, "parent-of"), [sub.id]);
        expect("the reminders", rows.size, 25);
        if (problems.length > 0) throw new Error(problems.join("; "));
        return `${String(rows.size)} reminders and ${String(listRows.size)} lists, the shared one's read only`;
      },
    );

    await check(
      "apple-reminders: a second run with nothing new writes no row and asks the bridge to change nothing",
      async () => {
        const before = await reminders();
        const sent = bridge.writes().length;
        await once();
        const changed = moved(before, await reminders());
        if (changed.length > 0 || bridge.writes().length !== sent)
          throw new Error(
            `moved ${changed.join(", ")} and sent ${String(bridge.writes().length - sent)} writes`,
          );
        return "no row moved and no write sent";
      },
    );

    await check(
      "apple-reminders: an edit made in Marfa reaches Reminders, and the runs after send nothing more",
      async () => {
        const row = must(
          (await reminders()).get(`reminder:${call.id}`),
          "the call",
        );
        await edit(marfa, row, {
          title: "Call the garage",
          priority: "urgent",
          due_at: "2031-03-16T08:00:00Z",
          description: "About the brakes",
        });
        await setTags(marfa, row.id, ["car"]);
        await once();
        const sent = bridge.writes().length;
        await once();
        await once();
        const held = bridge.reminders.get(call.id);
        const after = must(
          (await reminders()).get(`reminder:${call.id}`),
          "the call",
        );
        if (
          held?.title !== "Call the garage" ||
          held.priority !== 1 ||
          JSON.stringify(held.due) !==
            JSON.stringify({
              date: "2031-03-16",
              time: "08:00",
              timeZone: null,
            }) ||
          held.notes !== "About the brakes" ||
          JSON.stringify(held.tags) !== JSON.stringify(["car"]) ||
          bridge.writes().length !== sent ||
          after.properties["priority"] !== "urgent"
        )
          throw new Error(
            `Reminders holds ${JSON.stringify(held)}, ${String(bridge.writes().length - sent)} writes followed, and the row's priority is ${String(after.properties["priority"])}`,
          );
        return `Reminders holds "${held.title}", due ${held.due?.date ?? ""} ${held.due?.time ?? ""} floating, and nothing followed`;
      },
    );

    await check(
      "apple-reminders: a reminder made in Marfa with a tag and a subtask is made once in Reminders, when the create's answer is lost too",
      async () => {
        const listRow = must(
          (await lists()).get(`list:${errands.id}`),
          "Errands",
        );
        const parent = await create(marfa, reminderType, {
          title: "Pack",
          status: "not_started",
        });
        await setTags(marfa, parent.id, ["travel"]);
        await connect(parent, listRow, "in-collection");
        const child = await create(marfa, reminderType, {
          title: "Find the passport",
          status: "not_started",
        });
        await connect(parent, child, "parent-of");
        bridge.loseNext = /^\/v1\/reminders\/reminders$/;
        const count = bridge.reminders.size;
        await runner.once();
        await once();
        await once();
        const made = [...bridge.reminders.values()].filter(
          (one) => one.title === "Pack",
        );
        const sub = [...bridge.reminders.values()].filter(
          (one) => one.title === "Find the passport",
        );
        const rows = [...(await reminders()).values()].filter((one) =>
          ["Pack", "Find the passport"].includes(
            String(one.properties["title"]),
          ),
        );
        if (
          made.length !== 1 ||
          sub.length !== 1 ||
          sub[0]?.parent !== made[0]?.id ||
          JSON.stringify(made[0]?.tags) !== JSON.stringify(["travel"]) ||
          bridge.reminders.size !== count + 2 ||
          rows.length !== 0
        )
          throw new Error(
            `Reminders holds ${JSON.stringify(made)} and ${JSON.stringify(sub)}, ${String(bridge.reminders.size - count)} more reminders, ${String(rows.length)} rows came back under the connector's source`,
          );
        return `made once, with its tag and its subtask under it, after one lost answer`;
      },
    );

    await check(
      "apple-reminders: an edit to a reminder in a shared list is put back, and the bridge is not asked",
      async () => {
        const row = must(
          (await reminders()).get(`reminder:${milk.id}`),
          "the milk",
        );
        const sent = bridge.writes().length;
        await edit(marfa, row, { title: "Oat milk" });
        await once();
        const after = must(
          (await reminders()).get(`reminder:${milk.id}`),
          "the milk",
        );
        if (
          bridge.writes().length !== sent ||
          after.properties["title"] !== "Milk"
        )
          throw new Error(
            `${String(bridge.writes().length - sent)} writes, and the row holds "${String(after.properties["title"])}"`,
          );
        return "no write, and the row holds Milk again";
      },
    );

    await check(
      "apple-reminders: completing a repeating reminder in Marfa uses one occurrence, and the row comes back open on its next date",
      async () => {
        const row = must(
          (await reminders()).get(`reminder:${plants.id}`),
          "the plants",
        );
        await edit(marfa, row, { status: "completed" });
        await once();
        await once();
        const after = must(
          (await reminders()).get(`reminder:${plants.id}`),
          "the plants",
        );
        const copies = [...bridge.reminders.values()].filter(
          (one) => one.title === "Water the plants" && one.completed,
        );
        if (
          after.properties["status"] !== "not_started" ||
          after.properties["due_at"] !== "2031-03-15" ||
          copies.length !== 1
        )
          throw new Error(
            `the row is ${String(after.properties["status"])} due ${String(after.properties["due_at"])}, and Reminders holds ${String(copies.length)} completed copies`,
          );
        return "open again, due 2031-03-15, with one completed copy";
      },
    );

    await check(
      "apple-reminders: a trash deletes the reminder, and a restore brings the same one back",
      async () => {
        const row = must(
          (await reminders()).get(`reminder:${parcel.id}`),
          "the parcel",
        );
        await trash(marfa, row.id);
        await once();
        const deleted =
          bridge.deleted.has(parcel.id) && !bridge.reminders.has(parcel.id);
        await restore(marfa, row.id);
        await once();
        await once();
        const back = bridge.reminders.get(parcel.id);
        const after = must(
          (await reminders()).get(`reminder:${parcel.id}`),
          "the parcel",
        );
        if (!deleted || back === undefined || after.state !== "active")
          throw new Error(
            `deleted ${String(deleted)}, back ${String(back !== undefined)}, the row ${after.state}`,
          );
        return "deleted into Recently Deleted, and the same reminder back";
      },
    );

    await check(
      "apple-reminders: a run with the bridge unavailable fails and archives nothing",
      async () => {
        bridge.unavailable = "full_disk_access";
        const { code } = await runner.once();
        bridge.unavailable = undefined;
        const archived = [...(await reminders()).values()].filter(
          (one) => one.state === "archived",
        );
        if (code === 0 || archived.length > 0)
          throw new Error(
            `the run exited ${String(code)} and ${String(archived.length)} rows were archived`,
          );
        return `the run exited ${String(code)} and nothing was archived`;
      },
    );
  } finally {
    await bridge.close();
  }
}
