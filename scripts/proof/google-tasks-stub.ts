import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createResettingServer } from "./resetting-server.js";

// A stand-in for the Google Tasks API that answers as the live one did when
// each case was tried against it on 2026-12-17.

export interface StubTask {
  readonly id: string;
  list: string;
  title: string;
  notes?: string | undefined;
  status: "needsAction" | "completed";
  completed?: string | undefined;
  due?: string | undefined;
  deadline?: { year: number; month: number; day: number } | undefined;
  parent?: string | undefined;
  hidden: boolean;
  deleted: boolean;
  updated: string;
  /** Raised by every change to what the task's etag covers. */
  edition: number;
  /** One that repeats takes no task under it, no parent and no deadline. */
  readonly repeats: boolean;
  readonly assigned?: "DOCUMENT" | "SPACE" | undefined;
  readonly links: readonly {
    type: string;
    description: string;
    link: string;
  }[];
}

export interface StubList {
  readonly id: string;
  title: string;
  updated: string;
}

/**
 * What goes wrong with a request. `lost` and `garbled` happen after Google did
 * what was asked, and the others instead of it; `hung` never answers, before it
 * is done or, with `after`, once it is.
 */
export type Fault =
  | {
      kind:
        | "lost"
        | "garbled"
        | "down"
        | "invalid"
        | "quota"
        | "rate"
        | "hung"
        | "ended";
    }
  | { kind: "hung"; after: true }
  | { kind: "throttled"; retryAfter?: number };

interface Armed {
  readonly on: RegExp;
  readonly fault: Fault;
  left: number;
}

interface Reply {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

type Form = Record<string, unknown>;

class Refusal extends Error {
  constructor(readonly reply: Reply) {
    super("refused");
  }
}

function refused(
  code: number,
  message: string,
  reason: string,
  more: Form = {},
): Refusal {
  return new Refusal({
    status: code,
    body: {
      error: {
        code,
        message,
        errors: [{ message, domain: "global", reason, ...more }],
      },
    },
  });
}

const invalid = (message: string): Refusal => refused(400, message, "invalid");
const missing = (message: string): Refusal => refused(404, message, "notFound");

export class GoogleTasksStub {
  readonly lists = new Map<string, StubList>();
  readonly tasks = new Map<string, StubTask>();
  /** Every request answered, as `METHOD /path?query`. */
  readonly calls: string[] = [];
  readonly home: StubList;
  /** Runs before a request is answered, as a person at work in the meantime. */
  onCall: ((call: string) => void) | undefined;
  /** Answers what is not the Tasks API's, such as a sign-in's token. */
  other: ((path: string, body: string) => Reply) | undefined;
  url = "";
  private readonly armed: Armed[] = [];
  private readonly waiters: (() => void)[] = [];
  // The order of each list's tasks, newest first as Google puts them.
  private order: string[] = [];
  private server: Server | undefined;
  private made = 0;
  private last = 0;

  constructor(private readonly wall: () => number = Date.now) {
    this.home = this.addList("My Tasks");
  }

  // A person's side: each change is dated as the API dates its own.

  addList(title: string): StubList {
    const list = { id: this.id("list"), title, updated: this.stamp() };
    this.lists.set(list.id, list);
    return list;
  }

  renameList(list: StubList, title: string): void {
    list.title = title;
    this.touchList(list.id);
  }

  dropList(list: StubList): void {
    this.lists.delete(list.id);
    for (const [id, task] of this.tasks)
      if (task.list === list.id) this.tasks.delete(id);
  }

  add(
    title: string,
    fields: Partial<Omit<StubTask, "id" | "title" | "updated">> = {},
  ): StubTask {
    const above = this.tasks.get(fields.parent ?? "");
    const task: StubTask = {
      id: this.id("task"),
      list: above?.list ?? this.home.id,
      title,
      status: "needsAction",
      hidden: false,
      deleted: false,
      updated: this.stamp(),
      edition: 1,
      repeats: false,
      links: [],
      ...fields,
    };
    if (above?.status === "completed") task.status = "completed";
    if (task.status === "completed") task.completed ??= task.updated;
    this.tasks.set(task.id, task);
    this.order.unshift(task.id);
    this.touchList(task.list);
    return task;
  }

