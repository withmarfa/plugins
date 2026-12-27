import {
  defineConnector,
  type Connector,
  type Item,
  type TypeDefinition,
} from "@withmarfa/connector";
import {
  readForChanged,
  toChangeError,
  type GoogleOptions,
} from "@withmarfa/google";
import {
  groupFields,
  groupType,
  inCollection,
  mergedFields,
  name,
  personFields,
  personReadOnly,
  personType,
  settings,
  signIn,
  source,
  type Settings,
} from "./config.js";
import { finerFields } from "./contact.js";
import groupDefinition from "./google.contacts.group.json" with { type: "json" };
import personDefinition from "./google.contacts.person.json" with { type: "json" };
import { Memory } from "./memory.js";
import { readContacts } from "./read.js";
import { named, sessionFor, type Writing } from "./session.js";
import { carry, preflight, remake } from "./write.js";

function copyCondition(copy: Item): string {
  return `${named(copy)} holds a change to a contact that Google Contacts did not take. Copy what you need into the contact, then put the copy in the bin.`;
}

export function connectorWith(
  options?: GoogleOptions,
  memory = new Memory(),
): Connector<Settings> {
  const base = `${options?.endpoints?.api ?? "https://people.googleapis.com"}/v1`;
  const writing: Writing = { base, options, memory };
  const now = options?.now ?? Date.now;
  return defineConnector({
    name,
    title: "Google Contacts",
    mark: "lucide:contact",
    maker: "WithMarfa",
    marfa: "0.0.145",
    description:
      "The saved contacts and labels of a Google account, kept in step both ways through the Google People API.",
    source,
    sourceName: "Google Contacts",
    sourceMark: "lucide:contact",
    readme: "connectors/google-contacts/README.md",
    types: [
      {
        name: "group",
        direction: "both",
        type: groupDefinition as TypeDefinition,
        fields: groupFields,
        readOnly: ["built_in"],
        holdArchives: true,
      },
      {
        name: "person",
        direction: "both",
        type: personDefinition as TypeDefinition,
        fields: personFields,
        readOnly: personReadOnly,
        derived: ["updated_in_google_at", "thumbnail"],
        finer: finerFields,
        agreedBase: true,
        merges: mergedFields,
        comparesBeforeWrite: true,
        favorite: true,
        revive: true,
        // A second contact in Google would be a duplicate nobody asked for.
        conflictedCopy: { create: false, condition: copyCondition },
        holdArchives: true,
      },
    ],
    connections: [
      {
        id: inCollection,
        label: "In collection",
        cardinality: "many-to-many",
        from_type_constraints: [personType],
        to_type_constraints: [groupType],
      },
    ],
    settings,
    signIn,
    carries: (env) =>
      env.google_contacts_read_only ? [] : [groupType, personType],
    async run(context) {
      try {
        await readContacts(context, await sessionFor(context, writing));
      } catch (error) {
        throw toChangeError(error) ?? error;
      }
    },
    changed: (look) =>
      memory.changed(now(), (path) =>
        readForChanged(look, name, `${base}${path}`, options),
      ),
    onChange: (change, context) => carry(change, context, writing),
    remake: (change, context) => remake(change, context, writing),
    async preflight({ purges, trashes }, context) {
      if (!context.env.google_contacts_read_only)
        await preflight([...purges, ...trashes], context, writing);
    },
  });
}

export const connector = (options?: GoogleOptions): Connector<Settings> =>
  connectorWith(options);
