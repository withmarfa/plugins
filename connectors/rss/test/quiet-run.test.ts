import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll } from "vitest";
import { png, scene } from "../../../kit/test/picture-fixtures.js";
import { quietRun } from "../../../kit/test/quiet-run.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { certificate, removeCertificate, tls } from "./tls.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");
const picture = png(scene(32, 32));

afterAll(removeCertificate);

quietRun({
  undeleted: { picture: "A picture stays while Marfa holds its entry" },
  unchanging: { picture: "A picture is saved once, by its address" },
  sizes: [20, 420],
  async hold(size, mapped) {
    const marfa = await new ScriptedServer("rss", {
      types: ["rss.entry", "rss.picture"],
      edges: ["attached-to"],
    }).start();
    const pictures = createHttps(tls, (_req, res) => {
      res.writeHead(200, { "Content-Type": "image/png" }).end(picture);
    });
    await new Promise<void>((done) => pictures.listen(0, done));
    const pictured = `&lt;img src="https://localhost:${String((pictures.address() as AddressInfo).port)}/a.png"&gt;`;
    const items = Array.from(
      { length: size },
      (_, at) =>
        `<item><title>Entry ${String(at)}</title><guid>${String(at)}</guid><description>${at === 0 ? pictured : "Text"}</description><pubDate>Wed, 16 Sep 2026 09:00:00 GMT</pubDate></item>`,
    ).join("");
    let other = "";
    // The count has it served whole each time, so every run reads it all.
    const etag = '"feed"';
    const feed = createServer((req, res) => {
      if (mapped === true) {
        res.setHeader("ETag", etag);
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304).end();
          return;
        }
      }
      res
        .writeHead(200, { "Content-Type": "application/xml" })
        .end(
          `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title>${items}</channel></rss>`,
        );
    });
    await new Promise<void>((done) => feed.listen(0, done));
    const url = `http://localhost:${String((feed.address() as AddressInfo).port)}/feed.xml`;
    return {
      marfa,
      // An entry that leaves its feed stays, so the feed leaves the list.
      remove() {
        other = "?other";
      },
      async run() {
        await run("node", [built, "--once"], {
          env: marfa.processEnv({
            PATH: process.env["PATH"],
            MARFA_API_URL: marfa.url,
            MARFA_API_KEY: marfa.key,
            rss_feeds: `${url}${other}`,
            rss_private_hosts: "localhost",
            NODE_EXTRA_CA_CERTS: certificate,
          }),
        });
      },
      async stop() {
        await marfa.stop();
        pictures.closeAllConnections();
        await new Promise((done) => pictures.close(done));
        feed.closeAllConnections();
        await new Promise((done) => feed.close(done));
      },
    };
  },
});