  edit(task: StubTask, fields: Partial<StubTask>): void {
    const { status, hidden, deleted } = task;
    Object.assign(task, fields);
    this.touch(
      task,
      status !== task.status ||
        hidden !== task.hidden ||
        deleted !== task.deleted,
    );
  }

  /** Ticks a task as Google's own app does, which hides it at once. */
  tick(task: StubTask): void {
    for (const one of [task, ...this.below(task)]) {
      this.complete(one);
      one.hidden = true;
    }
  }

  move(
    task: StubTask,
    to: { list?: StubList | undefined; parent?: StubTask | undefined },
  ): void {
    const { parent } = to;
    if (parent !== undefined) {
      if (task.hidden)
        throw invalid(
          "tasks that are completed and hidden cannot be moved under a parent",
        );
      if (parent === task || this.below(task).includes(parent))
        throw invalid("Invalid Value");
      if (parent.repeats)
        throw invalid("Invalid move: recurrent tasks cannot have subtasks.");
      if (task.repeats)
        throw invalid("Invalid move: recurrent tasks cannot be subtasks.");
      if (parent.assigned !== undefined || task.assigned !== undefined)
        throw invalid("Invalid Value");
    }
    const list = to.list?.id ?? task.list;
    const went = this.below(task);
    const changed = list !== task.list;
    this.touchList(task.list);
    for (const one of changed ? [task, ...went] : []) {
      one.list = list;
      one.updated = this.stamp();
    }
    // A nest or a reorder leaves the task's own `updated` as it was.
    task.parent = parent?.id;
    task.edition += 1;
    this.order = [task.id, ...this.order.filter((id) => id !== task.id)];
    this.touchList(list);
  }

  /** Takes the visible tasks under it, at every depth. A hidden one stays. */
  remove(task: StubTask): void {
    for (const one of [task, ...this.below(task)]) {
      if (one.deleted) continue;
      one.deleted = true;
      this.touch(one, true);
    }
  }

  // Faults

  /** The next requests whose `METHOD /path` matches go wrong. */
  arm(on: RegExp, fault: Fault, times = 1): void {
    this.armed.push({ on, fault, left: times });
  }

  disarm(): void {
    this.armed.length = 0;
  }

  /** Resolves once a request hangs. */
  async hung(): Promise<void> {
    await new Promise<void>((done) => this.waiters.push(done));
  }

  // The API

