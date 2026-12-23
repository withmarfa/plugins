import { describe, expect, it } from "vitest";
import { takeTurns } from "../src/turns.js";

describe("whose turn a row has", () => {
  const ids = ["d", "a", "c", "b"];

  it("starts at the first row in the order of the keys when there is no cursor", () => {
    expect(takeTurns(ids, undefined)).toEqual(["a", "b", "c", "d"]);
  });

  it("starts after the cursor and wraps round to the rows before it", () => {
    expect(takeTurns(ids, "b")).toEqual(["c", "d", "a", "b"]);
    expect(takeTurns(ids, "d")).toEqual(["a", "b", "c", "d"]);
  });

  it("starts after the place of a cursor whose row has gone", () => {
    expect(takeTurns(ids, "bb")).toEqual(["c", "d", "a", "b"]);
    expect(takeTurns(ids, "z")).toEqual(["a", "b", "c", "d"]);
  });

  it("takes a cursor that is not a key as none, and gives each row once", () => {
    expect(takeTurns(ids, 7)).toEqual(["a", "b", "c", "d"]);
    expect(takeTurns(["a", "a", "b"], "a")).toEqual(["b", "a"]);
  });

  it("reaches every row within as many runs as the turns divide the rows into", () => {
    const rows = Array.from({ length: 23 }, (_, n) => `row-${String(n)}`);
    const reached = new Set<string>();
    let cursor: string | undefined;
    for (let run = 0; run < Math.ceil(rows.length / 5); run += 1) {
      const turn = takeTurns(rows, cursor).slice(0, 5);
      for (const id of turn) reached.add(id);
      cursor = turn.at(-1);
    }
    expect(reached.size).toBe(rows.length);
  });
});
