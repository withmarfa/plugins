import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { SettingsRefused } from "@withmarfa/connector";
import { describe, expect, it } from "vitest";
import { anonymous, asPersonalToken, spacingOf } from "../src/github.js";

const signal = new AbortController().signal;

describe("github_api_url", () => {
  it.each([
    ["another host", "https://github.example/api/v3"],
    ["a server on a private network", "https://10.0.0.5/api/v3"],
    ["credentials", "https://user:secret@api.github.com"],
    ["no address at all", "api.github.com"],
  ])("is refused with %s, naming the setting", (_, base) => {
    const make = () => anonymous({ base }, signal);
    expect(make).toThrow(SettingsRefused);
    expect(make).toThrow("github_api_url");
  });

  it("is GitHub's own however it is written", () => {
    const base = "https://API.github.com:443/";
    const { baseUrl } = anonymous({ base }, signal).request.endpoint.DEFAULTS;
    expect(baseUrl).toBe("https://api.github.com");
    expect(() =>
      spacingOf({ github_api_url: base, github_request_spacing_ms: 0 }),
    ).toThrow("needs github_api_url set to the stub");
  });

  it("asks no page a listing names at another origin", async () => {
    const asked: string[] = [];
    const server = createServer((req, res) => {
      asked.push(req.headers.host ?? "");
      const port = String((server.address() as AddressInfo).port);
      res
        .writeHead(200, {
          "Content-Type": "application/json",
          Link: `<http://localhost:${port}/user/starred?page=2>; rel="next"`,
        })
        .end("[]");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const host = `127.0.0.1:${String((server.address() as AddressInfo).port)}`;
      const octokit = asPersonalToken(
        "token",
        { base: `http://${host}` },
        () => undefined,
        signal,
      );
      await expect(octokit.paginate("GET /user/starred")).rejects.toThrow(
        "GitHub named a page at another address",
      );
      expect(asked).toEqual([host]);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });
});
