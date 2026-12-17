import { setTimeout as wait } from "node:timers/promises";
import type { PacerClock } from "@withmarfa/connector/pacer";
import { thumbnailFromAddress } from "@withmarfa/connector/thumbnails";
import {
  changesFrom,
  groupsFrom,
  isShown,
  Pace,
  type Contact,
  type Group,
} from "./api.js";

const leastWaitMs = 60_000;

interface Outside {
  readonly clock?: PacerClock;
  readonly picture?: typeof thumbnailFromAddress;
}

const titles = (groups: Iterable<Group>): string =>
  JSON.stringify(
    [...groups]
      .filter(isShown)
      .map(({ id, title }) => [id, title])
      .sort(),
  );

/** What a process knows of Google between its runs. */
export class Memory {
  readonly pace: Pace;
  readonly picture: typeof thumbnailFromAddress;
  /** Groups that Google itself said are gone. */
  readonly goneGroups = new Set<string>();
  private readonly clock: PacerClock | undefined;
  private token: string | undefined;
  private groups: ReadonlyMap<string, Group> = new Map();
  private askedAt = 0;
  // How the connector's own last write left each contact.
  private readonly own = new Map<string, Pick<Contact, "etag" | "updated">>();
  private readonly removed = new Set<string>();
  private readonly made = new Map<string, number>();

  constructor({ clock, picture }: Outside = {}) {
    this.clock = clock;
    this.pace = new Pace(clock);
    this.picture = picture ?? thumbnailFromAddress;
  }

  async sleep(ms: number, signal: AbortSignal): Promise<void> {
    await (this.clock?.sleep(ms, signal) ?? wait(ms, undefined, { signal }));
  }

  /** `groups` goes on changing with the writes of the run. */
  read(
    token: string | undefined,
    groups: ReadonlyMap<string, Group>,
    now: number,
  ): void {
    this.token = token;
    this.groups = groups;
    this.askedAt = now;
  }

  wrote({ etag, id, updated }: Contact): void {
    this.own.set(id, { etag, updated });
  }

  /** When the connector's own last write to the contact was. */
  wroteAt(id: string): string | undefined {
    return this.own.get(id)?.updated;
  }

  deleted(id: string): void {
    this.removed.add(id);
    this.own.delete(id);
  }

  makes(id: string, now: number): void {
    this.made.set(id, now);
  }

  /** Google settles in a second or two, so a 404 for something this new says nothing. */
  isNew(id: string, now: number): boolean {
    const at = this.made.get(id);
    if (at === undefined) return false;
    if (now - at < leastWaitMs) return true;
    this.made.delete(id);
    return false;
  }

  /** Whether someone changed something in Google since the last whole run. */
  async changed(
    now: number,
    ask: (path: string) => Promise<unknown>,
  ): Promise<boolean> {
    if (this.token === undefined || now - this.askedAt < leastWaitMs)
      return false;
    this.askedAt = now;
    const found = await changesFrom(ask, this.token);
    return (
      found === undefined ||
      found.all.some(({ id, etag, deleted }) =>
        deleted ? !this.removed.has(id) : this.own.get(id)?.etag !== etag,
      ) ||
      titles(await groupsFrom(ask)) !== titles(this.groups.values())
    );
  }
}
