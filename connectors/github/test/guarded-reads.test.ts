import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { BodyTooLarge } from "@withmarfa/connector/fetch";
import { RefusedAddress } from "@withmarfa/connector/network";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { anonymous } from "../src/github.js";

const cap = 32 * 1024 * 1024;
let paths: string[] = [];
let routes: Record<string, (res: ServerResponse) => void> = {};
const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://stub.test").pathname;
  paths.push(path);
  const route = routes[path];
  if (route === undefined) res.writeHead(404).end();
  else route(res);
});
let base = "";

beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});
afterEach(() => {
  paths = [];
  routes = {};
});

const json = { "Content-Type": "application/json; charset=utf-8" };

describe("a GitHub read the guarded fetch stops", () => {
  it("fails the listing when a page passes the cap, and never reads as empty", async () => {
    routes["/user/starred"] = (res) => {
      // Chunked, so the cap is met while the body is read, not from its length.
      res.writeHead(200, json);
      const item = Buffer.from(`{"id":1,"pad":"${"x".repeat(1000)}"},`);
      res.write("[");
      let sent = 0;
      const more = (): void => {
        while (sent <= cap) {
          sent += item.byteLength;
          if (!res.write(item)) {
            res.once("drain", more);
            return;
          }
        }
        res.end('{"id":2}]');
      };
      more();
    };
    const octokit = anonymous({ base }, new AbortController().signal);
    await expect(octokit.paginate("GET /user/starred")).rejects.toBeInstanceOf(
      BodyTooLarge,
    );
    expect(paths).toEqual(["/user/starred"]);
  });

  it("sends a request the guard refuses once, and fails with the refusal", async () => {
    routes["/repos/a/b"] = (res) => {
      res
        .writeHead(302, {
          Location: `http://localhost:${new URL(base).port}/elsewhere`,
        })
        .end();
    };
    const octokit = anonymous({ base }, new AbortController().signal);
    const refused = octokit.request("GET /repos/{owner}/{repo}", {
      owner: "a",
      repo: "b",
    });
    await expect(refused).rejects.toBeInstanceOf(RefusedAddress);
    expect(paths).toEqual(["/repos/a/b"]);
  });

  it("still retries a server error", async () => {
    // Witness: plugin-retry's own retry of a 500 stays.
    let answered = 0;
    routes["/rate_limit"] = (res) => {
      answered += 1;
      if (answered === 1) res.writeHead(500, json).end('{"message":"oops"}');
      else res.writeHead(200, json).end('{"resources":{}}');
    };
    const octokit = anonymous({ base }, new AbortController().signal);
    const response = await octokit.request("GET /rate_limit");
    expect(response.data).toEqual({ resources: {} });
    expect(paths).toEqual(["/rate_limit", "/rate_limit"]);
  });

  it("answers a 304 and a 204 with no body", async () => {
    routes["/user/following/someone"] = (res) => {
      res.writeHead(204).end();
    };
    routes["/notifications"] = (res) => {
      res.writeHead(304, { ETag: '"a"' }).end();
    };
    const octokit = anonymous({ base }, new AbortController().signal);
    const followed = await octokit.request("GET /user/following/{username}", {
      username: "someone",
    });
    expect(followed.status).toBe(204);
    await expect(
      octokit.request("GET /notifications", {
        headers: { "if-none-match": '"a"' },
      }),
    ).rejects.toMatchObject({ status: 304 });
  });
});
