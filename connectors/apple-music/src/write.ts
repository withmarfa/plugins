import { createHash } from "node:crypto";
import {
  AccountsChanged,
  BridgeConflict,
  BridgeNotFound,
  BridgeOutcomeUnknown,
  BridgeRefused,
  BridgeRejected,
  BridgeUnavailable,
  BridgeUnreachable,
  NotTheBridge,
} from "@withmarfa/apple-bridge";
import {
  Declined,
  judgeBatch,
  LinkTaken,
  overHold,
  Refused,
  Unreachable,
  type Change,
  type Entry,
  type Item,
  type JsonValue,
  type KeptBatch,
  type OutboundIntent,
  type PreflightContext,
  type RunContext,
  type State,
  type WatchContext,
} from "@withmarfa/connector";
import {
  answerOf,
  type Answer,
  type Library,
  type Playlist,
} from "./library.js";
import {
  albumType,
  childOf,
  folderType,
  inCollection,
  musicRating,
  playlistEntry,
  playlistType,
  readOnlyReasonOf,
  songEntry,
  songType,
  untitledPlaylist,
} from "./rows.js";
import { sessionFor, type Membership, type Session } from "./session.js";
import type { Settings } from "./settings.js";

export type WriteContext = WatchContext<Settings>;

const linkFields: Readonly<Record<string, string>> = {
  [songType.id]: "song_id",
  [albumType.id]: "album_id",
  [playlistType.id]: "playlist_id",
  [folderType.id]: "folder_id",
};

