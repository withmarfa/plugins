import { GoogleError, type Google } from "@withmarfa/google";

export type Json = Readonly<Record<string, unknown>>;

export interface TaskLink {
  readonly type?: string;
  readonly description?: string;
  readonly url?: string;
}

export interface Task {
  readonly id: string;
  readonly etag: string | undefined;
  readonly title: string;
  readonly notes: string;
  readonly done: boolean;
  readonly completed: string | undefined;
  /** `YYYY-MM-DD` */
  readonly due: string | undefined;
  /** `YYYY-MM-DD` */
  readonly deadline: string | undefined;
  readonly parent: string | undefined;
  readonly hidden: boolean;
  readonly deleted: boolean;
  readonly updated: string;
  readonly url: string | undefined;
  readonly links: readonly TaskLink[];
  readonly assigned:
    { readonly from: string; readonly url: string | undefined } | undefined;
}

export interface TaskList {
  readonly id: string;
  readonly title: string;
  readonly updated: string;
}

/** Which of a list's tasks to ask for. */
export type Wanted = "visible" | "all" | { readonly since: string };

export interface Place {
  readonly parent?: string | undefined;
  readonly list?: string | undefined;
}

const mostPages = 10_000;
export const pageSize = 100;

function isJson(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(from: Json | undefined, key: string): string | undefined {
  const value = from?.[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function object(from: Json | undefined, key: string): Json | undefined {
  const value = from?.[key];
  return isJson(value) ? value : undefined;
}

function items(from: Json, key: string): Json[] {
  const value = from[key];
  return Array.isArray(value) ? value.filter(isJson) : [];
}

function webAddress(value: string | undefined): string | undefined {
  return value !== undefined &&
    /^https?:$/.test(URL.parse(value)?.protocol ?? "")
    ? value
    : undefined;
}

function dayOf(value: string | undefined): string | undefined {
  const day = value?.slice(0, 10);
  return day !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : undefined;
}

function deadlineOf(from: Json | undefined): string | undefined {
  const date = object(object(from, "deadline"), "date");
  const { year, month, day } = date ?? {};
  if (
    typeof year !== "number" ||
    typeof month !== "number" ||
    typeof day !== "number"
  )
    return undefined;
  return [
    String(year).padStart(4, "0"),
    String(month).padStart(2, "0"),
    String(day).padStart(2, "0"),
  ].join("-");
}

const surfaces: Readonly<Record<string, string>> = {
  DOCUMENT: "document",
  SPACE: "space",
};

function taskOf(from: Json): Task | undefined {
  const id = text(from, "id");
  const updated = text(from, "updated");
  if (id === undefined || updated === undefined) return undefined;
  const assignment = object(from, "assignmentInfo");
  const surface = text(assignment, "surfaceType") ?? "";
  const done = from["status"] === "completed";
  return {
    id,
    updated,
    done,
    etag: text(from, "etag"),
    title: text(from, "title") ?? "",
    notes: text(from, "notes") ?? "",
    completed: done ? text(from, "completed") : undefined,
    due: dayOf(text(from, "due")),
    deadline: deadlineOf(from),
    parent: text(from, "parent"),
    hidden: from["hidden"] === true,
    deleted: from["deleted"] === true,
    url: webAddress(text(from, "webViewLink")),
    links: items(from, "links").map((one) => {
      const type = text(one, "type");
      const description = text(one, "description");
      const url = webAddress(text(one, "link"));
      return {
        ...(type !== undefined && { type }),
        ...(description !== undefined && { description }),
        ...(url !== undefined && { url }),
      };
    }),
    assigned:
      assignment === undefined
        ? undefined
        : {
            from: surfaces[surface] ?? surface.toLowerCase(),
            url: webAddress(text(assignment, "linkToTask")),
          },
  };
}

function listOf(from: Json): TaskList | undefined {
  const id = text(from, "id");
  const updated = text(from, "updated");
  return id === undefined || updated === undefined
    ? undefined
    : { id, updated, title: text(from, "title") ?? "" };
}

function read<T>(body: unknown, as: (from: Json) => T | undefined): T {
  const found = isJson(body) ? as(body) : undefined;
  if (found === undefined)
    throw new GoogleError(
      "Google answered without what was asked for",
      "passing",
    );
  return found;
}

interface Page<T> {
  readonly all: readonly T[];
  readonly next: string | undefined;
}

function pageOf<T>(body: unknown, as: (from: Json) => T | undefined): Page<T> {
  return read(body, (from) => ({
    all: items(from, "items").flatMap((one) => as(one) ?? []),
    next: text(from, "nextPageToken"),
  }));
}

export const listsPage = (body: unknown): Page<TaskList> =>
  pageOf(body, listOf);
export const tasksPage = (body: unknown): Page<Task> => pageOf(body, taskOf);

export function isGone(error: unknown): boolean {
  return error instanceof GoogleError && error.status === 404;
}

async function orGone<T>(asked: Promise<T>): Promise<T | undefined> {
  try {
    return await asked;
  } catch (error) {
    if (isGone(error)) return undefined;
    throw error;
  }
}

function listPath(list: string): string {
  return `/users/@me/lists/${encodeURIComponent(list)}`;
}

function taskPath(list: string, task?: string): string {
  const all = `/lists/${encodeURIComponent(list)}/tasks`;
  return task === undefined ? all : `${all}/${encodeURIComponent(task)}`;
}

export const listsPath = "/users/@me/lists?maxResults=1000";

export function tasksPath(list: string, wanted: Wanted): string {
  const query = new URLSearchParams({
    maxResults: String(pageSize),
    showAssigned: "true",
    showCompleted: "true",
    ...(wanted !== "visible" && { showHidden: "true", showDeleted: "true" }),
    ...(typeof wanted === "object" && { updatedMin: wanted.since }),
  });
  return `${taskPath(list)}?${query.toString()}`;
}

export class TasksApi {
  constructor(
    private readonly google: Google,
    private readonly base: string,
  ) {}

  private send(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: Json,
    etag?: string,
  ): Promise<unknown> {
    return this.google.json(`${this.base}${path}`, {
      method,
      headers: {
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...(etag !== undefined && { "If-Match": etag }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }

  private async pages<T>(
    path: string,
    pageIn: (body: unknown) => Page<T>,
  ): Promise<T[]> {
    const all: T[] = [];
    let token: string | undefined;
    for (let asked = 0; asked < mostPages; asked += 1) {
      const body = await this.send(
        "GET",
        token === undefined
          ? path
          : `${path}&pageToken=${encodeURIComponent(token)}`,
      );
      const page = pageIn(body);
      all.push(...page.all);
      token = page.next;
      if (token === undefined) return all;
    }
    throw new GoogleError("Google kept answering pages", "passing");
  }

  /** Every account has a default list, so none at all is an answer gone wrong. */
  async lists(): Promise<TaskList[]> {
    const lists = await this.pages(listsPath, listsPage);
    if (lists.length === 0)
      throw new GoogleError("Google answered no task lists at all", "passing");
    return lists;
  }

  /** `undefined` where Google no longer has it. */
  list(id: string): Promise<TaskList | undefined> {
    return this.listAt(listPath(id));
  }

  defaultList(): Promise<TaskList | undefined> {
    return this.listAt("/users/@me/lists/@default");
  }

  private listAt(path: string): Promise<TaskList | undefined> {
    return orGone(this.send("GET", path).then((body) => read(body, listOf)));
  }

  async createList(title: string): Promise<TaskList> {
    return read(await this.send("POST", "/users/@me/lists", { title }), listOf);
  }

  async renameList(id: string, title: string): Promise<TaskList> {
    return read(await this.send("PATCH", listPath(id), { title }), listOf);
  }

  async deleteList(id: string): Promise<void> {
    await orGone(this.send("DELETE", listPath(id)));
  }

  /** `undefined` where Google no longer has the list. */
  tasks(list: string, wanted: Wanted): Promise<Task[] | undefined> {
    return orGone(this.pages(tasksPath(list, wanted), tasksPage));
  }

  /** `undefined` where this list does not have it, which another one may. */
  task(list: string, id: string): Promise<Task | undefined> {
    return orGone(
      this.send("GET", taskPath(list, id)).then((body) => read(body, taskOf)),
    );
  }

  async createTask(
    list: string,
    body: Json,
    parent: string | undefined,
  ): Promise<Task> {
    const query =
      parent === undefined ? "" : `?parent=${encodeURIComponent(parent)}`;
    return read(
      await this.send("POST", `${taskPath(list)}${query}`, body),
      taskOf,
    );
  }

  async changeTask(list: string, task: Task, body: Json): Promise<Task> {
    return read(
      await this.send("PATCH", taskPath(list, task.id), body, task.etag),
      taskOf,
    );
  }

  /** Without a parent the task goes to the top level of its list. */
  async moveTask(list: string, task: Task, to: Place): Promise<Task> {
    const query = new URLSearchParams({
      ...(to.parent !== undefined && { parent: to.parent }),
      ...(to.list !== undefined &&
        to.list !== list && { destinationTasklist: to.list }),
    });
    return read(
      await this.send(
        "POST",
        `${taskPath(list, task.id)}/move?${query.toString()}`,
        undefined,
        task.etag,
      ),
      taskOf,
    );
  }

  /** `false` where this list no longer has it, which another one may. */
  async deleteTask(list: string, task: Task): Promise<boolean> {
    const took = this.send(
      "DELETE",
      taskPath(list, task.id),
      undefined,
      task.etag,
    ).then(() => true);
    return (await orGone(took)) ?? false;
  }
}
