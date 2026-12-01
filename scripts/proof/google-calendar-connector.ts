import { main } from "@withmarfa/connector";
import { connector } from "../../connectors/google-calendar/dist/definition.js";

/** The shipped connector, with all three Google endpoints on the proof's local server. */
const base = process.env["PROOF_GOOGLE_URL"];
if (base === undefined) throw new Error("PROOF_GOOGLE_URL is not set");
await main(
  connector({
    endpoints: {
      token: `${base}/token`,
      userinfo: `${base}/userinfo`,
      api: base,
    },
  }),
);
