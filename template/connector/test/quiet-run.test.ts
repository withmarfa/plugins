import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { lastPart, quietRun } from "../../../kit/test/quiet-run.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { exampleType } from "./example-type.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

// Keep this when you rewrite the example: `hold` starts your vendor's stub with
// `size` items, one or more of every kind; `sizes` are two sizes a few hundred
// rows apart.
quietRun({
  sizes: [20, 420],
  async hold(size) {
    const marfa = await new ScriptedServer("example", {
      types: ["example.item"],
    }).start();
    marfa.installType(exampleType());
    const items = Array.from({ length: size }, (_, at) => ({
      id: String(at),
      title: `Item ${String(at)}`,
      created: "2026-09-01T10:00:00.000Z",
      deleted: false,
    }));
    const vendor = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ account: "acct", items }));
    });
    await new Promise<void>((done) => vendor.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${String((vendor.address() as AddressInfo).port)}/`;
    return {
      marfa,
      remove(_kind, id) {
        for (const item of items)
          if (item.id === lastPart(id)) item.deleted = true;
      },
      async run() {
        await run("node", [built, "--once"], {
          env: marfa.processEnv({
            PATH: process.env["PATH"],
            MARFA_API_URL: marfa.url,
            MARFA_API_KEY: marfa.key,
            example_url: url,
            example_token: "example-vendor-token",
          }),
        });
      },
      async stop() {
        await marfa.stop();
        vendor.closeAllConnections();
        await new Promise((done) => vendor.close(done));
      },
    };
  },
});
