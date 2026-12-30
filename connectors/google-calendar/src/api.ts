import { GoogleError, type Google } from "@withmarfa/google";

export type Json = Readonly<Record<string, unknown>>;

export function isJson(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function text(from: Json | undefined, key: string): string | undefined {
  const value = from?.[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function flag(from: Json | undefined, key: string): boolean | undefined {
  const value = from?.[key];
  return typeof value === "boolean" ? value : undefined;
}

export function object(from: Json | undefined, key: string): Json | undefined {
  const value = from?.[key];
  return isJson(value) ? value : undefined;
}

export function list(from: Json | undefined, key: string): unknown[] {
  const value = from?.[key];
  return Array.isArray(value) ? (value as unknown[]) : [];
}

export interface Listing {
  readonly items: Json[];
  readonly syncToken: string | undefined;
}

const mostPages = 10_000;

export class CalendarApi {
  constructor(
    private readonly google: Google,
    private readonly base: string,
  ) {}

  private async get(path: string, query: Record<string, string>) {
    const url = new URL(`${this.base}${path}`);
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }
    const body = await this.google.json(url);
    if (!isJson(body)) {
      throw new GoogleError("Google answered an empty page", "passing");
    }
    return body;
  }

  private async pages(
    path: string,
    query: Record<string, string>,
  ): Promise<Listing> {
    const items: Json[] = [];
    let token: string | undefined;
    for (let page = 0; page < mostPages; page += 1) {
      const body = await this.get(path, {
        ...query,
        ...(token !== undefined && { pageToken: token }),
      });
      for (const item of list(body, "items"))
        if (isJson(item)) items.push(item);
      token = text(body, "nextPageToken");
      if (token === undefined) {
        return { items, syncToken: text(body, "nextSyncToken") };
      }
    }
    throw new GoogleError("Google kept answering pages", "passing");
  }

  calendars(): Promise<Listing> {
    return this.pages("/users/me/calendarList", {
      showHidden: "true",
      maxResults: "250",
    });
  }

  async calendar(calendarId: string): Promise<Json | "gone"> {
    try {
      return await this.get(
        `/users/me/calendarList/${encodeURIComponent(calendarId)}`,
        {},
      );
    } catch (error) {
      if (isGone(error)) return "gone";
      throw error;
    }
  }

  // Deleted events are always asked for: a read since a sync token must have them.
  // A token Google no longer holds answers 410, which throws.
  events(calendarId: string, syncToken?: string): Promise<Listing> {
    return this.pages(`/calendars/${encodeURIComponent(calendarId)}/events`, {
      singleEvents: "false",
      showDeleted: "true",
      maxResults: "2500",
      ...(syncToken !== undefined && { syncToken }),
    });
  }

  async event(calendarId: string, eventId: string): Promise<Json | "gone"> {
    const found = await this.lookUp(calendarId, eventId);
    return found === "deleted" || found === "not found" ? "gone" : found;
  }

  /**
   * `event`, told apart where Google shows none: a 410 is a deleted event, and
   * a 404 can also be one the account has lost access to.
   */
  async lookUp(
    calendarId: string,
    eventId: string,
  ): Promise<Json | "deleted" | "not found"> {
    try {
      return await this.get(this.eventPath(calendarId, eventId), {});
    } catch (error) {
      if (!isGone(error)) throw error;
      return error instanceof GoogleError && error.status === 410
        ? "deleted"
        : "not found";
    }
  }

  private async write(
    method: "POST" | "PATCH" | "DELETE",
    path: string,
    query: Record<string, string>,
    body?: Json,
    etag?: string,
  ): Promise<Json | undefined> {
    const url = new URL(`${this.base}${path}`);
    // Google never emails guests about a change Marfa makes.
    url.searchParams.set("sendUpdates", "none");
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (etag !== undefined) headers["If-Match"] = etag;
    const answer = await this.google.json(url, {
      method,
      headers,
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return isJson(answer) ? answer : undefined;
  }

  private eventPath(calendarId: string, eventId?: string): string {
    const events = `/calendars/${encodeURIComponent(calendarId)}/events`;
    return eventId === undefined
      ? events
      : `${events}/${encodeURIComponent(eventId)}`;
  }

  // 409 `duplicate` where the calendar already holds the id, live or deleted (Calendar API v3, live check 2026-12-05;
  // the errors guide names it, the `insert` reference does not).
  // The create's own id is how a lost answer is found again: do not replace it with an id Google makes.
  async insert(calendarId: string, event: Json): Promise<Json> {
    const made = await this.write(
      "POST",
      this.eventPath(calendarId),
      {},
      event,
    );
    if (made === undefined) {
      throw new GoogleError("Google answered an empty event", "passing");
    }
    return made;
  }

  // 412 where `If-Match` holds a stale etag (live calendar, 2026-12-05). The reason is `failedPrecondition` for `patch`
  // and `conditionNotMet` for `delete` and `move`, so test the status alone.
  async patch(
    calendarId: string,
    eventId: string,
    fields: Json,
    etag: string | undefined,
  ): Promise<Json> {
    const changed = await this.write(
      "PATCH",
      this.eventPath(calendarId, eventId),
      {},
      fields,
      etag,
    );
    if (changed === undefined) {
      throw new GoogleError("Google answered an empty event", "passing");
    }
    return changed;
  }

  // Whether Google took the delete: `false` where it shows no such event.
  async remove(
    calendarId: string,
    eventId: string,
    etag: string | undefined,
  ): Promise<boolean> {
    try {
      await this.write(
        "DELETE",
        this.eventPath(calendarId, eventId),
        {},
        undefined,
        etag,
      );
      return true;
    } catch (error) {
      if (isGone(error)) return false;
      throw error;
    }
  }

  // A stale `If-Match` answers 412 `conditionNotMet` (live calendar, 2026-12-05), though the move page names no `If-Match`.
  async move(
    calendarId: string,
    eventId: string,
    destination: string,
    etag: string | undefined,
  ): Promise<Json> {
    const moved = await this.write(
      "POST",
      `${this.eventPath(calendarId, eventId)}/move`,
      { destination },
      undefined,
      etag,
    );
    if (moved === undefined) {
      throw new GoogleError("Google answered an empty event", "passing");
    }
    return moved;
  }

  async occurrence(
    calendarId: string,
    seriesId: string,
    originalStart: string,
  ): Promise<Json[]> {
    try {
      const { items } = await this.pages(
        `${this.eventPath(calendarId, seriesId)}/instances`,
        { showDeleted: "true", originalStart, maxResults: "2500" },
      );
      return items;
    } catch (error) {
      if (isGone(error)) return [];
      throw error;
    }
  }

  // A description can hold 8 KB, so each is asked for only where it's needed.
  async inventory(
    calendarId: string,
    withDescriptions = false,
  ): Promise<Json[]> {
    try {
      const { items } = await this.pages(this.eventPath(calendarId), {
        singleEvents: "false",
        showDeleted: "true",
        maxResults: "2500",
        fields: `items(id,etag,updated,status,summary,recurringEventId,originalStartTime,start,end,location,eventType,locked,organizer,attendees${withDescriptions ? ",description" : ""}),nextPageToken`,
      });
      return items;
    } catch (error) {
      if (isGone(error)) return [];
      throw error;
    }
  }

  async cancelled(
    calendarId: string,
    seriesId: string,
    from: string,
    to: string,
  ): Promise<Json[]> {
    const path = `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(seriesId)}/instances`;
    try {
      const { items } = await this.pages(path, {
        showDeleted: "true",
        maxResults: "2500",
        timeMin: from,
        timeMax: to,
        fields:
          "items(id,status,recurringEventId,originalStartTime),nextPageToken",
      });
      return items.filter((item) => item["status"] === "cancelled");
    } catch (error) {
      if (isGone(error)) return [];
      throw error;
    }
  }
}

export function isGone(error: unknown): boolean {
  return (
    error instanceof GoogleError &&
    (error.status === 404 || error.status === 410)
  );
}

export function tokenExpired(error: unknown): boolean {
  return error instanceof GoogleError && error.status === 410;
}
