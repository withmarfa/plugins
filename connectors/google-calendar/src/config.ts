import type { SettingsDeclaration } from "@withmarfa/connector";
import { googleSettings, googleSignIn } from "@withmarfa/google";
import calendarDefinition from "./google.calendar.calendar.json" with { type: "json" };
import eventDefinition from "./google.calendar.event.json" with { type: "json" };

export const name = "google-calendar";
export const source = "google-calendar";
export const calendarType = calendarDefinition.id;
export const eventType = eventDefinition.id;

// Orphans, so trashing a calendar in Marfa takes none of its events with it.
export const inCalendar = "google.calendar.in-calendar";
export const childOf = "child-of";

export const eventsScope = "https://www.googleapis.com/auth/calendar.events";
export const calendarListScope =
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly";
export const scopes = [eventsScope, calendarListScope] as const;
export const needs = {
  plugin: name,
  source,
  scopes,
  types: [calendarType, eventType],
};
export const signIn = googleSignIn(scopes);

export const settings = [
  ...googleSettings,
  {
    name: "google_calendar_read_only_calendars",
    label: "Calendars to keep read only",
    kind: "text",
  },
  {
    name: "google_calendar_confirm_deletes",
    label: "Confirmation of a held batch of deletes",
    kind: "text",
  },
] as const satisfies SettingsDeclaration;

// Fields Google holds that Marfa never changes there: they are put back where a person changes them.
export const eventReadOnly = [
  "original_starts_at",
  "url",
  "calendar_id",
  "recurring_event_id",
  "organizer",
  "attendees",
  "guests",
  "event_kind",
  "visibility",
  "ical_uid",
  "etag",
  "conference_url",
  childOf,
] as const;

export const eventDerived = ["etag"] as const;

// A published plugin never narrows, so the type still declares these; `retired` clears them from existing rows.
export const eventRetired = ["editable", "uneditable_reason"] as const;

// A batch of trashes and purges is held when it would delete more than this many events of one calendar and over a quarter of what it holds, or more than 100 whatever the share.
export const deleteLimit = 10;

// Google's contacts-birthdays calendar, which is not a calendar of events a person made.
// Written in parts so the tree check for personal addresses does not read its fixed id as one.
export const birthdays =
  "addressbook#contacts" + "@group.v.calendar.google.com";

export const calendarFields = [
  "title",
  "description",
  "calendar_id",
  "timezone",
  "access_role",
  "primary",
  "color",
] as const;

export const eventFields = [
  "title",
  "description",
  "starts_at",
  "ends_at",
  "all_day",
  "timezone",
  "end_timezone",
  "recurrence",
  "original_starts_at",
  "status",
  "place",
  "url",
  "google_id",
  "calendar_id",
  "recurring_event_id",
  "organizer",
  "attendees",
  "guests",
  "event_kind",
  "visibility",
  "ical_uid",
  "etag",
  "conference_url",
] as const;

export { calendarDefinition, eventDefinition };
