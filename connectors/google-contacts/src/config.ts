import type { SettingsDeclaration } from "@withmarfa/connector";
import { googleSettings, googleSignIn } from "@withmarfa/google";
import groupDefinition from "./google.contacts.group.json" with { type: "json" };
import personDefinition from "./google.contacts.person.json" with { type: "json" };
import { listFields } from "./lists.js";

export const name = "google-contacts";
export const source = "google-contacts";
export const personType = personDefinition.id;
export const groupType = groupDefinition.id;
export const inCollection = "in-collection";

export const contactsScope = "https://www.googleapis.com/auth/contacts";
export const needs = {
  plugin: name,
  source,
  scopes: [contactsScope],
  types: [personType, groupType],
};
export const signIn = googleSignIn([contactsScope]);

export const settings = [
  ...googleSettings,
  {
    name: "google_contacts_confirm_deletes",
    label: "Confirmation of deletes that wait",
    kind: "text",
  },
  {
    name: "google_contacts_confirm_archives",
    label: "Confirmation of a held batch of archives",
    kind: "text",
  },
  {
    name: "google_contacts_read_only",
    label: "Read only, so nothing changes in Google Contacts",
    kind: "boolean",
    default: false,
  },
] as const satisfies SettingsDeclaration;
export type Settings = typeof settings;

export const mergedFields = listFields.map((one) => one.field);

export const personReadOnly = [
  "image_url",
  "thumbnail",
  "contact_url",
  "updated_in_google_at",
  "original_values",
] as const;

export const personFields = [
  "contact_id",
  "name",
  "given_name",
  "middle_name",
  "family_name",
  "prefix",
  "suffix",
  "phonetic_given_name",
  "phonetic_middle_name",
  "phonetic_family_name",
  "nickname",
  "organization",
  "job_title",
  "department",
  "birthday",
  "birthday_without_year",
  "gender",
  "pronouns",
  "notes",
  ...mergedFields,
  ...personReadOnly,
] as const;

export const groupFields = ["group_id", "title", "built_in"] as const;
