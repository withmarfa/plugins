import { describe, expect, it } from "vitest";
import {
  guardedLookup,
  privateHostSet,
  RefusedAddress,
} from "../src/network.js";

describe("guardedLookup", () => {
  it("refuses a name that resolves to this machine", async () => {
    const error = await new Promise<unknown>((done) => {
      guardedLookup("localhost", {}, (failure) => {
        done(failure);
      });
    });
    expect(error).toBeInstanceOf(RefusedAddress);
  });
});

describe("privateHostSet", () => {
  it("reads hosts as a URL reads them", () => {
    expect([
      ...privateHostSet(" LOCALHOST.  bücher.example\n[::1] 10.0.0.2 ", "X"),
    ]).toEqual(["localhost", "xn--bcher-kva.example", "::1", "10.0.0.2"]);
    expect([...privateHostSet(undefined, "X")]).toEqual([]);
  });

  it.each(["host:8080", "host/path", "user@host", "host?q", "host#h"])(
    "refuses %s, naming the setting",
    (entry) => {
      expect(() => privateHostSet(entry, "SOME_HOSTS")).toThrow(
        "SOME_HOSTS holds an entry that is not a host name",
      );
    },
  );
});
