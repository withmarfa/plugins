import { describe, expect, it } from "vitest";
import {
  defineConnector,
  type SettingsDeclaration,
  type TypeDefinition,
} from "../src/index.js";

const settings = [
  { name: "hook_secret", label: "Secret", kind: "text", secret: true },
  { name: "plain_value", label: "Value", kind: "text" },
] as const satisfies SettingsDeclaration;

const type: TypeDefinition = { id: "x.item", label: "Item", fields: {} };

type Kinds = "item" | "note";

const signature = {
  header: "x-signature",
  prefix: "sha256=",
  algorithm: "sha256",
  encoding: "hex",
  secretSetting: "hook_secret",
} as const;

function connector(declaration: unknown) {
  return defineConnector<typeof settings, Kinds>({
    name: "x",
    source: "x",
    types: [{ name: "item", direction: "in", type, fields: [] }],
    settings,
    run: () => Promise.resolve(),
    inbound: {
      declaration: declaration as never,
      verify: () => true,
      hints: () => "everything",
    },
  });
}

describe("an inbound declaration", () => {
  it("names only a declared kind and a secret setting, which the compiler holds", () => {
    const declared = defineConnector<typeof settings, Kinds>({
      name: "x",
      source: "x",
      types: [{ name: "item", direction: "in", type, fields: [] }],
      settings,
      run: () => Promise.resolve(),
      inbound: {
        declaration: {
          eventHeader: "x-event",
          events: { item: ["created"], note: ["noted"] },
          whenAnyKind: [],
          signature,
        },
        verify: () => true,
        hints: () => "everything",
      },
    });
    expect(declared.inbound?.declaration?.signature.secretSetting).toBe(
      "hook_secret",
    );

    defineConnector<typeof settings, Kinds>({
      name: "x",
      source: "x",
      types: [],
      settings,
      run: () => Promise.resolve(),
      inbound: {
        declaration: {
          eventHeader: "x-event",
          // @ts-expect-error a kind the connector does not declare
          events: { other: ["created"] },
          whenAnyKind: [],
          signature,
        },
        verify: () => true,
        hints: () => "everything",
      },
    });

    defineConnector<typeof settings, Kinds>({
      name: "x",
      source: "x",
      types: [],
      settings,
      run: () => Promise.resolve(),
      inbound: {
        declaration: {
          eventHeader: "x-event",
          events: {},
          whenAnyKind: [],
          // @ts-expect-error a setting that is not secret
          signature: { ...signature, secretSetting: "plain_value" },
        },
        verify: () => true,
        hints: () => "everything",
      },
    });
  });

  it("is carried on the connector as written, and absent where a connector declares none", () => {
    const written = {
      eventHeader: "x-event",
      events: {},
      whenAnyKind: [],
      signature,
    };
    expect(connector(written).inbound?.declaration).toBe(written);
    expect(
      defineConnector({
        name: "x",
        source: "x",
        types: [],
        run: () => Promise.resolve(),
      }).inbound,
    ).toBeUndefined();
  });
});
