import { describe, expect, it } from "vitest";
import { inTurn } from "../src/run.js";

describe("converting a feed's episodes in turn", () => {
  const converted = (position: number) => ({
    properties: { title: `Episode ${String(position)}`, body: "x".repeat(10) },
    dropped: 0,
  });

  it("counts as late only the episodes not written yet that ran out of time", () => {
    // Positions 0 to 2 are new, 3 to 5 written before; time runs out after the first.
    const turn = inTurn(
      [0, 1, 2, 3, 4, 5],
      (position) => (position === 0 ? converted(position) : "late"),
      { room: 1_000_000, written: (position) => position >= 3 },
    );
    expect(turn.converted.map(({ position }) => position)).toEqual([0]);
    expect(turn.deferred).toEqual([1, 2, 3, 4, 5]);
    expect(turn.late).toBe(2);
  });
});