function textOf(item: Item, key: string): string | undefined {
  const value = item.properties[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function linkOf(item: Item): string | undefined {
  const field = linkFields[item.type];
  return field === undefined ? undefined : textOf(item, field);
}

function named(item: Item): string {
  return `"${textOf(item, "title") ?? item.id}"`;
}

const playlistNamed = (playlist: Playlist): string =>
  `"${playlist.name === null || playlist.name === "" ? untitledPlaylist : playlist.name}"`;

// A UUID made from its parts, so the same write sent again carries the same `request`.
function uuidFor(...parts: readonly string[]): string {
  const digest = createHash("sha1").update(parts.join("\u0000")).digest("hex");
  const variant = ((parseInt(digest[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  const hex = `${digest.slice(0, 12)}5${digest.slice(13, 16)}${variant}${digest.slice(17, 32)}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const declinedCodes = new Set([
  "read_only_playlist",
  "outside_limit",
  "song_not_in_library",
  "duplicate_songs",
  "folder_not_found",
  "cannot_leave_folder",
]);

// Codes that say Music holds something other than this run read.
const rereadCodes = new Set(["song_not_found", "order_mismatch"]);

function answerFor(error: unknown, item: Item): unknown {
  if (
    error instanceof BridgeRefused ||
    error instanceof AccountsChanged ||
    error instanceof NotTheBridge ||
    error instanceof BridgeUnreachable
  )
    return error;
  if (error instanceof LinkTaken) return new Refused(error.message);
  if (error instanceof BridgeConflict)
    return new Unreachable(
      `${named(item)} changed in Music since it was read, so the next run reads it again`,
    );
  if (error instanceof BridgeOutcomeUnknown)
    return new Unreachable(
      `The Apple bridge didn't say whether Music took the change to ${named(item)}, so the next run reads Music and sends what is missing`,
    );
  if (error instanceof BridgeNotFound)
    return new Unreachable(
      `Music no longer holds ${named(item)}, so the next read archives it`,
    );
  if (error instanceof BridgeUnavailable)
    return new Unreachable(error.message, {
      scope: `apple-bridge-${error.reason}`,
    });
  if (error instanceof BridgeRejected) {
    if (declinedCodes.has(error.code))
      return new Declined(
        `Music doesn't take this change to ${named(item)}: ${error.message}`,
      );
    if (rereadCodes.has(error.code))
      return new Unreachable(
        `Music holds ${named(item)} otherwise than this run read, so the next run reads it again`,
      );
    return new Refused(error.message);
  }
  return error;
}

// What the change to `item` waits for. Throws what no wait settles.
function waitingFor(error: unknown, item: Item): Unreachable {
  const met = answerFor(error, item);
  if (met instanceof Unreachable) return met;
  throw met;
}

async function guarded<T>(item: Item, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw answerFor(error, item);
  }
}

function notKept(item: Item): Unreachable {
  return new Unreachable(
    `Music didn't show the change to ${named(item)} when the Apple bridge read it back, so the next run reads Music and sends what is missing`,
  );
}

// When the bridge made each playlist that Music's library hasn't listed yet.
const unlistedKey = "unlisted_playlists";
// One not listed by then was deleted in Music before it could be.
const listedWithinMs = 60 * 60_000;

const unlistedIn = (state: State): Readonly<Record<string, number>> =>
  (state.get(unlistedKey) as Record<string, number> | undefined) ?? {};

function awaitListing(state: State, id: string): void {
  state.setFromRead(unlistedKey, { ...unlistedIn(state), [id]: Date.now() });
}

// The playlists the bridge made that Music's library doesn't list yet. Called
// once the library is read, so the writes after it find only those in the state.
export function unlisted(state: State, library: Library): string[] {
  const made = Object.entries(unlistedIn(state));
  if (made.length === 0) return [];
  const listed = new Set(library.playlists.map((one) => one.id));
  const left = made.filter(
    ([id, at]) => !listed.has(id) && Date.now() - at < listedWithinMs,
  );
  state.setFromRead(unlistedKey, Object.fromEntries(left));
  return left.map(([id]) => id);
}

const isUnlisted = (link: string, { state }: WriteContext): boolean =>
  Object.hasOwn(unlistedIn(state), link);

function notListed(playlist: Item): Unreachable {
  return new Unreachable(
    `Music's library doesn't list the playlist ${named(playlist)} yet, so changes to it and its songs wait`,
    { scope: `apple-music-playlist:${linkOf(playlist) ?? playlist.id}` },
  );
}

export function carry(
  change: Change,
  context: WriteContext,
): Promise<Entry | undefined> {
  const session = sessionFor(context);
  return guarded(change.item, () =>
    change.item.type === playlistType.id
      ? carriedPlaylist(change, context, session)
      : carriedSong(change, context, session),
  );
}

export function remake(
  change: Change,
  context: WriteContext,
): Promise<boolean> {
  const session = sessionFor(context);
  return guarded(change.item, () => remade(change, context, session));
}

// Music has no archive, so only what changed beside such a move goes there.
const isArchiveAlone = (change: Change): boolean =>
  (change.kind === "archived" ||
    (change.kind === "restored" && change.was === "archived")) &&
  change.changed.size === 0 &&
  change.connections === undefined &&
  change.favorite === undefined;

function noLongerHeld({ item, kind }: Change): Declined | Unreachable {
  const gone = `Music no longer holds ${named(item)}`;
  return item.state === "active" && kind !== "restored"
    ? new Unreachable(`${gone}, so the next read archives it`)
    : new Declined(`${gone}, so what changed stays in Marfa`, { leave: true });
}

async function carriedSong(
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  if (kind === "created")
    throw new Declined(
      `Marfa can't add ${named(item)} to Music: songs come from the Music library. Add it in Music, or make it a core.media.song to keep it in Marfa only.`,
    );
  if (kind === "trashed" || kind === "purged")
    throw new Declined(
      `Marfa never deletes ${named(item)} from the Music library, so it stays there. Delete it in Music to remove it.`,
    );
  if (isArchiveAlone(change)) return undefined;
  const link = linkOf(item);
  if (link === undefined) return undefined;
  await session.library();
  const song = session.song(link);
  if (song === undefined) {
    if (kind === "restored" && change.was !== "archived")
      context.log.condition(
        `apple-music-declined:${item.id}`,
        `Music no longer holds ${named(item)}, so Marfa can't bring it back there`,
      );
    throw noLongerHeld(change);
  }
  const refused: string[] = [];
  const plan = await membership(change, link, context, session, refused);
  let wrote = plan.took;
  const entry = (): Entry =>
    songEntry(session.song(link) ?? song, session.places(), session.albums());
  // What one playlist takes goes though another's part must wait: one value
  // confirms the removals of one playlist.
  const place = async (): Promise<void> => {
    let { waits } = plan;
    for (const step of plan.steps)
      try {
        if (await sent(step, link, context, session, refused)) wrote = true;
      } catch (error) {
        waits = waitingFor(error, item);
      }
    if (waits === undefined) return;
    throw new Unreachable(waits.message, {
      ...(waits.scope !== undefined && { scope: waits.scope }),
      ...(wrote && { connections: entry().connections }),
    });
  };
  if (plan.waits !== undefined) await place();

  const wanted: { favorite?: boolean; disliked?: boolean; rating?: number } =
    {};
  if (change.favorite !== undefined) wanted.favorite = change.favorite;
  if (change.changed.has("disliked"))
    wanted.disliked = item.properties["disliked"] === true;
  if (change.changed.has("rating"))
    wanted.rating = musicRating(item.properties["rating"]);
  if (Object.keys(wanted).length > 0) {
    if (!song.inLibrary)
      refused.push(
        "its love, dislike and rating, since it isn't in your library and Music keeps none for it",
      );
    else if (wanted.favorite === true && wanted.disliked === true)
      refused.push(
        "its love and dislike together, since Music doesn't keep both on one song",
      );
    else {
      const body = {
        request: uuidFor(item.id, "song", song.etag, JSON.stringify(wanted)),
        etag: song.etag,
        ...wanted,
      };
      const answer = answerOf(
        await session.bridge.send(`/v1/music/songs/${link}/change`, body),
      );
      session.took(answer);
      if (answer.applied) wrote = true;
      else
        refused.push(
          "its love, dislike and rating, which Music didn't keep when the Apple bridge read them back",
        );
    }
  }

  await place();

  if (refused.length > 0) {
    const reason = `Marfa can't change ${[...new Set(refused)].join("; ")}.`;
    if (!wrote)
      throw new Declined(
        `Music doesn't take this change to ${named(item)}: ${reason}`,
      );
    context.log.condition(
      `apple-music-declined:${item.id}`,
      `Music took part of the change to ${named(item)}, and Marfa put the rest back: ${reason}`,
    );
  }
  return entry();
}

interface Wanted {
  remove: boolean;
  add: boolean;
  position: number | null;
}

interface Step {
  readonly playlist: Playlist;
  readonly membership: Membership;
  readonly wanted: Wanted;
  readonly body: Record<string, JsonValue>;
  // The playlist's entries as the change leaves them.
  readonly entries: readonly string[];
  readonly adds: readonly string[];
  readonly placing: ReadonlySet<string>;
}

// Leaves room in a change of at most 2,500 steps for the moves of its order.
const maxAdds = 1000;

// One change a playlist for what Marfa changed of `song`'s place in it, built
// from Music's entries as this run holds them.
async function membership(
  change: Change,
  song: string,
  context: WriteContext,
  session: Session,
  refused: string[],
): Promise<{ steps: Step[]; took: boolean; waits?: Unreachable }> {
  const connected = change.connections?.[inCollection];
  if (connected === undefined) return { steps: [], took: false };
  const byPlaylist = new Map<string, Wanted>();
  const want = (target: Item): Wanted | undefined => {
    if (target.type === albumType.id) {
      refused.push("the album it is on, which Music sets from the song");
      return undefined;
    }
    const link = linkOf(target);
    if (target.type !== playlistType.id || link === undefined) return undefined;
    if (isUnlisted(link, context)) throw notListed(target);
    const held = byPlaylist.get(link) ?? {
      remove: false,
      add: false,
      position: null,
    };
    byPlaylist.set(link, held);
    return held;
  };
  for (const target of connected.removed) {
    const held = want(target);
    if (held !== undefined) held.remove = true;
  }
  for (const target of connected.added) {
    const held = want(target);
    if (held === undefined) continue;
    held.add = true;
    held.remove = false;
    held.position = target.position;
  }
  for (const { item, position } of connected.moved) {
    const held = want(item);
    if (held !== undefined) held.position = position;
  }
  const steps: Step[] = [];
  let took = false;
  let waits: Unreachable | undefined;
  for (const [link, wanted] of byPlaylist) {
    try {
      const step = await playlistStep(
        link,
        song,
        wanted,
        context,
        session,
        refused,
      );
      if (step === "took") took = true;
      else if (step !== undefined) steps.push(step);
    } catch (error) {
      waits = waitingFor(error, change.item);
    }
  }
  return { steps, took, ...(waits !== undefined && { waits }) };
}

// The change to the playlist `link` names, or "took" where an earlier change
// this run already added `song` to it.
async function playlistStep(
  link: string,
  song: string,
  wanted: Wanted,
  context: WriteContext,
  session: Session,
  refused: string[],
): Promise<Step | "took" | undefined> {
  const playlist = session.playlist(link);
  if (playlist === undefined) {
    refused.push(
      "a playlist Music no longer holds, which the next read archives",
    );
    return undefined;
  }
  const readOnly = readOnlyReasonOf(playlist);
  if (readOnly !== undefined) {
    refused.push(`the playlist ${playlistNamed(playlist)}: ${readOnly}`);
    return undefined;
  }
  const membership = await membershipOf(playlist, context, session);
  if (membership.failed instanceof Declined) {
    refused.push(membership.failed.message);
    return undefined;
  }
  if (membership.failed !== undefined) throw membership.failed;
  const { entries } = playlist;
  const holds = entries.includes(song);
  const twice = new Set(entries).size !== entries.length;
  const atEnd = `its place in ${playlistNamed(playlist)}, which holds a song more than once, so Music put it at the end`;
  if (wanted.add && membership.asked.has(song)) {
    if (!holds) {
      refused.push(
        `its place in ${playlistNamed(playlist)}, which Music didn't add it to`,
      );
      return undefined;
    }
    if (twice && wanted.position !== null) refused.push(atEnd);
    return "took";
  }
  const adding = wanted.add && !holds;
  if (adding && session.song(song)?.inLibrary !== true) {
    refused.push(
      `${playlistNamed(playlist)} gaining the song, since Music adds only songs in your library`,
    );
    return undefined;
  }
  if (twice && wanted.position !== null) {
    if (!adding) {
      refused.push(
        `its place in ${playlistNamed(playlist)}, which holds a song more than once, so a move could take away a copy`,
      );
      return undefined;
    }
    refused.push(atEnd);
  }
  const removing = wanted.remove && holds;
  const adds = [
    ...new Set([
      ...(adding ? [song] : []),
      ...waitingAdds(playlist, membership, session),
    ]),
  ].slice(0, maxAdds);
  const placing = new Set(membership.placed);
  if (wanted.position !== null) placing.add(song);
  for (const one of adds)
    if ((membership.places.get(one) ?? null) !== null) placing.add(one);
  const kept = removing ? entries.filter((one) => one !== song) : entries;
  const after = [...kept, ...adds];
  const order = twice ? after : placed(after, membership.places, placing);
  const reorder = order.join() !== after.join();
  if (!removing && adds.length === 0 && !reorder) {
    for (const one of placing) membership.placed.add(one);
    return undefined;
  }
  const parts = {
    ...(removing && { remove: [song] }),
    ...(adds.length > 0 && { add: adds }),
    ...(reorder && { order }),
  };
  if (removing) await holdRemovals(playlist, membership, context, session);
  return {
    playlist,
    membership,
    wanted,
    body: {
      request: uuidFor(
        playlist.id,
        "change",
        playlist.etag,
        JSON.stringify(parts),
      ),
      etag: playlist.etag,
      ...parts,
    },
    entries: order,
    adds,
    placing,
  };
}

// The songs Marfa added to the playlist that Music doesn't hold yet, so one
// change takes them all. On a run a change in Marfa started, only those with a
// change waiting: the run read no other song, so Music may have taken it out since.
// Never one Music held at the run's first read, which Music took out since.
function waitingAdds(
  playlist: Playlist,
  membership: Membership,
  session: Session,
): string[] {
  const held = new Set(playlist.entries);
  const mirrored = session.mirrored?.get(playlist.id);
  const { waiting } = session;
  return [...membership.places.keys()].filter(
    (one) =>
      !held.has(one) &&
      mirrored?.has(one) !== true &&
      !membership.asked.has(one) &&
      (waiting === undefined || waiting.has(one)) &&
      session.song(one)?.inLibrary === true,
  );
}

function membershipOf(
  playlist: Playlist,
  context: WriteContext,
  session: Session,
): Promise<Membership> {
  const known = session.memberships.get(playlist.id);
  if (known !== undefined) return known;
  const reading = context
    .members(inCollection, { type: playlistType.id, id: playlist.id })
    .then((rows): Membership => {
      if (rows === undefined) throw unconnected(playlist);
      const places = new Map<string, number | null>();
      const others: string[] = [];
      for (const { item, position } of rows) {
        const link = linkOf(item);
        if (item.type === songType.id && link !== undefined)
          places.set(link, position);
        else others.push(named(item));
      }
      if (others.length > 0) {
        const one = others.length === 1;
        context.log.condition(
          `apple-music-not-carried:${playlist.id}`,
          `The playlist ${playlistNamed(playlist)} holds ${others.slice(0, 3).join(", ")}${others.length > 3 ? ` and ${String(others.length - 3)} more` : ""} in Marfa, which ${one ? "isn't a song" : "aren't songs"} from Music, so Music doesn't get ${one ? "it" : "them"}.`,
        );
      }
      return { places, placed: new Set(), asked: new Set() };
    });
  session.memberships.set(playlist.id, reading);
  return reading;
}

// `songs` with each of `placing` taken out and put back in Marfa's order, after
// the last song before it there; every other song keeps Music's order.
function placed(
  songs: readonly string[],
  places: ReadonlyMap<string, number | null>,
  placing: ReadonlySet<string>,
): string[] {
  const rank = (song: string): number => places.get(song) ?? Infinity;
  const moving = (song: string): boolean =>
    placing.has(song) && rank(song) !== Infinity;
  const at = new Map(songs.map((one, index) => [one, index]));
  const marfa = songs
    .filter((one) => places.has(one))
    .sort((a, b) => rank(a) - rank(b) || (at.get(a) ?? 0) - (at.get(b) ?? 0));
  const order = songs.filter((one) => !moving(one));
  const before = new Set<string>();
  for (const song of marfa) {
    if (moving(song))
      order.splice(order.findLastIndex((one) => before.has(one)) + 1, 0, song);
    before.add(song);
  }
  return order;
}

// Whether Music took `song`'s part of the change. Music not showing the whole
// change when read back declines it for every song the run carries to the
// playlist. A playlist changed in Music since the read is read again, and the
// change worked out from it once more.
async function sent(
  step: Step,
  song: string,
  context: WriteContext,
  session: Session,
  refused: string[],
  again = false,
): Promise<boolean> {
  const { playlist, membership } = step;
  let answer: Answer;
  try {
    answer = answerOf(
      await session.bridge.send(
        `/v1/music/playlists/${playlist.id}/change`,
        step.body,
      ),
    );
  } catch (error) {
    if (error instanceof BridgeConflict && !again) {
      await session.reread();
      const next = await playlistStep(
        playlist.id,
        song,
        step.wanted,
        context,
        session,
        refused,
      );
      if (next === "took") return true;
      return (
        next !== undefined &&
        (await sent(next, song, context, session, refused, true))
      );
    }
    membership.failed =
      error instanceof Error ? error : new Error(String(error));
    throw error;
  }
  session.took(answer);
  const asked = step.entries.filter((one) => !answer.notAdded.includes(one));
  if (!answer.applied || answer.playlist?.entries.join() !== asked.join()) {
    const undone = new Declined(
      `its place in ${playlistNamed(playlist)}, which Music didn't keep when the Apple bridge read it back`,
    );
    membership.failed = undone;
    refused.push(undone.message);
    return false;
  }
  const removals = session.removals.get(playlist.id);
  if (step.wanted.remove && removals !== undefined && "spent" in removals)
    keepRemovals(context.state, playlist.id, removals);
  for (const one of step.adds) membership.asked.add(one);
  for (const one of step.placing) membership.placed.add(one);
  if (answer.notAdded.includes(song)) {
    refused.push(
      `its place in ${playlistNamed(playlist)}, which Music didn't add it to`,
    );
    return false;
  }
  return true;
}

const unconnected = (playlist: Playlist): Unreachable =>
  new Unreachable(
    `the change to the playlist ${playlistNamed(playlist)} waits, since your mapping keeps no songs in playlists in Marfa`,
    { scope: `apple-music-playlist:${playlist.id}` },
  );

type Reading = Pick<
  RunContext<Settings>,
  "env" | "inspect" | "linked" | "state"
>;

// The songs somebody took out of the playlist in Marfa: those the run read there
// that aren't among `members`. One it didn't read may be new in Music.
async function removedFrom(
  playlist: Playlist,
  members: Pick<ReadonlySet<string>, "has">,
  context: Pick<Reading, "inspect">,
  { mirrored, waiting }: Session,
): Promise<string[]> {
  const read = mirrored?.get(playlist.id);
  const missing = [...new Set(playlist.entries)].filter(
    (one) =>
      !members.has(one) &&
      read?.has(one) !== false &&
      (waiting === undefined || waiting.has(one)),
  );
  const removed: string[] = [];
  for (let at = 0; at < missing.length; at += 500) {
    const { items } = await context.inspect(songType.id, {
      links: missing.slice(at, at + 500),
    });
    for (const row of items) {
      const id = textOf(row, "song_id");
      if (id !== undefined && row.state === "active") removed.push(id);
    }
  }
  return removed;
}

const removalsKey = "removals";

const removalsIn = (state: State): Readonly<Record<string, KeptBatch>> =>
  (state.get(removalsKey) as Record<string, KeptBatch> | undefined) ?? {};

function keepRemovals(state: State, playlist: string, kept: KeptBatch): void {
  const others = Object.entries(removalsIn(state)).filter(
    ([id]) => id !== playlist,
  );
  state.setFromRead(
    removalsKey,
    Object.fromEntries([
      ...others,
      ...(Object.keys(kept).length > 0 ? [[playlist, kept] as const] : []),
    ]),
  );
}

// Ends each hold with nothing left to remove, since no change then asks.
export async function endRemovals(
  context: Reading,
  session: Session,
): Promise<void> {
  const { env, state } = context;
  for (const [id, kept] of Object.entries(removalsIn(state))) {
    if (kept.held === undefined) continue;
    const playlist = session.playlist(id);
    if (playlist !== undefined) {
      const connected = await context.linked(
        songType.id,
        inCollection,
        { type: playlistType.id, id },
        { rows: "all" },
      );
      if (connected === undefined) continue;
      const members = new Set(
        connected.rows.map((row) => textOf(row, "song_id")),
      );
      const left = await removedFrom(playlist, members, context, session);
      if (left.length > 0) continue;
    }
    const ended = judgeBatch({
      over: false,
      count: 0,
      members: [],
      given: env.apple_music_confirm_removals,
      kept,
    });
    keepRemovals(state, id, ended.kept);
  }
}

// Holds a run's removals from a playlist where they would take more than 20
// songs and a quarter of it, or more than 100, until the owner confirms them.
async function holdRemovals(
  playlist: Playlist,
  { places }: Membership,
  context: WriteContext,
  session: Session,
): Promise<void> {
  const decided = session.removals.get(playlist.id);
  if (decided instanceof Unreachable) throw decided;
  if (decided !== undefined) return;
  const removing = await removedFrom(playlist, places, context, session);
  const size = new Set(playlist.entries).size;
  const over = overHold(removing.length, size);
  const { ask, kept, gone } = judgeBatch({
    over,
    count: removing.length,
    members: [playlist.id, ...removing],
    given: context.env.apple_music_confirm_removals,
    kept: removalsIn(context.state)[playlist.id],
  });
  keepRemovals(context.state, playlist.id, kept);
  if (ask === undefined) {
    session.removals.set(playlist.id, gone ?? kept);
    return;
  }
  const held = new Unreachable(
    `Marfa would remove ${String(removing.length)} of the ${String(size)} songs in the playlist ${playlistNamed(playlist)} in Music${over ? "" : ", the last of a batch held earlier"}, so none is removed. To remove ${removing.length === 1 ? "it" : "them"}, set apple_music_confirm_removals=${ask} for one run.`,
    { scope: `apple-music-removals:${playlist.id}` },
  );
  session.removals.set(playlist.id, held);
  throw held;
}

interface Making {
  readonly op: "create" | "restore";
  readonly body: Record<string, JsonValue>;
  // The playlist the restore brings back.
  readonly from?: string;
  // What the bridge says Music made, while it isn't linked.
  readonly id?: string;
}

interface Undoing {
  readonly op: "delete";
  readonly id: string;
}

function keptOf(value: JsonValue): Making | Undoing | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const { op, body, from, id } = value as Readonly<Record<string, JsonValue>>;
  if (op === "delete" && typeof id === "string") return { op, id };
  if (
    (op !== "create" && op !== "restore") ||
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    typeof (body as Readonly<Record<string, JsonValue>>)["request"] !== "string"
  )
    return undefined;
  return {
    op,
    body: body as Record<string, JsonValue>,
    ...(typeof from === "string" && { from }),
    ...(typeof id === "string" && { id }),
  };
}

function unknownWrite(item: Item): Refused {
  return new Refused(
    `The write kept for ${named(item)} is not one this connector makes`,
  );
}

// What the run's read leaves for the outbound journal: a playlist an
// unanswered create may have made, which would read in as a twin, and one an
// unfinished create already named.
export async function unclaimed(
  context: Pick<RunContext<Settings>, "pendingOutbound" | "known">,
  library: Library,
): Promise<{ playlists: Set<string>; made: Set<string> }> {
  const playlists = new Set<string>();
  const made = new Set<string>();
  for (const held of context.pendingOutbound()) {
    if (held.acknowledged || held.requestNotApplied === true) continue;
    const kept = keptOf(held.request);
    if (kept === undefined) continue;
    if (kept.op === "delete") {
      playlists.add(kept.id);
      continue;
    }
    if (kept.id !== undefined) {
      made.add(kept.id);
      continue;
    }
    const name =
      kept.op === "create"
        ? kept.body["name"]
        : textOf(held.change.item, "title");
    for (const playlist of library.playlists)
      if (playlist.readOnly === null && (playlist.name ?? "") === name)
        playlists.add(playlist.id);
  }
  // One already linked to a row is that row's.
  if (playlists.size > 0)
    for (const id of await context.known(playlistType.id, [...playlists]))
      playlists.delete(id);
  return { playlists, made };
}

const targetOf = (kept: Making): string =>
  kept.op === "restore" && kept.from !== undefined
    ? `/v1/music/playlists/${kept.from}/restore`
    : "/v1/music/playlists";

interface Settled {
  readonly entry: Entry | undefined;
  // Whether Music holds what it made: `false` when it was deleted since.
  readonly held: boolean;
}

// Sends a kept create or restore, which the bridge makes once for its
// `request`, links the row and answers what Music holds.
async function settle(
  held: OutboundIntent,
  context: WriteContext,
  session: Session,
): Promise<Settled> {
  const { item } = held.change;
  const kept = keptOf(held.request);
  if (kept === undefined || kept.op === "delete") throw unknownWrite(item);
  const target = targetOf(kept);
  const link = async (id: string): Promise<void> => {
    if (kept.id !== id)
      await context.outbound.advance(item.id, held.token, {
        request: { ...kept, id },
        baseline: null,
      });
    awaitListing(context.state, id);
    await context.setLink(item, id, "id");
  };
  let answer: Answer;
  try {
    answer = answerOf(await session.bridge.send(target, kept.body));
  } catch (error) {
    // The same `request` finds what the bridge named, and finishes it.
    if (error instanceof BridgeOutcomeUnknown && error.id !== undefined)
      await link(error.id);
    throw error;
  }
  if (answer.id === undefined)
    throw new Unreachable(
      `The Apple bridge made ${named(item)} without naming it, so the next run asks again`,
    );
  session.took(answer);
  if (answer.made !== "deleted") awaitListing(context.state, answer.id);
  await context.setLink(item, answer.id, "id");
  if (answer.made === "deleted") {
    await context.outbound.acknowledge(item.id, held.token);
    return { entry: undefined, held: false };
  }
  if (!answer.applied)
    context.log.condition(
      `apple-music-not-kept:${item.id}`,
      `Music made ${named(item)}, but holds it otherwise than Marfa asked, as when it changed in Music meanwhile. Marfa and Music each keep what they hold until it changes again.`,
    );
  const { length: missing } = answer.notAdded;
  if (missing > 0)
    context.log.condition(
      `apple-music-not-added:${item.id}`,
      `Music made ${named(item)} without ${String(missing)} of its songs, which ${missing === 1 ? "isn't" : "aren't"} in your library or which Music didn't add`,
    );
  const entry =
    answer.playlist === null ? undefined : playlistEntry(answer.playlist);
  await context.outbound.acknowledge(item.id, held.token, entry);
  return { entry, held: true };
}

function folderOf(change: Change, session: Session): string | null | undefined {
  const connected = change.connections?.[childOf];
  if (connected === undefined) return undefined;
  const [target] = connected.added;
  if (target === undefined)
    return connected.removed.length > 0 ? null : undefined;
  const folder = linkOf(target);
  if (target.type !== folderType.id || folder === undefined) return undefined;
  if (session.folder(folder) === undefined)
    throw new Declined(
      `Music has no folder ${named(target)} to put ${named(change.item)} in`,
    );
  return folder;
}

// `from` is the playlist a restore that found no copy makes again.
function createRequest(
  change: Change,
  session: Session,
  from?: string,
): JsonValue {
  const { item } = change;
  const folder = folderOf(change, session);
  const description = textOf(item, "description");
  const again = [
    ...(change.attempted === undefined ? [] : [change.attempted]),
    ...(change.refused === undefined ? [] : [change.refused]),
    ...(from === undefined ? [] : [from]),
  ];
  return {
    op: "create",
    body: {
      request: uuidFor(item.id, "create", ...again),
      name: textOf(item, "title") ?? untitledPlaylist,
      ...(description !== undefined && { description }),
      ...(typeof folder === "string" && { folder }),
    },
  };
}

async function createPlaylist(
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<Settled> {
  const held = await context.outbound.save(change, {
    request: createRequest(change, session),
    baseline: null,
  });
  return settle(held, context, session);
}

async function carriedPlaylist(
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  // Before anything is sent, a kept write included, so the account guard holds first.
  await session.library();
  const deleting = kind === "trashed" || kind === "purged";
  const held = context.outbound.get(item.id);
  if (held !== undefined) {
    if (held.acknowledged) return undefined;
    return deleting
      ? overtaken(held, context, session)
      : (await settle(held, context, session)).entry;
  }
  if (isArchiveAlone(change)) return undefined;
  const link = linkOf(item);
  if (link === undefined) {
    // Every create is journaled first, so a trash with nothing held has nothing to delete.
    if (deleting) return undefined;
    return (await createPlaylist(change, context, session)).entry;
  }
  const playlist = session.playlist(link);
  if (playlist === undefined && isUnlisted(link, context))
    throw notListed(item);
  if (deleting) {
    if (playlist === undefined) return undefined;
    // The kit doesn't say whether the trash reached Music, so a live playlist
    // may be one made again there, which a purge must not delete.
    if (kind === "purged")
      throw new Declined(
        `Music still holds the playlist ${named(item)}, so Marfa leaves it there`,
      );
    checkWritable(item, playlist);
    await deletePlaylist(item, playlist, session);
    return undefined;
  }
  if (playlist === undefined) throw noLongerHeld(change);
  checkWritable(item, playlist);
  const parts: Record<string, JsonValue> = {};
  if (change.changed.has("title")) {
    const name = textOf(item, "title") ?? untitledPlaylist;
    if (name !== playlist.name) parts["name"] = name;
  }
  if (change.changed.has("description")) {
    const description = textOf(item, "description") ?? "";
    if (description !== (playlist.description ?? ""))
      parts["description"] = description;
  }
  const folder = folderOf(change, session);
  // Music 13.7 doesn't move a playlist from a folder to the top of the library.
  const leaving = folder === null && playlist.folder !== null;
  const leftFolder = `Music can't move ${named(item)} out of a folder to the top of the library, so Marfa put it back in its folder`;
  if (folder !== undefined && folder !== playlist.folder && !leaving)
    parts["folder"] = folder;
  if (Object.keys(parts).length === 0) {
    if (leaving) throw new Declined(leftFolder);
    return playlistEntry(playlist);
  }
  const answer = answerOf(
    await session.bridge.send(`/v1/music/playlists/${link}/change`, {
      request: uuidFor(item.id, "change", playlist.etag, JSON.stringify(parts)),
      etag: playlist.etag,
      ...parts,
    }),
  );
  session.took(answer);
  if (!answer.applied)
    throw new Declined(
      `Music didn't keep the change to ${named(item)} when the Apple bridge read it back`,
    );
  if (leaving)
    context.log.condition(`apple-music-declined:${item.id}`, leftFolder);
  return answer.playlist === null ? undefined : playlistEntry(answer.playlist);
}

function checkWritable(item: Item, playlist: Playlist): void {
  const readOnly = readOnlyReasonOf(playlist);
  if (readOnly !== undefined)
    throw new Declined(
      `Marfa doesn't change ${named(item)} in Music: ${readOnly}`,
    );
}

async function deletePlaylist(
  item: Item,
  playlist: Playlist,
  session: Session,
): Promise<void> {
  try {
    const answer = answerOf(
      await session.bridge.send(`/v1/music/playlists/${playlist.id}/delete`, {
        request: uuidFor(item.id, "delete", playlist.etag),
        etag: playlist.etag,
      }),
    );
    if (!answer.deleted) throw notKept(item);
  } catch (error) {
    // Music holds no trace of it, so nothing is left to delete.
    if (!(error instanceof BridgeNotFound)) throw error;
  }
  session.dropPlaylist(playlist.id);
}

// A trash of a row whose create or restore got no answer: the same request is
// sent again, which the bridge answers with what it made, and that is deleted.
async function overtaken(
  held: OutboundIntent,
  context: WriteContext,
  session: Session,
): Promise<undefined> {
  const { item } = held.change;
  const kept = keptOf(held.request);
  if (kept === undefined) throw unknownWrite(item);
  let token = held.token;
  let id = kept.op === "delete" ? kept.id : undefined;
  if (kept.op !== "delete") {
    const answer = answerOf(
      await session.bridge.send(targetOf(kept), kept.body),
    );
    session.took(answer);
    if (answer.id !== undefined && answer.made !== "deleted") {
      id = answer.id;
      token = (
        await context.outbound.advance(item.id, token, {
          request: { op: "delete", id },
          baseline: null,
        })
      ).token;
    }
  }
  if (id !== undefined) {
    const playlist = session.playlist(id);
    if (playlist !== undefined) await deletePlaylist(item, playlist, session);
  }
  await context.outbound.acknowledge(item.id, token);
  return undefined;
}

// A restored playlist comes back as Music had it: the bridge makes it again
// from the copy it kept when it deleted it. Where it kept none, Marfa no longer
// links any songs to it either, since the read after the delete took them off.
async function remade(
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<boolean> {
  const { item } = change;
  if (item.type !== playlistType.id) return false;
  await session.library();
  let held = context.outbound.get(item.id);
  if (held?.acknowledged === true) return true;
  if (held === undefined) {
    const link = linkOf(item);
    if (link === undefined) return false;
    if (session.playlist(link) !== undefined || isUnlisted(link, context))
      return false;
    const again = change.attempted === undefined ? [] : [change.attempted];
    held = await context.outbound.save(change, {
      request: {
        op: "restore",
        from: link,
        body: { request: uuidFor(item.id, "restore", link, ...again) },
      },
      baseline: null,
    });
  }
  const kept = keptOf(held.request);
  if (kept?.op === "restore")
    try {
      return (await settle(held, context, session)).held;
    } catch (error) {
      if (!(error instanceof BridgeNotFound)) throw error;
      // The 404 says the restore made nothing, so the same write goes on as a create.
      held = await context.outbound.advance(item.id, held.token, {
        request: createRequest(change, session, kept.from),
        baseline: null,
      });
    }
  const made = await settle(held, context, session);
  if (!made.held) return false;
  context.log.condition(
    `apple-music-remade:${item.id}`,
    `The Apple bridge kept no copy of ${named(item)}, so Marfa made it again in Music, empty`,
  );
  return true;
}

interface Deleting {
  readonly id: string;
  readonly trashed: boolean;
}

export async function preflight(
  inventory: {
    readonly purges: readonly Change[];
    readonly trashes: readonly Change[];
  },
  context: PreflightContext<Settings>,
): Promise<void> {
  if (context.env.apple_music_read_only) return;
  if (
    ![...inventory.purges, ...inventory.trashes].some(
      ({ item }) => item.type === playlistType.id,
    )
  )
    return;
  const deletes: Deleting[] = [];
  const lost: string[] = [];
  const session = sessionFor(context);
  const library = await session.library();
  const seen = new Set<string>();
  for (const { item, kind } of [...inventory.purges, ...inventory.trashes]) {
    if (item.type !== playlistType.id || seen.has(item.id)) continue;
    seen.add(item.id);
    const trashed = kind === "trashed";
    const held = context.outbound.get(item.id);
    if (held !== undefined) {
      if (!held.acknowledged && keptOf(held.request) !== undefined)
        deletes.push({ id: item.id, trashed });
      continue;
    }
    const link = linkOf(item);
    const playlist = link === undefined ? undefined : session.playlist(link);
    // A purge of a live playlist is declined, so it deletes nothing.
    if (
      playlist === undefined ||
      !trashed ||
      readOnlyReasonOf(playlist) !== undefined
    )
      continue;
    deletes.push({ id: playlist.id, trashed });
    const borrowed = new Set(
      playlist.entries.filter((one) => session.song(one)?.inLibrary === false),
    ).size;
    if (borrowed > 0)
      lost.push(`${String(borrowed)} in ${playlistNamed(playlist)}`);
  }
  if (deletes.length === 0) return;
  const shown = 10;
  const listed = [
    ...lost.slice(0, shown),
    ...(lost.length > shown
      ? [`more in ${String(lost.length - shown)} other playlists`]
      : []),
  ].join(", ");
  context.holdDeletes({
    vendor: "Apple Music",
    things: "playlists",
    from: [
      {
        where: `in your library${lost.length === 0 ? "" : ` (a restore can't bring back their songs that aren't in your library: ${listed})`}`,
        size: library.playlists.length,
        deletes,
      },
    ],
  });
}
