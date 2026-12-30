import { describe } from "vitest";
import { runsRandomSequences } from "../../../kit/test/repeating-sequences.js";
import { dueOnce, repeating } from "./repeating.js";

describe("a repeating task", () => {
  runsRandomSequences("task", repeating);
  runsRandomSequences("task", repeating, "sets another repeat");
  runsRandomSequences(
    "task",
    repeating,
    "sets a repeat that the service can't read",
  );
});

describe("a task due once", () => {
  runsRandomSequences("task", dueOnce);
});
