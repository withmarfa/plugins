import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { toTrustMaterial } from "@sigstore/verify";
import type { Expected } from "../src/proof.js";

export const fixtures = join(import.meta.dirname, "fixtures", "release-proof");

export function fixture(name: string): Buffer {
  return readFileSync(join(fixtures, name));
}

export const fixtureTrust = toTrustMaterial(
  TrustedRoot.fromJSON(JSON.parse(fixture("trusted_root.json").toString())),
);

// What GitHub attested for withmarfa/plugins v0.0.41, whose archives are byte for byte v0.0.40's.
export const released: Expected = {
  repository: "withmarfa/plugins",
  publisher: { repositoryId: "1386397592", ownerId: "271266828" },
  version: "0.0.41",
};
export const releasedArchive = {
  name: "marfa-connector-host-0.0.41-darwin-arm64.tar.gz",
  sha256: "6c36ed2eee3ead075b93322adb51909cf1e6db90f6141f3f948c868a26cacb1e",
};
