import { expect, vi } from "vitest";
import { Harness } from "../../../kit/test/harness.js";
// The built kit, the same one the connector imports, so the errors it throws
// are the classes the run checks for.
import { start } from "../../../kit/dist/main.js";
import { ScriptedServer, type Row } from "../../../kit/test/scripted-server.js";
import {
  GoogleTasksStub,
  type StubList,
  type StubTask,
} from "../../../scripts/proof/google-tasks-stub.js";
import {
  clientSettings,
  GoogleStub,
} from "../../../shared/google/test/stub.js";
import { listType, taskType, tasksScope } from "../src/config.js";
import { connectorWith } from "../src/definition.js";
import { Memory } from "../src/memory.js";

export const account = "sub-1111111111";

function coreTypes(marfa: ScriptedServer): void {
  const strings = (...names: string[]) =>
    Object.fromEntries(names.map((name) => [name, { type: "string" }]));
  const groups = ["not_started", "in_progress", "completed", "canceled"];
  marfa.types.set("core.task", {
    id: "core.task",
    fields: {
      ...strings("title", "description", "body", "timezone"),
      due_at: { type: "datetime" },
      completed_at: { type: "datetime" },
      status: {
        type: "status",
        status_values: groups.map((value) => ({ value, group: value })),
      },
      precision: {
        type: "enum",
        enum_values: ["year", "month", "day", "time"],
      },
      url: { type: "url" },
    },
  });
  marfa.types.set("core.collection", {
    id: "core.collection",
    roles: ["container"],
    fields: strings("title", "description"),
  });
}

/** A day passes in both, so what happens next is the later change. */
export const later = 25 * 3_600_000;

export class World {
  private processes = 0;
  private connector = this.fresh();

  private constructor(
    readonly marfa: ScriptedServer,
    readonly harness: Harness,
    readonly google: GoogleStub,
    readonly tasks: GoogleTasksStub,
  ) {
    marfa.install(this.connector());
  }

  static async open(): Promise<World> {
    const marfa = await new ScriptedServer("google-tasks", {
      types: [taskType, listType],
      edges: ["in-collection", "parent-of"],
    }).start();
    marfa.kindTypes = { task: taskType, list: listType };
    coreTypes(marfa);
    const google = await new GoogleStub().start();
    google.scope = `openid ${tasksScope}`;
    google.sub = account;
    marfa.accessToken = () => google.door();
    const harness = new Harness(marfa);
    google.now = () => harness.clock.now().getTime();
    const tasks = await new GoogleTasksStub(google.now).start();
    return new World(marfa, harness, google, tasks);
  }

  async close(): Promise<void> {
    await this.marfa.stop();
    await this.google.stop();
    await this.tasks.stop();
  }

  /** What another process would start with: nothing but what Marfa holds. */
  private fresh() {
    const memory = new Memory();
    const process = String((this.processes += 1));
    return () =>
      connectorWith(
        {
          endpoints: {
            // The shared package keeps one grant a process, told apart by this.
            userinfo: `${this.google.endpoints.userinfo}?${process}`,
            api: this.tasks.url,
          },
          now: this.google.now,
        },
        memory,
      );
  }

  once(settings: Record<string, unknown> = {}): Promise<number> {
    this.connector = this.fresh();
    return start(
      this.connector,
      this.harness.runtime(["--once"], { ...clientSettings, ...settings }),
    );
  }

  /** A process that keeps running, with what `change` does between two runs. */
  async running(
    change: (wake: (ms: number) => Promise<void>) => Promise<void> | void,
    settings: Record<string, unknown> = {},
  ): Promise<void> {
    this.connector = this.fresh();
    const { clock } = this.harness;
    const exit = start(
      this.connector,
      this.harness.runtime(["--every", "1h", "--look-every", "5s"], {
        ...clientSettings,
        ...settings,
      }),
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
    this.tasks.arm(on, {
      kind: "hung",
      ...(when === "after" && { after: true }),
    });
    const ended = await Promise.race([
      this.tasks.hung().then(() => "killed" as const),
      this.once(settings).then(() => "ended" as const),
    ]);
    this.tasks.disarm();
    this.marfa.holder = undefined;
    return ended;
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
    }
    throw new Error(
      `still changing: ${this.harness.lines.slice(-20).join("\n")}`,
    );
  }

  private picture(): string {
    const { rows, edges } = this.marfa;
    return JSON.stringify([
      rows.map(({ id, version, state }) => [id, version, state]),
      edges.map(({ from_id, to_id, edge_type }) => [from_id, to_id, edge_type]),
      [...this.tasks.tasks.values()],
      [...this.tasks.lists.values()],
    ]);
  }

  later(ms = later): void {
    this.marfa.advance(ms);
    this.harness.clock.advance(ms);
  }

  get problems(): string {
    return JSON.stringify(this.harness.problems());
  }

  rowsOf(link: string): Row[] {
    return this.marfa.rows.filter(
      (one) =>
        one.properties[
          one.type === listType || one.type === "core.collection"
            ? "list_id"
            : "task_id"
        ] === link,
    );
  }

  row(of: StubTask | StubList | undefined): Row {
    const found = of === undefined ? [] : this.rowsOf(of.id);
    if (found[0] === undefined || found.length > 1)
      throw new Error(`${String(found.length)} rows hold ${String(of?.title)}`);
    return found[0];
  }

  /** The tasks Google still has by this title. */
  inGoogle(title: string): StubTask[] {
    return [...this.tasks.tasks.values()].filter(
      (one) => one.title === title && !one.deleted,
    );
  }

  make(
    title: string,
    properties: Record<string, unknown> = {},
    type = taskType,
  ): Row {
    return this.marfa.insert(
      undefined,
      {
        title,
        ...(type === taskType && { status: "not_started" }),
        ...properties,
      },
      type,
      "person",
    );
  }

  into(task: Row, list: Row): void {
    this.marfa.drawEdge(task.id, list.id, "in-collection");
  }

  under(task: Row, parent: Row): void {
    this.marfa.drawEdge(parent.id, task.id, "parent-of");
  }

  apart(from: Row, to: Row): void {
    for (const edge of this.marfa.edges)
      if (edge.from_id === from.id && edge.to_id === to.id)
        this.marfa.removeEdge(edge.id);
  }

  /** The value a condition asks for to let what waits go ahead. */
  confirmation(setting: string): string {
    const said = Object.values(this.harness.problems()).join("\n");
    const found = new RegExp(`${setting}=([^\\s\`]+)`).exec(said)?.[1];
    if (found === undefined) throw new Error(`nothing waits: ${said}`);
    return found;
  }

  placeOf(row: Row): { lists: string[]; parents: string[] } {
    const title = (id: string): string =>
      String(this.marfa.byId(id).properties["title"]);
    return {
      lists: this.marfa.edges
        .filter(
          (one) => one.from_id === row.id && one.edge_type === "in-collection",
        )
        .map((one) => title(one.to_id)),
      parents: this.marfa.edges
        .filter((one) => one.to_id === row.id && one.edge_type === "parent-of")
        .map((one) => title(one.from_id)),
    };
  }
}
