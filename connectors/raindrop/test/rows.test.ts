import { SettingsRefused } from "@withmarfa/connector";
import { describe, expect, it } from "vitest";
import { endpoint } from "../src/client.js";
import { placementOf, urlValue } from "../src/rows.js";
import { maxPackedLength, pack, unpack } from "../src/seen.js";

describe("the API address", () => {
  it.each([
    ["https://api.raindrop.io/rest/v1", "https://api.raindrop.io/rest/v1/"],
    ["http://127.0.0.1:8080/rest/v1/", "http://127.0.0.1:8080/rest/v1/"],
    ["http://localhost/rest/v1/", "http://localhost/rest/v1/"],
  ])("takes %s", (given, kept) => {
    expect(endpoint(given).url.href).toBe(kept);
  });

  it.each([
    "http://api.raindrop.io/rest/v1/",
    Object.assign(new URL("https://api.raindrop.io/rest/v1/"), {
      username: "user",
      password: "secret",
    }).href,
    "https://api.raindrop.io/rest/v1/?a=b",
    "https://api.raindrop.io/rest/v1/#part",
    "not an address",
  ])("refuses %s", (given) => {
    expect(() => endpoint(given)).toThrow(SettingsRefused);
  });
});

describe("a link", () => {
  it("keeps one a URL parser reads, without the whitespace a copy brings", () => {
    expect(urlValue(" https://example.com/a\n")).toBe("https://example.com/a");
  });

  it("refuses one no URL parser reads", () => {
    expect(urlValue("http://exa mple.com/")).toBeUndefined();
    expect(urlValue("example.com")).toBeUndefined();
  });
});

describe("where a top-level collection sits", () => {
  it("is its place in its group, and the group's title", () => {
    const placement = placementOf([
      { title: "Work", collections: [11, 12] },
      { title: "Home", collections: [21] },
    ]);
    expect(placement.get(12)).toEqual({ position: 1, group: "Work" });
    expect(placement.get(21)).toEqual({ position: 0, group: "Home" });
    expect(placement.get(99)).toBeUndefined();
  });
});

describe("the bookmarks a sweep has seen", () => {
  it("packs and unpacks every id", () => {
    const ids = new Set([5, 1_000_000, 1_000_001, 987_654_321, 42]);
    expect(unpack(pack(ids))).toEqual(ids);
    expect(unpack(pack(new Set()))).toEqual(new Set());
  });

  it("keeps a library of a hundred thousand bookmarks well under the limit", () => {
    const ids = new Set(
      Array.from({ length: 100_000 }, (_, at) => 400_000_000 + at * 37),
    );
    const packed = pack(ids);
    expect(packed).toBeDefined();
    expect(packed?.length).toBeLessThan(maxPackedLength / 4);
    expect(unpack(packed)).toEqual(ids);
  });

  it("reads anything else as nothing seen", () => {
    expect(unpack(undefined)).toEqual(new Set());
    expect(unpack(42)).toEqual(new Set());
    expect(unpack("not packed")).toEqual(new Set());
  });
});
