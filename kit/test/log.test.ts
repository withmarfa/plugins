import { expect, it } from "vitest";
import { Logger } from "../src/log.js";
import { systemClock } from "../src/runtime.js";

const logger = new Logger(() => undefined, systemClock);

it("shows an address in an ID as a mark of its own, and nothing else as one", () => {
  const [mine, theirs] = [
    "me@example.com",
    "c_1f@group.calendar.example.com",
  ].map((id) => logger.redact(`held-key:sub-1:${id}/e1`));
  expect(mine).toMatch(/^held-key:sub-1:…[0-9a-f]{6}\/e1$/);
  expect(theirs).toMatch(/^held-key:sub-1:…[0-9a-f]{6}\/e1$/);
  expect(mine).not.toBe(theirs);
  expect(
    logger.redact("GET /calendars/Me%40Example.com/events of me@example.com."),
  ).toBe(
    `GET /calendars/${mine?.slice(15, 22) ?? ""}/events of ${mine?.slice(15, 22) ?? ""}.`,
  );
  const plain = `@withmarfa/client@0.0.187 at 09:00 @ home, of a@b, in ${["icon", "2x.png"].join("@")}`;
  expect(logger.redact(plain)).toBe(plain);
});

it("hides an address with an apostrophe whole, and leaves the quotes around one", () => {
  expect(
    logger.redact("from sean.o'brien@example.com to 'me@example.com'."),
  ).toMatch(/^from …[0-9a-f]{6} to '…[0-9a-f]{6}'\.$/);
});
