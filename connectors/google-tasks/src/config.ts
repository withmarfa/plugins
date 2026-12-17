import type { SettingsDeclaration } from "@withmarfa/connector";
import { googleSettings, googleSignIn } from "@withmarfa/google";
import listDefinition from "./google.tasks.list.json" with { type: "json" };
import taskDefinition from "./google.tasks.task.json" with { type: "json" };

export const name = "google-tasks";
export const source = "google-tasks";
export const taskType = taskDefinition.id;
export const listType = listDefinition.id;
export const inCollection = "in-collection";
export const childOf = "child-of";

export const tasksScope = "https://www.googleapis.com/auth/tasks";
export const needs = {
  plugin: name,
  source,
  scopes: [tasksScope],
  types: [taskType, listType],
};
export const signIn = googleSignIn([tasksScope]);

export const settings = [
  ...googleSettings,
  {
    name: "google_tasks_confirm_deletes",
    label: "Confirmation of deletes that wait",
    kind: "text",
  },
  {
    name: "google_tasks_confirm_archives",
    label: "Confirmation of a held batch of archives",
    kind: "text",
  },
  {
    name: "google_tasks_read_only",
    label: "Read only, so nothing changes in Google Tasks",
    kind: "boolean",
    default: false,
  },
] as const satisfies SettingsDeclaration;
export type Settings = typeof settings;

export const taskFields = [
  "task_id",
  "title",
  "body",
  "status",
  "completed_at",
  "due_at",
  "precision",
  "timezone",
  "deadline",
  "url",
  "links",
  "assigned_from",
  "assigned_url",
  "list_id",
] as const;

export const taskReadOnly = [
  "url",
  "links",
  "assigned_from",
  "assigned_url",
  "list_id",
] as const;

export const listFields = ["list_id", "title", "is_default"] as const;
