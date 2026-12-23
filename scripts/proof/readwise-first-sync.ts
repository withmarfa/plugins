import assert from "node:assert/strict";
import type { MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import { Proxy } from "./checkpoint.js";
import {
  ConnectorUnderProof,
  hostMintedKey,
  rowsOf,
  runsOf,
} from "./connector.js";
import {
  readwiseVendor,
  type ReaderFixtureHighlight,
  type ReaderFixtureSource,
} from "./readwise-vendor.js";

const sourceCount = 841;
const highlightCount = 4_669;
// About half as many again as the sync sends today, and a small part of one request a row.
const mostRequests = 420;
// Marfa takes this for a blank, which JavaScript does not, so it reaches Marfa and is refused.
const refusedTag = "\u0085";
const taggedWithIt = 102_500;

function passage(id: number, at: number): ReaderFixtureHighlight {
  const when = new Date(Date.UTC(2023, 0, 1) + id * 60_000).toISOString();
  return {
    id,
    text: `Passage ${String(id)}. ${"Words that a person marked while reading. ".repeat(1 + (id % 6))}`,
    ...(id % 5 === 0 && { note: `A note on ${String(id)}` }),
    location: at * 37,
    location_type: "location",
    highlighted_at: when,
    created_at: when,
    updated_at: when,
    tags: [
      ...(id % 4 === 0 ? [{ id, name: `tag-${String(id % 40)}` }] : []),
      ...(id === taggedWithIt ? [{ id: 1, name: refusedTag }] : []),
    ],
    is_favorite: id % 17 === 0,
  };
}

function library(): ReaderFixtureSource[] {
  let id = 100_000;
  return Array.from({ length: sourceCount }, (_, at) => ({
    user_book_id: 1_000 + at,
    source: "kindle",
    title: `Source ${String(at)}`,
    author: `Author ${String(at % 300)}`,
    category: "books",
    book_tags:
      at % 3 === 0
        ? [{ id: 5_000 + at, name: `topic-${String(at % 25)}` }]
        : [],
    updated_at: "2026-01-01T00:00:00Z",
    highlights: Array.from(
      {
        length:
          Math.floor(highlightCount / sourceCount) +
          (at < highlightCount % sourceCount ? 1 : 0),
      },
      (_, place) => passage((id += 1), place),
    ),
  }));
}

/** Every row's natural key with its tags and the row it points at, as Marfa holds them. */
async function held(marfa: MarfaClient): Promise<Map<string, string>> {
  const rows = [
    ...(await rowsOf(marfa, "readwise.source")).values(),
    ...(await rowsOf(marfa, "readwise.highlight")).values(),
  ];
  const keys = new Map(rows.map((row) => [row.id, String(row.source_id)]));
  const under = new Map<string, string[]>();
  let cursor: string | undefined;
  do {
    const { data, error } = await marfa.GET("/edges", {
      params: {
        query: {
          edge_type: "excerpt-of",
          limit: 500,
          ...(cursor !== undefined && { cursor }),
        },
      },
    });
    assert.ok(data, JSON.stringify(error));
    for (const edge of data.data)
      under.set(edge.from_id, [
        ...(under.get(edge.from_id) ?? []),
        String(keys.get(edge.to_id)),
      ]);
    cursor = data.next_cursor ?? undefined;
  } while (cursor !== undefined);
  const found = new Map<string, string>();
  const ids = [...keys.keys()];
  for (let at = 0; at < ids.length; at += 100) {
    const { data, error } = await marfa.POST("/items/bulk-get", {
      body: { ids: ids.slice(at, at + 100), include: ["metadata"] },
    });
    assert.ok(data?.metadata, JSON.stringify(error));
    data.data.forEach(({ id }, place) => {
      found.set(
        String(keys.get(id)),
        said(data.metadata?.[place]?.tags ?? [], under.get(id) ?? []),
      );
    });
  }
  return found;
}

const said = (tags: readonly string[], under: readonly string[]): string =>
  `tags ${[...tags].sort().join()} under ${under.join()}`;

function expected(sources: readonly ReaderFixtureSource[]) {
  return new Map(
    sources.flatMap((source): [string, string][] => {
      const key = `proof:source:${String(source.user_book_id)}`;
      return [
        [
          key,
          said(
            (source.book_tags ?? []).map(({ name }) => name),
            [],
          ),
        ],
        ...source.highlights.map((one): [string, string] => [
          `proof:highlight:${String(one.id)}`,
          said(
            one.id === taggedWithIt
              ? []
              : [
                  ...(one.tags ?? []).map(({ name }) => name),
                  ...(one.is_favorite === true ? ["favorite"] : []),
                ],
            [key],
          ),
        ]),
      ];
    }),
  );
}

interface Seen {
  sent: number;
  limited: number;
}

async function finishesInOneRun(
  marfa: MarfaClient,
  manager: MarfaClient,
  url: string,
  statement: string,
  after: (seen: Seen) => Promise<string>,
): Promise<void> {
  const token = "readwise-first-sync-token";
  const vendor = await readwiseVendor({ token, pageSize: 1_000 });
  vendor.sources.push(...library());
  const proxy = new Proxy(url);
  await proxy.start();
  try {
    const { id: keyId, key } = await hostMintedKey(url, "readwise");
    const runner = new ConnectorUnderProof(
      "readwise",
      proxy.url,
      key,
      {
        readwise_account: "proof",
        readwise_access_token: token,
        readwise_api_url: `${vendor.base}/v2/`,
      },
      undefined,
      url,
    );
    await check(statement, async () => {
      let limited = 0;
      proxy.after = (_, response) => {
        if (response.status === 429) limited += 1;
        return false;
      };
      const { code, output } = await runner.once();
      assert.equal(code, 0, output);
      const said = await after({ sent: proxy.requests.length, limited });
      assert.deepEqual(
        (await runsOf(manager, keyId)).map(({ outcome }) => outcome),
        ["succeeded"],
      );
      const found = await held(marfa);
      assert.equal(found.size, sourceCount + highlightCount);
      for (const [name, what] of expected(vendor.sources))
        assert.equal(found.get(name), what, name);
      return `${String(found.size)} rows, ${said}`;
    });
  } finally {
    await proxy.stop();
    await vendor.close();
  }
}

const everything = `a first sync of ${String(sourceCount)} sources and ${String(highlightCount)} highlights finishes in one run, with every row, connection, tag and favorite`;

export async function proveReadwiseFirstSync(
  marfa: MarfaClient,
  manager: MarfaClient,
  url: string,
): Promise<void> {
  await finishesInOneRun(
    marfa,
    manager,
    url,
    `readwise-first-sync: under Marfa's default limit, ${everything}, in at most ${String(mostRequests)} requests`,
    async ({ sent, limited }) => {
      // Marfa answers only the settings that an owner set.
      const { data: config } = await marfa.GET("/config");
      assert.ok(config);
      assert.deepEqual(
        Object.keys(config).filter((name) => name.startsWith("rate_limit")),
        [],
      );
      assert.equal(limited, 0);
      assert.ok(sent <= mostRequests, `${String(sent)} requests`);
      return `${String(sent)} requests, none refused for the limit`;
    },
  );
}

/** A limit that the same sync meets more than once. */
export async function proveReadwiseLimitedSync(
  marfa: MarfaClient,
  manager: MarfaClient,
  url: string,
): Promise<void> {
  const limit = async (requests: number | null, seconds: number | null) => {
    const { error } = await marfa.PATCH("/config", {
      body: {
        rate_limit_requests: requests,
        rate_limit_window_seconds: seconds,
      },
    });
    assert.equal(error, undefined, JSON.stringify(error));
  };
  // Before the connector's key is first used: a window keeps the length it began with.
  await limit(60, 10);
  await finishesInOneRun(
    marfa,
    manager,
    url,
    `readwise-limited-sync: where Marfa takes 60 requests every 10 seconds, ${everything}`,
    async ({ sent, limited }) => {
      await limit(null, null);
      assert.ok(limited > 0, "the run never met the limit");
      return `${String(sent)} requests, ${String(limited)} refused for the limit and sent again`;
    },
  );
}
