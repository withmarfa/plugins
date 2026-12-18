import { main } from "@withmarfa/connector";
import { connector } from "../../connectors/youtube/dist/definition.js";

const base = process.env["PROOF_GOOGLE_URL"];
if (base === undefined) throw new Error("PROOF_GOOGLE_URL is not set");
// The stand-in's pictures are on a host the proof cannot reach, so none is made.
await main(
  connector({
    endpoints: { userinfo: `${base}/userinfo`, api: base },
    thumbnails: {
      make: () =>
        Promise.resolve({ ok: false, reason: "bad_status", status: 404 }),
    },
  }),
);
