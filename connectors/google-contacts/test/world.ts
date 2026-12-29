import { expect, vi } from "vitest";
import type { TypeDefinition } from "@withmarfa/connector";
import { thumbnailFetcher } from "@withmarfa/connector/thumbnails";
import { Harness } from "../../../kit/test/harness.js";
// The built kit, the same one the connector imports, so the errors it throws
// are the classes the run checks for.
import { start } from "../../../kit/dist/main.js";
import { ScriptedServer, type Row } from "../../../kit/test/scripted-server.js";
import { png } from "../../../scripts/proof/raindrop-stub.js";
import {
  clientSettings,
  GoogleStub,
} from "../../../shared/google/test/stub.js";
import {
  contactsScope,
  groupType,
  personFields,
  personType,
} from "../src/config.js";
import { connectorWith } from "../src/definition.js";
import personDefinition from "../src/google.contacts.person.json" with { type: "json" };
import { Memory } from "../src/memory.js";
import {
  PeopleStub,
  type StubGroup,
  type StubPerson,
} from "../../../scripts/proof/google-contacts-stub.js";

export const account = "sub-1111111111";

const strings = (...names: string[]) =>
  Object.fromEntries(names.map((name) => [name, { type: "string" }]));

const labelled = (value: string) => ({
  type: "array",
  items_type: "object",
  items_fields: {
    value: { type: value, required: true },
    label: { type: "string" },
  },
});

function coreTypes(marfa: ScriptedServer): void {
  marfa.types.set("core.entity.person", {
    id: "core.entity.person",
    fields: {
      ...strings(
        "name",
        "description",
        "notes",
        "given_name",
        "family_name",
        "middle_name",
        "prefix",
        "suffix",
        "nickname",
        "organization",
        "job_title",
        "department",
        "birthday",
        "pronouns",
      ),
      emails: labelled("email"),
      phones: labelled("string"),
      addresses: {
        type: "array",
        items_type: "object",
        items_fields: strings(
          "label",
          "street_address",
          "locality",
          "region",
          "postal_code",
          "country",
        ),
      },
      image_url: { type: "url" },
      thumbnail: { type: "thumbnail" },
    },
  });
  marfa.types.set("core.collection", {
    id: "core.collection",
    roles: ["container"],
    fields: strings("title", "description"),
  });
}

export const minute = 60_000;
/** Longer than a day, so the next run reads the whole account. */
export const later = 25 * 60 * minute;

export class World {
  // Over every test of a file, since a later one can get an earlier one's port.
  private static processes = 0;
  /** The photos that were fetched. */
  readonly pictured: string[] = [];
  /** Called where the connector waits before a request. */
  onWait: (() => void) | undefined;
  private connector = this.fresh();

  private constructor(
    readonly marfa: ScriptedServer,
    readonly harness: Harness,
    readonly google: GoogleStub,
    readonly people: PeopleStub,
  ) {
    marfa.install(this.connector());
  }

  static async open(): Promise<World> {
    const marfa = await new ScriptedServer("google-contacts", {
      types: [personType, groupType],
      edges: ["in-collection"],
    }).start();
    coreTypes(marfa);
    const google = await new GoogleStub().start();
    google.scope = `openid ${contactsScope}`;
    google.sub = account;
    marfa.accessToken = () => google.door();
    const harness = new Harness(marfa);
    // The scripted server's clock starts at midnight, and the harness's later.
    marfa.advance(
      harness.clock.now().getTime() - Date.parse("2026-09-25T00:00:00.000Z"),
    );
    google.now = () => harness.clock.now().getTime();
    const people = await new PeopleStub(google.now).start();
    return new World(marfa, harness, google, people);
  }

  async close(): Promise<void> {
    await this.marfa.stop();
    await this.google.stop();
    await this.people.stop();
  }

