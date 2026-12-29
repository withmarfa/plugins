import { describe } from "vitest";
import {
  completesNoOtherDay,
  completesOnceThroughTheBin,
  completesOnceInEveryForm,
  keepsEditsThroughTheBin,
} from "../../../kit/test/occurrence-table.js";
import { dueOnce, repeating } from "./repeating.js";

completesOnceInEveryForm(
  "reminder",
  {
    "a reminder due on a day": () => repeating({ time: null, timeZone: null }),
    "a reminder due at a floating time": () =>
      repeating({ time: "09:00", timeZone: null }),
    "a reminder due at a time in a zone": () =>
      repeating({ time: "09:00", timeZone: "Europe/London" }),
  },
  {
    "an instant": (day) => ({ due_at: `${day}T08:00:00.000Z` }),
    "an instant without milliseconds": (day) => ({
      due_at: `${day}T08:00:00Z`,
    }),
    "an instant with an offset": (day) => ({
      due_at: `${day}T09:00:00+01:00`,
    }),
    "a day": (day) => ({ due_at: day }),
  },
);

describe("a repeating reminder is completed on the day that a person completed", () => {
  completesNoOtherDay("reminder", () => repeating());
});

describe("a repeating reminder that is binned and restored", () => {
  completesOnceThroughTheBin("reminder", () => repeating());
});

describe.each([
  ["and restored", false],
  ["for good there, and restored", true],
])("a reminder due once that is binned %s", (_what, isForgotten) => {
  keepsEditsThroughTheBin(() => dueOnce(isForgotten), {
    "completes it": [{ status: "completed" }, false],
    "cancels it": [{ status: "canceled" }, false],
    "changes its zone": [{ timezone: "America/New_York" }, true],
    "sets a time": [
      { due_at: "2026-11-11T09:00:00.000Z", precision: "time" },
      true,
    ],
  });
});
