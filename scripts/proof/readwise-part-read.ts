import assert from "node:assert/strict";
import type { MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  edit,
  hostMintedKey,
  rowsOf,
} from "./connector.js";
import { readwiseVendor } from "./readwise-vendor.js";

// One more than a run reads.
const pages = 51;

export async function proveReadwisePartRead(
  marfa: MarfaClient,
  url: string,
): Promise<void> {
  const token = "readwise-part-read-token";
  const vendor = await readwiseVendor({ token, pageSize: 1 });
  vendor.sources.push(
    ...Array.from({ length: pages }, (_, at) => ({
      user_book_id: 100 + at,
      source: "kindle",
      title: `Source ${String(at)}`,
      author: "An author",
      category: "books",
      highlights: [
        { id: 1_000 + at, text: `Passage ${String(at)}`, note: "First" },
      ],
    })),
  );
  try {
    const { key } = await hostMintedKey(url, "readwise");
    const runner = new ConnectorUnderProof("readwise", url, key, {
      readwise_account: "proof",
      readwise_access_token: token,
      readwise_api_url: `${vendor.base}/v2/`,
    });
    const once = async (): Promise<string> => {
      const { code, output } = await runner.once();
      assert.equal(code, 0, output);
      return output;
    };
    const row = async (id: number) => {
      const found = (await rowsOf(marfa, "readwise.highlight")).get(
        `proof:highlight:${String(id)}`,
      );
      assert.ok(found, `no row of highlight ${String(id)}`);
      return found;
    };
    const live = (id: number) => {
      const found = vendor.sources
        .flatMap(({ highlights }) => highlights)
        .find((one) => one.id === id);
      assert.ok(found, `no highlight ${String(id)}`);
      return found;
    };
    await check(
      "readwise-part-read: a run that goes on with an export sends an edit of a highlight an earlier run read, and keeps Readwise's later note",
      async () => {
        assert.match(await once(), /warn Readwise export has more pages/);
        for (const id of [1_000, 1_001])
          await edit(marfa, await row(id), { note: "From Marfa" });
        Object.assign(live(1_000), {
          note: "From Readwise, later",
          updated_at: new Date(Date.now() + 60_000).toISOString(),
        });
        const output = await once();
        assert.doesNotMatch(output, /warn Readwise export has more pages/);
        assert.equal(live(1_000).note, "From Readwise, later");
        assert.equal(
          (await row(1_000)).properties["note"],
          "From Readwise, later",
        );
        assert.equal(live(1_001).note, "From Marfa");
        assert.deepEqual(
          vendor.writes.map(({ method, path }) => `${method} ${path}`),
          ["PATCH /v2/highlights/1001/"],
        );
        return "the later note is on both sides, and the other edit is the one write";
      },
    );
  } finally {
    await vendor.close();
  }
}
