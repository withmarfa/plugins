import type { Item } from "@withmarfa/connector";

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

export function text(
  item: Item | undefined,
  field: string,
): string | undefined {
  const value = item?.properties[field];
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function number(
  item: Item | undefined,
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
