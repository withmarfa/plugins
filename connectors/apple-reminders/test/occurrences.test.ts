import { describe } from "vitest";
import {
  completesNoOtherDay,
  completesOnceThroughTheBin,
  completesOnceInEveryForm,
} from "../../../kit/test/occurrence-table.js";
import { repeating } from "./repeating.js";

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
