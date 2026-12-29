import { describe } from "vitest";
import { runsRandomSequences } from "../../../kit/test/repeating-sequences.js";
import { dueOnce, repeating } from "./repeating.js";

describe("a repeating task", () => {
  runsRandomSequences("task", repeating);
});

describe("a task due once", () => {
  runsRandomSequences("task", dueOnce);
});
