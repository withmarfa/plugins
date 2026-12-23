import type { HeldRows, Item } from "@withmarfa/connector";

/** A row Marfa holds, or one it refused that may land yet. */
export type Row = Pick<Item, "source_id" | "state" | "properties">;

export function bySourceId({ rows, waiting }: HeldRows): Map<string, Row> {
  const found = new Map<string, Row>();
  for (const row of rows)
    if (row.source_id !== undefined) found.set(row.source_id, row);
  for (const row of waiting)
    if (found.get(row.source_id)?.state !== "active")
      found.set(row.source_id, { ...row, state: "active" });
  return found;
}

/** A row's `source_id`, with the account in it as the shared sign-in's rule says. */
export const videoKey = (account: string, id: string): string =>
  `${account}:video:${id}`;
export const channelKey = (account: string, id: string): string =>
  `${account}:channel:${id}`;
export const playlistKey = (account: string, id: string): string =>
  `${account}:playlist:${id}`;

/** The YouTube ID at the end of a `source_id`. */
export function idOf(key: string): string {
  return key.slice(key.lastIndexOf(":") + 1);
}

export function text(item: Row | undefined, field: string): string | undefined {
  const value = item?.properties[field];
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function number(
  item: Row | undefined,
  field: string,
): number | undefined {
  const value = item?.properties[field];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export const watchUrl = (video: string): string =>
  `https://www.youtube.com/watch?v=${encodeURIComponent(video)}`;
export const channelUrl = (channel: string): string =>
  `https://www.youtube.com/channel/${encodeURIComponent(channel)}`;
export const playlistUrl = (playlist: string): string =>
  `https://www.youtube.com/playlist?list=${encodeURIComponent(playlist)}`;
