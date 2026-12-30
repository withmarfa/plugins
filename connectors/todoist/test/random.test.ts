import { describe } from "vitest";
import { runsRandomSequences } from "../../../kit/test/repeating-sequences.js";
import { dueOnce, repeating } from "./repeating.js";

describe("a repeating task", () => {
  runsRandomSequences("task", repeating);
  runsRandomSequences("task", repeating, "sets another repeat");
});

describe("a task due once", () => {
  runsRandomSequences("task", dueOnce);
});
