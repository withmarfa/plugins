import { expect, it } from "vitest";
import { Listed } from "../../src/reader/listed.js";

const key = (n: number) => `one:reader-highlight:${String(n)}`;

it("keeps 50,000 listed keys across saves in under 96 KiB, and takes few others for listed, another walk's other ones", () => {
  const wrong = ["first", "second"].map((salt) => {
    let listed = Listed.of(50_000, salt);
    for (let n = 0; n < 50_000; n++) {
      if (n % 5_000 === 0) listed = Listed.read(listed.toString(), salt);
      listed.add(key(n));
    }
    expect(listed.toString().length).toBeLessThan(96 * 1024);
    const read = Listed.read(listed.toString(), salt);
    for (let n = 0; n < 50_000; n++)
      if (!read.has(key(n))) throw new Error(`forgot ${key(n)}`);
    return new Set(
      Array.from({ length: 20_000 }, (_, n) => key(50_000 + n)).filter((one) =>
        read.has(one),
      ),
    );
  });
  const [first, second] = wrong;
  if (first === undefined || second === undefined) throw new Error("none");
  expect(first.size).toBeLessThan(400);
  expect([...first].filter((one) => second.has(one)).length).toBeLessThan(20);
});

it("refuses a saved value that holds none", () => {
  expect(() => Listed.read("", "salt")).toThrow(/walk is invalid/);
});
