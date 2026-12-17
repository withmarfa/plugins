import { expect, it } from "vitest";
import { packPositions, unpackPositions } from "../src/purges.js";

it.each([
  ["none", []],
  ["one", [1]],
  ["out of order", [300, 5, 128, 127]],
  ["far apart", [7, 2 ** 32, 2 ** 53 - 1]],
])("gives back the positions it packed: %s", (_, positions) => {
  expect(unpackPositions(packPositions(positions))).toEqual(
    [...positions].sort((a, b) => a - b),
  );
});

it("packs a large bin, each purge behind the edges it took, into little", () => {
  let last = 1_000_000;
  const positions = Array.from(
    { length: 20_000 },
    (_, at) => (last += 1 + (at % 7)),
  );
  const packed = packPositions(positions);
  expect(packed.length).toBeLessThan(1_024);
  expect(unpackPositions(packed)).toEqual(positions);
});
