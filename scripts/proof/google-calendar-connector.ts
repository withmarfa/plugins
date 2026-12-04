import { main } from "@withmarfa/connector";
import { connector } from "../../connectors/google-calendar/dist/definition.js";

const base = process.env["PROOF_GOOGLE_URL"];
if (base === undefined) throw new Error("PROOF_GOOGLE_URL is not set");
await main(
  connector({
    endpoints: {
      userinfo: `${base}/userinfo`,
      api: base,
    },
  }),
);
