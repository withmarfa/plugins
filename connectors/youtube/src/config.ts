import type { SettingsDeclaration } from "@withmarfa/connector";
import { googleSettings, googleSignIn } from "@withmarfa/google";
import channelDefinition from "./youtube.channel.json" with { type: "json" };
import playlistDefinition from "./youtube.playlist.json" with { type: "json" };
import videoDefinition from "./youtube.video.json" with { type: "json" };

export const name = "youtube";
export const source = "youtube";
export const videoType = videoDefinition.id;
export const channelType = channelDefinition.id;
export const playlistType = playlistDefinition.id;
export const inCollection = "in-collection";

export const youtubeScope = "https://www.googleapis.com/auth/youtube.readonly";
export const needs = {
  plugin: name,
  source,
  scopes: [youtubeScope],
  types: [videoType, channelType, playlistType],
};
export const signIn = googleSignIn([youtubeScope]);

export const settings = [
  ...googleSettings,
  {
    name: "youtube_confirm_archives",
    label: "Confirmation of a held batch of archives",
    kind: "text",
  },
] as const satisfies SettingsDeclaration;
export type Settings = typeof settings;

export const videoFields = [
  "video_id",
  "channel_id",
  "liked_at",
  "privacy",
  "unavailable",
  "title",
  "body",
  "author",
  "url",
  "published_at",
  "image_url",
  "thumbnail",
  "duration",
  "language",
  "medium",
] as const;

export const channelFields = [
  "channel_id",
  "handle",
  "subscribed_at",
  "title",
  "body",
  "url",
  "image_url",
  "thumbnail",
  "medium",
] as const;

export const playlistFields = [
  "playlist_id",
  "playlist_type",
  "privacy",
  "title",
  "description",
  "url",
  "image_url",
  "thumbnail",
] as const;

/** The playlist YouTube keeps a person's likes in; the same for every account. */
export const likedId = "LL";

export const maxIds = 50;
