import { describe, expect, it } from "vitest";
import { childArguments } from "../src/child.js";
import { permissionFlags } from "../src/permission-flags.js";

const file = "/opt/host/bundle.mjs";

describe("a connector's command line", () => {
  it("carries the interval the server answers, in minutes", () => {
    for (const minutes of [5, 15, 90, 1440])
      expect(childArguments(file, minutes)).toEqual([
        ...permissionFlags(file),
        file,
        "--every",
        `${String(minutes)}m`,
      ]);
  });
});
