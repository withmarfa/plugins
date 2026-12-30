import {
  defineConnector,
  type ConnectionDefinition,
  type TypeDefinition,
} from "@withmarfa/connector";
import { connectGoogle, type GoogleOptions } from "@withmarfa/google";
import { CalendarApi } from "./api.js";
import {
  calendarDefinition,
  calendarFields,
  calendarListScope,
  calendarType,
  childOf,
  eventDefinition,
  eventDerived,
  eventFields,
  eventReadOnly,
  eventRetired,
  eventType,
  inCalendar,
  needs,
  name,
  settings,
  signIn,
  source,
} from "./config.js";
import { calendarChecks, readCalendars } from "./read.js";
import { carry, preflight, remake, type Writing } from "./write.js";

const connections: ConnectionDefinition[] = [
  {
    id: inCalendar,
    label: "On calendar",
    description: "A Google Calendar event on the calendar it belongs to.",
    cardinality: "many-to-one",
    from_type_constraints: [eventType],
    to_type_constraints: [calendarType],
  },
  {
    id: childOf,
    label: "Child of",
    description:
      "A changed occurrence of a Google Calendar series, beneath the series.",
    cardinality: "many-to-one",
    cascade_on_delete: "cascade",
    from_type_constraints: [eventType],
    to_type_constraints: [eventType],
  },
];

function names(value: string | undefined): Set<string> {
  return new Set(
    (value ?? "")
      .split(/[\s,]+/)
      .map((one) => one.trim())
      .filter((one) => one !== ""),
  );
}

export function connector(options?: GoogleOptions) {
  const base = `${options?.endpoints?.api ?? "https://www.googleapis.com"}/calendar/v3`;
  const now = options?.now ?? Date.now;
  const writing: Writing = { options, base };
  return defineConnector({
    name,
    title: "Google Calendar",
    mark: "simple-icons:googlecalendar",
    maker: "WithMarfa",
    description:
      "Calendars and events of a Google account, read through the Calendar API, with changes to events made in Marfa carried back.",
    source,
    sourceName: "Google Calendar",
    sourceMark: "simple-icons:googlecalendar",
    readme: "connectors/google-calendar/README.md",
    types: [
      {
        name: "calendar",
        direction: "in",
        type: calendarDefinition as TypeDefinition,
        fields: calendarFields,
      },
      {
        name: "event",
        direction: "both",
        type: eventDefinition as TypeDefinition,
        fields: eventFields,
        readOnly: eventReadOnly,
        derived: eventDerived,
        retired: eventRetired,
        agreedBase: true,
        merges: ["recurrence"],
        revive: "delivered",
        comparesBeforeWrite: true,
      },
    ],
    carries: () => [eventType],
    connections,
    onePlace: [inCalendar],
    timedMoves: [inCalendar],
    settings,
    signIn,
    async run(context) {
      const google = connectGoogle(context, needs, options);
      const access = await google.ready();
      if (!access.has(calendarListScope)) {
        context.log.unreached({ prefixes: [...calendarChecks] });
        context.unread(eventType);
        return;
      }
      await readCalendars({
        context,
        api: new CalendarApi(google, base),
        access,
        named: names(context.env.google_calendar_read_only_calendars),
        now,
      });
    },
    onChange: (change, context) => carry(change, context, writing),
    remake: (change, context) => remake(change, context, writing),
    preflight: (inventory, context) =>
      preflight([...inventory.purges, ...inventory.trashes], context, writing),
  });
}