  async start(): Promise<this> {
    this.server = createResettingServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const url = new URL(request.url ?? "/", "http://stand-in");
        const method = request.method ?? "GET";
        const call = `${method} ${url.pathname}${url.search}`;
        const api = url.pathname.startsWith("/tasks/v1/");
        const send = (
          status: number,
          said: string,
          headers: Record<string, string> = {},
        ): void => {
          response.writeHead(status, {
            "content-type": "application/json; charset=UTF-8",
            ...headers,
          });
          response.end(said);
        };
        const answer = (): Reply => {
          if (!api) return this.other?.(url.pathname, body) ?? { status: 404 };
          this.calls.push(call);
          return this.answer(
            method,
            url,
            body === "" ? {} : (JSON.parse(body) as Form),
            request.headers["if-match"],
          );
        };
        if (api) this.onCall?.(call);
        const fault = api ? this.take(`${method} ${url.pathname}`) : undefined;
        const instead = fault === undefined ? undefined : insteadOf(fault);
        if (instead !== undefined) {
          this.calls.push(call);
          send(instead.status, JSON.stringify(instead.body), instead.headers);
          return;
        }
        if (fault?.kind === "hung" && !("after" in fault)) {
          this.hang();
          return;
        }
        const { status, body: said } = answer();
        if (fault?.kind === "hung") this.hang();
        else if (fault?.kind === "lost") request.socket.destroy();
        else if (fault?.kind === "garbled")
          send(200, "<html>Sorry</html>", { "content-type": "text/html" });
        else send(status, said === undefined ? "" : JSON.stringify(said));
      });
    });
    const listening = this.server;
    await new Promise<void>((done) => listening.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${String((listening.address() as AddressInfo).port)}`;
    return this;
  }

  async stop(): Promise<void> {
    const closing = this.server;
    if (closing === undefined) return;
    await new Promise<void>((done) => {
      closing.close(() => {
        done();
      });
      closing.closeAllConnections();
    });
  }

  private hang(): void {
    for (const done of this.waiters.splice(0)) done();
  }

  private take(call: string): Fault | undefined {
    const at = this.armed.findIndex((one) => one.on.test(call));
    const one = this.armed[at];
    if (one === undefined) return undefined;
    one.left -= 1;
    if (one.left === 0) this.armed.splice(at, 1);
    return one.fault;
  }

  private answer(
    method: string,
    url: URL,
    body: Form,
    ifMatch: string | undefined,
  ): Reply {
    const [, area, ...path] = url.pathname
      .slice("/tasks/".length)
      .split("/")
      .map(decodeURIComponent);
    try {
      return {
        status: method === "DELETE" ? 204 : 200,
        body:
          area === "users"
            ? this.listDoor(method, path[2], url.searchParams, body)
            : this.taskDoor(method, path, url.searchParams, body, ifMatch),
      };
    } catch (error) {
      if (error instanceof Refusal) return error.reply;
      throw error;
    }
  }

  private listDoor(
    method: string,
    id: string | undefined,
    query: URLSearchParams,
    body: Form,
  ): unknown {
    if (id === undefined) {
      if (method === "POST")
        return this.listView(this.addList(textIn(body, "title") ?? ""));
      return this.page([...this.lists.values()], query, 1_000, 1_000, (one) =>
        this.listView(one),
      );
    }
    const list = this.lists.get(id === "@default" ? this.home.id : id);
    if (list === undefined) {
      if (method === "DELETE") return undefined;
      throw missing("Task list not found.");
    }
    if (method === "DELETE") {
      if (list === this.home)
        throw invalid("The default task list cannot be deleted.");
      this.dropList(list);
      return undefined;
    }
    if (method === "PATCH") this.renameList(list, String(body["title"]));
    return this.listView(list);
  }

  private taskDoor(
    method: string,
    [list = "", , id, act]: string[],
    query: URLSearchParams,
    body: Form,
    ifMatch: string | undefined,
  ): unknown {
    const held = this.lists.get(list === "@default" ? this.home.id : list);
    if (held === undefined) throw missing("Task list not found.");
    if (id === undefined)
      return method === "POST"
        ? this.insert(held, query, body)
        : this.page(this.asked(held, query), query, 20, 100, (one) =>
            this.view(one),
          );
    const task = this.tasks.get(id);
    if (task?.list !== held.id) throw missing("Task not found.");
    if (ifMatch !== undefined && ifMatch !== etagOf(task))
      throw refused(412, "Precondition Failed", "conditionNotMet", {
        locationType: "header",
        location: "If-Match",
      });
    if (act === "move") {
      const to = query.get("destinationTasklist");
      const into = to === null ? undefined : this.lists.get(to);
      if (to !== null && into === undefined)
        throw missing("Task list not found.");
      this.move(task, {
        list: into,
        parent: this.parentIn(into ?? held, query.get("parent")),
      });
    } else if (method === "DELETE") {
      this.remove(task);
      return undefined;
    } else if (method === "PATCH") this.patch(task, body);
    return this.view(task);
  }

  private parentIn(list: StubList, id: string | null): StubTask | undefined {
    if (id === null) return undefined;
    const parent = this.tasks.get(id);
    if (parent?.list !== list.id || parent.deleted || parent.hidden)
      throw missing("Not Found");
    return parent;
  }

  private asked(list: StubList, query: URLSearchParams): StubTask[] {
    const since = query.get("updatedMin");
    const shows = (name: string, fallback = "false"): boolean =>
      (query.get(name) ?? fallback) === "true";
    return this.order
      .flatMap((id) => this.tasks.get(id) ?? [])
      .filter(
        (one) =>
          one.list === list.id &&
          (since === null || Date.parse(one.updated) >= Date.parse(since)) &&
          (one.status !== "completed" || shows("showCompleted", "true")) &&
          (!one.hidden || shows("showHidden")) &&
          (!one.deleted || shows("showDeleted")) &&
          (one.assigned === undefined || shows("showAssigned")),
      );
  }

  private page<T>(
    all: readonly T[],
    query: URLSearchParams,
    usual: number,
    most: number,
    view: (one: T) => unknown,
  ): unknown {
    const size = Math.min(Number(query.get("maxResults") ?? usual), most);
    const from = Number(query.get("pageToken") ?? 0);
    const items = all.slice(from, from + size).map(view);
    return {
      kind: "tasks#page",
      ...(items.length > 0 && { items }),
      ...(from + size < all.length && { nextPageToken: String(from + size) }),
    };
  }

  // An `id` in the body is ignored, so the caller can't tell its own create.
  private insert(list: StubList, query: URLSearchParams, body: Form): unknown {
    const parent = this.parentIn(list, query.get("parent"));
    const fields = fieldsOf(body);
    if (parent?.repeats === true)
      throw invalid("Invalid move: recurrent tasks cannot have subtasks.");
    const task = this.add(fields.title ?? "", {
      ...fields,
      list: list.id,
      parent: parent?.id,
    });
    return this.view(task);
  }

  // An edit to a deleted task is taken without a word.
  private patch(task: StubTask, body: Form): void {
    const { status, ...fields } = fieldsOf(body);
    if (fields.deadline !== undefined && task.repeats)
      throw refused(400, "Request contains an invalid argument.", "badRequest");
    const restored = body["deleted"] === false && task.deleted;
    if (restored) {
      task.deleted = false;
      task.parent = undefined;
    }
    Object.assign(task, fields);
    const reopened = status === "needsAction" && task.status === "completed";
    if (status === "needsAction") {
      task.status = "needsAction";
      task.completed = undefined;
      task.hidden = false;
    }
    if (status === "completed") {
      for (const one of this.below(task))
        if (one.status !== "completed") this.complete(one);
      this.complete(task, fields.completed);
    } else this.touch(task, restored || reopened);
  }

  private complete(task: StubTask, at?: string): void {
    this.touch(task, task.status !== "completed");
    task.status = "completed";
    task.completed = at ?? task.completed ?? task.updated;
  }

  private below(task: StubTask): StubTask[] {
    return [...this.tasks.values()].flatMap((one) =>
      one.parent === task.id &&
      one.list === task.list &&
      !one.hidden &&
      !one.deleted
        ? [one, ...this.below(one)]
        : [],
    );
  }

  // A list's `updated` stays as it was where a task's words or dates change, so
  // a task's is often the later of the two.
  private touch(task: StubTask, moves = false): void {
    task.updated = this.stamp();
    task.edition += 1;
    if (moves) this.touchList(task.list);
  }

  private touchList(id: string): void {
    const list = this.lists.get(id);
    if (list !== undefined) list.updated = this.stamp();
  }

  private stamp(): string {
    this.last = Math.max(this.last + 1, this.wall());
    return new Date(this.last).toISOString();
  }

  // As long as Google's own: 36 characters for a list and 22 for a task.
  private id(what: "list" | "task"): string {
    this.made += 1;
    return Buffer.from(
      `${what}-${String(this.made).padStart(what === "list" ? 22 : 11, "0")}`,
    ).toString("base64url");
  }

  private listView(list: StubList): unknown {
    return {
      kind: "tasks#taskList",
      etag: `"${list.updated}"`,
      ...list,
      selfLink: `https://www.googleapis.com/tasks/v1/users/@me/lists/${list.id}`,
    };
  }

  private view(task: StubTask): unknown {
    const siblings = this.order.filter((id) => {
      const one = this.tasks.get(id);
      return one?.list === task.list && one.parent === task.parent;
    });
    const { id, title, updated, notes, status, due, completed } = task;
    return {
      kind: "tasks#task",
      id,
      etag: etagOf(task),
      title,
      updated,
      position: String(siblings.indexOf(id)).padStart(20, "0"),
      ...(notes !== undefined && { notes }),
      status,
      ...(due !== undefined && { due }),
      ...(completed !== undefined && { completed }),
      ...(task.parent !== undefined && { parent: task.parent }),
      ...(task.deadline !== undefined && { deadline: { date: task.deadline } }),
      ...(task.hidden && { hidden: true }),
      ...(task.deleted && { deleted: true }),
      ...(task.assigned !== undefined && {
        assignmentInfo: {
          surfaceType: task.assigned,
          linkToTask: "https://docs.google.com/document/d/one/edit?disco=two",
        },
      }),
      links: task.links,
      webViewLink: `https://tasks.google.com/task/${id}?sa=6`,
      selfLink: `https://www.googleapis.com/tasks/v1/lists/${task.list}/tasks/${id}`,
    };
  }
}

