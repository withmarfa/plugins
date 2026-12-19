import { SettingsRefused } from "@withmarfa/connector";
import { describe, expect, it } from "vitest";
import { anonymous } from "../src/github.js";

describe("github_api_url", () => {
  it.each([
    ["credentials", "https://user:secret@github.example.com/api/v3"],
    ["http to another machine", "http://github.example/api/v3"],
    ["a query", "https://github.example/api/v3?a=b"],
    ["no address at all", "github.example"],
  ])("is refused with %s, naming the setting", (_, base) => {
    const make = () => anonymous({ base }, new AbortController().signal);
    expect(make).toThrow(SettingsRefused);
    expect(make).toThrow("github_api_url");
  });

  it("is taken for a server on the owner's own network", () => {
    expect(() =>
      anonymous(
        { base: "https://10.0.0.5/api/v3" },
        new AbortController().signal,
      ),
    ).not.toThrow();
  });
});
