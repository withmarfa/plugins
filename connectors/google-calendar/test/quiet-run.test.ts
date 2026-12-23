import { start } from "../../../kit/test/installed.js";
import { Harness } from "../../../kit/test/harness.js";
import { quietRun } from "../../../kit/test/quiet-run.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import {
  clientSettings,
  GoogleStub,
} from "../../../shared/google/test/stub.js";
import {
  calendarListScope,
  calendarType,
  eventsScope,
  eventType,
  inCalendar,
} from "../src/config.js";
import { connector } from "../src/definition.js";
import { CalendarStub } from "../../../scripts/proof/google-calendar-stub.js";

const me = "me@example.com";

quietRun({
  sizes: [20, 420],
  async hold(size) {
    const marfa = await new ScriptedServer("google-calendar", {
      types: [calendarType, eventType],
      edges: [inCalendar, "parent-of"],
    }).start();
    const harness = new Harness(marfa);
    const google = await new GoogleStub().start();
    marfa.accessToken = () => google.door();
    google.scope = `openid ${eventsScope} ${calendarListScope}`;
    const calendar = await new CalendarStub().start();
    calendar.calendars = [
      {
        id: me,
        summary: "Me",
        timeZone: "Europe/London",
        accessRole: "owner",
        primary: true,
      },
    ];
    for (let at = 0; at < size; at += 1) {
      const day = new Date(Date.UTC(2026, 9, 1) + at * 3_600_000);
      calendar.put(me, {
        id: `event${String(at)}`,
        summary: `Event ${String(at)}`,
        start: { dateTime: day.toISOString(), timeZone: "Europe/London" },
        end: {
          dateTime: new Date(day.getTime() + 1_800_000).toISOString(),
          timeZone: "Europe/London",
        },
      });
    }
    return {
      marfa,
      remove(kind, id) {
        if (kind === "calendar") calendar.calendars = [];
        else calendar.cancel(me, id.slice(id.lastIndexOf("/") + 1));
      },
      async run() {
        const code = await start(
          connector({
            endpoints: { ...google.endpoints, api: calendar.url },
          }),
          harness.runtime(["--once"], { ...clientSettings }),
        );
        if (code !== 0) throw new Error(`the run exited ${String(code)}`);
      },
      async stop() {
        await marfa.stop();
        await google.stop();
        await calendar.stop();
      },
    };
  },
});
