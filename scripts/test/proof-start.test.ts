import { permissionFlags } from "@withmarfa/connector-host/permission-flags";
import { expect, it } from "vitest";
import { bundleArguments } from "../proof/connector.js";

it("runs a proof's bundle under the permission flags only on a Node that has them all", () => {
  const bundle = "/proof/google-calendar.connector.mjs";
  for (const node of ["22.13.0", "24.9.1"])
    expect(bundleArguments(bundle, ["--once"], node)).toEqual([
      bundle,
      "--once",
    ]);
  for (const node of ["25.0.0", "26.13.1"])
    expect(bundleArguments(bundle, ["--once"], node)).toEqual([
      ...permissionFlags(bundle),
      bundle,
      "--once",
    ]);
});
