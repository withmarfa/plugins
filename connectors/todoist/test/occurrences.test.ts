import { describe } from "vitest";
import {
  completesNoOtherDay,
  completesOnceThroughTheBin,
  completesOnceInEveryForm,
} from "../../../kit/test/occurrence-table.js";
import { repeating } from "./repeating.js";

completesOnceInEveryForm(
  "task",
  {
    "a task due on a day": () => repeating(),
    "a task due at a floating time": () => repeating({ time: "T09:00:00" }),
    "a task due at a time in a zone": () =>
      repeating({ time: "T08:00:00Z", timezone: "Europe/London" }),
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

describe("a repeating task is completed on the day that a person completed", () => {
  completesNoOtherDay("task", () => repeating());
});

describe("a repeating task that is binned and restored", () => {
  completesOnceThroughTheBin("task", () => repeating());
});
