import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createClient } from "@withmarfa/client";
import { bundleProof } from "./bundle-proof.js";
import { check } from "./check.js";
import { ConnectorUnderProof, registration } from "./connector.js";
import {
  clientId,
  clientSecret,
  GoogleProvider,
  signInToGoogle,
} from "./google-provider.js";
import { connectorKey, managerKeyAt, setSettings } from "./host.js";
import { installPlugin } from "./install.js";
import type { ProofServer } from "./server.js";

const plugin = "google-calendar";
const source = resolve(
  import.meta.dirname,
  "../../proof/google-calendar-connector.ts",
);
const calendarScopes = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
];

class Google extends GoogleProvider {
  url = "";
  private server: Server | undefined;

  async start(): Promise<this> {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const path = new URL(request.url ?? "/", "http://stand-in").pathname;
        const { status, body } = path.endsWith("/calendarList")
          ? { status: 200, body: { items: [] } }
          : this.answer(path, Buffer.concat(chunks).toString("utf8"));
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      });
    });
    const listening = this.server;
    await new Promise<void>((done) => listening.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${String((listening.address() as AddressInfo).port)}`;
    return this;
  }

  async stop(): Promise<void> {
    const closing = this.server;
    if (closing === undefined) return;
    await new Promise<void>((done) => {
      closing.close(() => {
        done();
      });
      closing.closeAllConnections();
    });
  }
}

export async function proveGoogleSignIn(
  url: string,
  armFault: ProofServer["armFault"],
): Promise<void> {
  const google = await new Google(calendarScopes).start();
  const directory = await mkdtemp(join(tmpdir(), "proof-google-"));
  const owner = createClient({ baseUrl: url, credential: managerKeyAt(url) });
  try {
    await armFault("sign-in-provider", google.url);
    await check(
      "google-calendar: the instance installs the sign_in its manifest declares, and answers it as declared",
      async () => {
        await installPlugin(url, plugin, undefined);
        await setSettings(url, plugin, {
          google_client_id: clientId,
          google_client_secret: clientSecret,
        });
        const { data, error } = await owner.GET("/plugins/{name}", {
          params: { path: { name: plugin } },
        });
        if (data === undefined)
          throw new Error(`the plugin was refused: ${JSON.stringify(error)}`);
        const declared = JSON.stringify(data.connector?.sign_in);
        const wanted = JSON.stringify({
          kind: "oauth2",
          provider: "google",
          scopes: ["openid", ...calendarScopes],
          client_id_setting: "google_client_id",
          client_secret_setting: "google_client_secret",
          token_setting: "google_refresh_token",
        });
        if (declared !== wanted) {
          throw new Error(`the plugin answers ${declared}, not ${wanted}`);
        }
        return `sign_in ${declared}`;
      },
    );
    const entry = join(directory, "google-calendar.connector.mjs");
    await bundleProof(source, entry);
    const key = await connectorKey(url, plugin);
    const connector = new ConnectorUnderProof(
      plugin,
      url,
      key.key,
      { PROOF_GOOGLE_URL: google.url },
      entry,
      false,
    );
    await check(
      "google-calendar: before the owner signs in, the connector stops with exit 4 and a condition naming `marfa plugins sign-in google-calendar`, and calls Google for nothing",
      async () => {
        const ran = await connector.once();
        const problems = (await registration(owner, key.id)).problems;
        const said = problems["google:sign-in"] ?? "";
        if (
          ran.code !== 4 ||
          !said.includes("`marfa plugins sign-in google-calendar`") ||
          google.tokens.length > 0
        ) {
          throw new Error(
            `exit ${String(ran.code)}, conditions ${JSON.stringify(problems)}, ${String(google.tokens.length)} calls to Google\n${ran.output}`,
          );
        }
        return `exit 4, condition google:sign-in, no call to Google`;
      },
    );
    await check(
      "google-calendar: `marfa plugins sign-in` through the stand-in provider keeps the refresh token the provider issued as the connector's secret",
      async () => {
        const { address, callback } = await signInToGoogle(
          url,
          plugin,
          "proof-code",
        );
        if (!address.startsWith(`${google.url}/`))
          throw new Error(`the sign-in is at ${address}`);
        const status = await owner.GET("/plugins/{name}/connector/sign-in", {
          params: { path: { name: plugin } },
        });
        const exchange = google.tokens.find(
          (sent) => sent.get("grant_type") === "authorization_code",
        );
        if (
          callback !== 200 ||
          status.data?.status !== "signed_in" ||
          google.issued === undefined ||
          exchange?.get("client_id") !== clientId ||
          exchange.get("client_secret") !== clientSecret
        ) {
          throw new Error(
            `callback ${String(callback)}, status ${JSON.stringify(status.data ?? status.error)}, issued ${String(google.issued !== undefined)}`,
          );
        }
        return `the callback answered ${String(callback)}, the sign-in is signed_in, and the provider was sent the client's ID and secret`;
      },
    );
    await check(
      "google-calendar: the connector then asks Marfa for an access token, which Marfa exchanges at Google for the kept refresh token, and runs, never holding or logging the refresh token",
      async () => {
        const before = google.tokens.length;
        const ran = await connector.once();
        const exchanged = google.tokens
          .slice(before)
          .filter((sent) => sent.get("grant_type") === "refresh_token");
        const used = exchanged.at(0)?.get("refresh_token");
        const run = (await registration(owner, key.id)).last_run;
        if (
          ran.code !== 0 ||
          used !== google.issued ||
          run?.outcome !== "succeeded" ||
          ran.output.includes(google.issued ?? "no token") ||
          ran.output.includes("ya29.proof-")
        ) {
          throw new Error(
            `exit ${String(ran.code)}, exchanged ${String(used)}, run ${String(run?.outcome)}\n${ran.output}`,
          );
        }
        return `exit 0, Marfa exchanged the token the sign-in kept and the run succeeded`;
      },
    );
    await check(
      "google-calendar: once Google ends the grant, the connector stops with exit 4 and a condition to sign in again, which a new sign-in mends",
      async () => {
        await google.end();
        const ran = await connector.once();
        const said =
          (await registration(owner, key.id)).problems["google:reconnect"] ??
          "";
        if (
          ran.code !== 4 ||
          !said.includes("`marfa plugins sign-in google-calendar`")
        ) {
          throw new Error(
            `exit ${String(ran.code)}, condition ${said}\n${ran.output}`,
          );
        }
        google.ended = false;
        await signInToGoogle(url, plugin, "proof-code-2");
        const mended = await connector.once();
        if (mended.code !== 0) {
          throw new Error(
            `exit ${String(mended.code)} after the new sign-in\n${mended.output}`,
          );
        }
        return "exit 4 with google:reconnect, then exit 0 after signing in again";
      },
    );
  } finally {
    await google.stop();
    await rm(directory, { recursive: true, force: true });
  }
}
