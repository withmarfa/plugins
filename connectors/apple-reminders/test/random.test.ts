import { describe } from "vitest";
import { runsRandomSequences } from "../../../kit/test/repeating-sequences.js";
import { dueOnce, repeating } from "./repeating.js";

describe("a repeating reminder", () => {
  runsRandomSequences("reminder", repeating);
  runsRandomSequences("reminder", repeating, "bins it and brings it back");
});

describe("a reminder due once", () => {
  runsRandomSequences("reminder", dueOnce);
});