function etagOf(task: StubTask): string {
  return `"${task.id}-${String(task.edition)}"`;
}

function insteadOf(fault: Fault): Reply | undefined {
  const said = (
    status: number,
    message: string,
    reason: string,
    headers: Record<string, string> = {},
  ): Reply => ({ ...refused(status, message, reason).reply, headers });
  switch (fault.kind) {
    case "throttled":
      return said(
        429,
        "Too Many Requests",
        "rateLimitExceeded",
        "retryAfter" in fault
          ? { "retry-after": String(fault.retryAfter) }
          : {},
      );
    case "rate":
      return said(403, "Rate Limit Exceeded", "rateLimitExceeded");
    case "quota":
      return said(403, "Quota Exceeded", "quotaExceeded");
    case "invalid":
      return said(400, "Invalid Value", "invalid");
    case "down":
      return said(503, "The service is currently unavailable.", "backendError");
    case "ended":
      return said(401, "Invalid Credentials", "authError");
    default:
      return undefined;
  }
}

function textIn(body: Form, key: string): string | undefined {
  const value = body[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

// Only what the body names, so a field left out of an edit stays as it was.
function fieldsOf(
  body: Form,
): Partial<
  Pick<
    StubTask,
    "title" | "notes" | "status" | "completed" | "due" | "deadline"
  >
> {
  const title = textIn(body, "title") ?? "";
  const notes = textIn(body, "notes");
  // Both are counted as a JavaScript string counts them.
  if (title.length > 1_024) throw invalid("Title is too long.");
  if ((notes?.length ?? 0) > 8_192) throw invalid("Notes are too long.");
  const due = textIn(body, "due");
  if (due !== undefined && !/T.*(Z|[+-]\d{2}:\d{2})$/.test(due))
    throw invalid("Invalid due date");
  const year = due === undefined ? 2000 : new Date(due).getUTCFullYear();
  if (!(year >= 1600 && year < 9999)) throw invalid("Invalid Value");
  const status = textIn(body, "status");
  const deadline = body["deadline"] as
    { date?: StubTask["deadline"] } | null | undefined;
  return {
    ...("title" in body && { title }),
    ...("notes" in body && { notes }),
    ...("due" in body && {
      due:
        due === undefined
          ? undefined
          : `${new Date(due).toISOString().slice(0, 10)}T00:00:00.000Z`,
    }),
    ...("deadline" in body && { deadline: deadline?.date }),
    ...((status === "needsAction" || status === "completed") && { status }),
    ...(status === "completed" && {
      completed: textIn(body, "completed"),
    }),
  };
}