  /** What another process would start with: nothing but what Marfa holds. */
  private fresh() {
    // The waits between requests pass at once, on a clock of their own.
    let at = 0;
    const memory = new Memory({
      clock: {
        now: () => at,
        wall: () => at,
        sleep: async (ms) => {
          at += ms;
          this.onWait?.();
          await Promise.resolve();
        },
      },
      picture: thumbnailFetcher(async (url) => {
        this.pictured.push(url);
        await Promise.resolve();
        return {
          ok: true,
          bytes: png(),
          mime_type: "image/png",
          width: 8,
          height: 8,
          url,
        };
      }),
    });
    const process = String((World.processes += 1));
    return () =>
      connectorWith(
        {
          endpoints: {
            // The shared package keeps one grant a process, told apart by this.
            userinfo: `${this.google.endpoints.userinfo}?${process}`,
            api: this.people.url,
          },
          now: this.google.now,
        },
        memory,
      );
  }

  /** Maps people onto a type of the owner's own that lacks these fields. */
  mapped(...without: string[]): string {
    const kept = personFields.filter((one) => !without.includes(one));
    const { fields } = personDefinition as TypeDefinition;
    const target = "owner.person";
    this.marfa.types.set(target, {
      id: target,
      parent: "core.entity.person",
      link_field: "contact_id",
      fields: Object.fromEntries(
        Object.entries(fields).filter(([one]) =>
          (kept as readonly string[]).includes(one),
        ),
      ),
    });
    this.marfa.mapping.version += 1;
    this.marfa.mapping.kinds["person"] = {
      enabled: true,
      target_type: target,
      fields: Object.fromEntries(kept.map((one) => [one, { from: one }])),
    };
    return target;
  }

  once(settings: Record<string, unknown> = {}): Promise<number> {
    this.connector = this.fresh();
    return this.again(settings);
  }

  /** Another run of the process that ran last. */
  again(settings: Record<string, unknown> = {}): Promise<number> {
    return start(
      this.connector,
      this.harness.runtime(["--once"], { ...clientSettings, ...settings }),
    );
  }

  /** A process that keeps running, with what `change` does between two runs. */
  async running(
    change: (wake: (ms: number) => Promise<void>) => Promise<void> | void,
  ): Promise<void> {
    this.connector = this.fresh();
    const { clock } = this.harness;
    const exit = start(
      this.connector,
      this.harness.runtime(
        ["--every", "1h", "--look-every", "5s"],
        clientSettings,
      ),
    );
    await clock.sleeping(5_000);
    const runs = this.marfa.runs.length;
    await change(async (ms) => {
      await clock.wake(ms);
      await clock.sleeping(ms);
    });
    await vi.waitFor(() => {
      expect(this.marfa.runs.at(runs)?.outcome).toBeDefined();
    }, 10_000);
    this.harness.stop();
    expect(await exit).toBe(0);
  }

  /** A run that ends, as a process does, at the next request that matches. */
  async killedAt(
    on: RegExp,
    when: "before" | "after" = "before",
    settings: Record<string, unknown> = {},
  ): Promise<"killed" | "ended"> {
    this.people.arm(on, {
      kind: "hung",
      ...(when === "after" && { after: true }),
    });
    const ended = await Promise.race([
      this.people.hung().then(() => "killed" as const),
      this.once(settings).then(() => "ended" as const),
    ]);
    this.people.disarm();
    this.marfa.holder = undefined;
    return ended;
  }

  /** A run that ends at the first request, to Google or Marfa, that `at` names. */
  async killedWhen(at: (call: string) => boolean): Promise<void> {
    await new Promise<void>((done) => {
      this.people.onCall = (call) => {
        if (!at(call)) return;
        this.people.arm(/./, { kind: "hung" });
        done();
      };
      this.marfa.beforeAnswer = async ({ method, path }) => {
        if (!at(`${method} ${path}`)) return;
        done();
        await new Promise(() => undefined);
      };
      void this.once().then(() => {
        done();
      });
    });
    this.people.onCall = undefined;
    this.marfa.beforeAnswer = undefined;
    this.marfa.holder = undefined;
  }

