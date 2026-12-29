import { describe } from "vitest";
import { runsRandomSequences } from "../../../kit/test/repeating-sequences.js";
import { repeating } from "./repeating.js";

describe("a repeating reminder", () => {
  runsRandomSequences("reminder", repeating);
});
