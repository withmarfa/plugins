import { describe, expect, it } from "vitest";
import { fixture, readerOn } from "./support.js";

const html =
  '<article><p>Retained</p><img src="https://cdn.example.com/a.png"></article>';

async function withPicture(on: boolean) {
  const made = await fixture(readerOn);
  if (on) {
    made.marfa.mapping.version = 1;
    made.marfa.mapping.kinds["picture"] = { enabled: true };
  }
  const document = made.vendor.documents.get("doc-1");
  if (document !== undefined) document.html_content = html;
  return made;
}

function picturesState(marfa: Awaited<ReturnType<typeof fixture>>["marfa"]) {
  const state = marfa.connectorState?.["state"] as
    Record<string, unknown> | undefined;
  return state?.["pictures"] as { on: boolean; queue: unknown[] } | undefined;
}

describe("the picture kind", () => {
  it("ships off: no picture is planned or saved, and no picture work is kept", async () => {
    const { marfa, once, rows } = await withPicture(false);
    await once();
    await once();
    expect(rows("readwise.picture")).toEqual([]);
    expect(picturesState(marfa)).toBeUndefined();
    expect(marfa.connectorState?.["watched"]).not.toContain("readwise.picture");
  });

  it("plans the pictures of a document once the owner turns it on", async () => {
    const { marfa, once } = await withPicture(true);
    await once();
    await once();
    expect(marfa.connectorState?.["watched"]).toContain("readwise.picture");
    expect(picturesState(marfa)).toMatchObject({ on: true });
    expect(picturesState(marfa)?.queue).toHaveLength(1);
  });

  it("drops the picture work again when the owner turns it back off", async () => {
    const { marfa, once, rows } = await withPicture(true);
    await once();
    await once();
    expect(picturesState(marfa)?.queue).toHaveLength(1);
    delete marfa.mapping.kinds["picture"];
    marfa.mapping.version = 2;
    await once();
    expect(picturesState(marfa)).toEqual({ on: false, queue: [], refused: {} });
    expect(rows("readwise.picture")).toEqual([]);
  });
});