  /** Runs until a run changes nothing in Marfa or Google, and says how many ran. */
  async settled(settings: Record<string, unknown> = {}): Promise<number> {
    for (let runs = 1; runs < 10; runs += 1) {
      const before = this.picture();
      await this.once(settings);
      if (
        this.picture() === before &&
        this.harness.lastRun().outcome !== "failed"
      )
        return runs;
      this.soon();
    }
    throw new Error(
      `still changing: ${this.harness.lines.slice(-20).join("\n")}`,
    );
  }

  private picture(): string {
    const { rows, edges, tags } = this.marfa;
    return JSON.stringify([
      rows.map(({ id, version, state }) => [id, version, state]),
      edges.map(({ from_id, to_id, edge_type }) => [from_id, to_id, edge_type]),
      [...tags],
      [...this.people.people.values()].map((one) => [one, [...one.groups]]),
      [...this.people.groups.values()],
    ]);
  }

  later(ms = later): void {
    this.marfa.advance(ms);
    this.harness.clock.advance(ms);
  }

  /** Two minutes in both, so what happens next is the later change. */
  soon(): void {
    this.later(2 * minute);
  }

  get problems(): string {
    return JSON.stringify(this.harness.problems());
  }

  rowsOf(link: string): Row[] {
    return this.marfa.rows.filter(
      (one) =>
        one.properties[one.type === groupType ? "group_id" : "contact_id"] ===
        link,
    );
  }

  row(of: StubPerson | StubGroup | undefined): Row {
    const found = of === undefined ? [] : this.rowsOf(of.id);
    if (found[0] === undefined || found.length > 1)
      throw new Error(`${String(found.length)} rows hold ${String(of?.id)}`);
    return found[0];
  }

  /** The contact a row is linked to, which Google still has. */
  linked(row: Row): StubPerson {
    const id = this.marfa.byId(row.id).properties["contact_id"];
    const found = this.people.live.find((one) => one.id === id);
    if (found === undefined)
      throw new Error(`Google has no ${String(row.properties["name"])}`);
    return found;
  }

  /** The contacts Google still has whose name this is. */
  called(name: string): StubPerson[] {
    return this.people.live.filter(
      (one) => one.fields["names"]?.[0]?.["displayName"] === name,
    );
  }

  group(title: string): StubGroup {
    const found = [...this.people.groups.values()].filter(
      (one) => one.name === title,
    );
    if (found[0] === undefined || found.length > 1)
      throw new Error(`${String(found.length)} groups called ${title}`);
    return found[0];
  }

  make(properties: Record<string, unknown>, type = personType): Row {
    return this.marfa.insert(undefined, properties, type, "person");
  }

  into(person: Row, group: Row): void {
    this.marfa.drawEdge(person.id, group.id, "in-collection");
  }

  apart(person: Row, group: Row): void {
    for (const edge of [...this.marfa.edges])
      if (edge.from_id === person.id && edge.to_id === group.id)
        this.marfa.removeEdge(edge.id);
  }

  star(row: Row, on = true): void {
    this.marfa.setTags(row.id, on ? ["favorite"] : []);
  }

  starred(row: Row): boolean {
    return this.marfa.tags.get(row.id)?.includes("favorite") === true;
  }

  groupsOf(row: Row): string[] {
    return this.marfa.edges
      .filter((one) => one.from_id === row.id)
      .map((one) => String(this.marfa.byId(one.to_id).properties["title"]))
      .sort();
  }

  /** The value a condition asks for to let what waits go ahead. */
  confirmation(setting: string): string {
    const said = Object.values(this.harness.problems()).join("\n");
    const found = new RegExp(`${setting}=([^\\s\`]+)`).exec(said)?.[1];
    if (found === undefined) throw new Error(`nothing waits: ${said}`);
    return found;
  }
}

export const named = (name: string) => ({
  names: [{ unstructuredName: name }],
});
