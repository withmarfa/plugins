import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import {
  LinkTaken,
  Unreachable,
  type Change,
  type DeleteBatch,
  type Entry,
  type Item,
  type JsonValue,
  type OutboundIntent,
  type PreflightContext,
  type WatchContext,
} from "@withmarfa/connector";
import { readwiseVendor } from "../../../scripts/proof/readwise-vendor.js";
import { onChange, preflight, remake } from "../src/outbound.js";
import type { settings } from "../src/settings.js";
import { highlightFields, highlightType, sourceFields } from "../src/types.js";

type Vendor = Awaited<ReturnType<typeof readwiseVendor>>;

export function rowOf(
  type: "source" | "highlight" | "book" | "list",
  properties: Record<string, unknown>,
  more: Partial<Item> = {},
): Item {
  const at = "2026-10-15T00:00:00Z";
  return {
    id: `row-${type}`,
    type: `readwise.${type}`,
    source: "readwise",
    properties: { account: "primary", ...properties },
    state: "active",
    version: 1,
    fingerprint: null,
    read_only_reason: null,
    schema_version: 1,
    occurred_at: at,
    created_at: at,
    updated_at: at,
    last_activity_at: at,
    trashed_at: null,
    restored_at: null,
    read_only: false,
    web_url: "http://localhost:8600/i/item",
    app_url: "marfa://instance/item",
    ...more,
  };
}

export function changeOf(
  kind: Change["kind"],
  item: Item,
  more: Partial<Change> = {},
): Change {
  return { kind, item, changed: new Set<string>(), ...more };
}

/** The vendor on a token of its own, and the part of the kit that a write goes through: its journal, links and state. */
export async function carrying(env: Record<string, unknown> = {}) {
  const token = randomUUID();
  const vendor: Vendor = await readwiseVendor({ token });
  const intents = new Map<string, OutboundIntent>();
  const links = new Map<string, string>();
  // The rows that a create linked. The connector brought in any other that holds a link.
  const made = new Set<string>();
  const state = new Map<string, unknown>();
  const conditions = new Map<string, string>();
  const kept = new Map<string, JsonValue>();
  const held: DeleteBatch[] = [];
  const members: Item[] = [];
  let stopAt: "journal" | "link" | "acknowledge" | undefined;
  let tokens = 0;
  const stopping = (at: typeof stopAt) => {
    if (stopAt !== at) return;
    stopAt = undefined;
    throw new Error(`stopped at ${String(at)}`);
  };
  const put = (id: string, next: Partial<OutboundIntent>): OutboundIntent => {
    const intent = { ...intents.get(id), ...next } as OutboundIntent;
    intents.set(id, structuredClone(intent));
    return structuredClone(intent);
  };
  const context = {
    env: {
      readwise_account: "primary",
      readwise_access_token: token,
      readwise_api_url: `${vendor.base}/v2/`,
      readwise_reader_api_url: `${vendor.base}/v3/`,
      readwise_books_api_url: `${vendor.base}/books/api/v1/`,
      ...env,
    },
    signal: new AbortController().signal,
    waitUntil: () => Promise.reject(new Error("unexpected rate-limit wait")),
    outbound: {
      get: (id: string) => structuredClone(intents.get(id)),
      save: async (
        change: Change,
        saved: Pick<OutboundIntent, "request" | "baseline">,
      ) =>
        Promise.resolve(
          put(change.item.id, {
            token: String((tokens += 1)),
            change: structuredClone(change),
            acknowledged: false,
            ...structuredClone(saved),
          }),
        ),
      advance: async (
        id: string,
        _token: string,
        next: Pick<OutboundIntent, "request" | "baseline">,
      ) => {
        stopping("journal");
        return Promise.resolve(
          put(id, { token: String((tokens += 1)), ...structuredClone(next) }),
        );
      },
      prepareRetry: async (id: string) => {
        put(id, {});
        Reflect.deleteProperty(intents.get(id) ?? {}, "requestNotApplied");
        return Promise.resolve();
      },
      acknowledge: async (id: string, given: string) => {
        stopping("acknowledge");
        if (intents.get(id)?.token !== given)
          throw new Error("outbound intent token does not match");
        put(id, { acknowledged: true });
        return Promise.resolve();
      },
    },
    setLink: async (item: Item, link: string) => {
      stopping("link");
      const holder = links.get(link);
      if (holder !== undefined && holder !== item.id)
        throw new LinkTaken(`${link} is held`);
      links.set(link, item.id);
      if (item.source_id == null) made.add(item.id);
      return Promise.resolve();
    },
    linked: () => Promise.resolve({ rows: members, waiting: [] }),
    inspect: (_type: string, { links: asked }: { links: string[] }) =>
      Promise.resolve({
        items: asked.flatMap((link) => {
          const id = links.get(link);
          return id === undefined
            ? []
            : [
                {
                  id,
                  state: "active",
                  properties: { canonical_key: link },
                  ...(!made.has(id) && { source_id: link }),
                },
              ];
        }),
        tombstones: [],
      }),
    written: (type: string) => [
      ...(type === highlightType.id ? highlightFields : sourceFields),
      "@tags",
    ],
    keepBeforeTrash: (item: Item, value: JsonValue) => {
      kept.set(item.id, structuredClone(value));
      return Promise.resolve(true);
    },
    holdDeletes: (batch: DeleteBatch) => held.push(batch),
    state: {
      get: (key: string) => structuredClone(state.get(key)),
      set: (key: string, value: unknown) => state.set(key, value),
    },
    log: {
      condition: (key: string, message: string) => conditions.set(key, message),
      clear: () => undefined,
      info: () => undefined,
    },
  } as unknown as WatchContext<typeof settings> &
    PreflightContext<typeof settings>;
  const settled = async <T>(id: string, work: () => Promise<T>): Promise<T> => {
    try {
      const result = await work();
      const intent = intents.get(id);
      if (intent !== undefined && !intent.acknowledged)
        throw new Error("outbound success requires a durable acknowledgment");
      intents.delete(id);
      return result;
    } catch (error) {
      if (
        error instanceof Unreachable &&
        error.requestNotApplied === true &&
        intents.has(id)
      )
        put(id, { requestNotApplied: true });
      throw error;
    }
  };
  return {
    vendor,
    context,
    intents,
    links,
    made,
    state,
    conditions,
    held,
    /** The rows connected to whatever is asked about. */
    members,
    change: (change: Change): Promise<Entry | undefined> =>
      settled(change.item.id, () => onChange(change, context)),
    remake: (change: Change): Promise<boolean> =>
      settled(change.item.id, () => {
        const beforeTrash = kept.get(change.item.id);
        return remake(
          { ...change, ...(beforeTrash !== undefined && { beforeTrash }) },
          context,
        );
      }),
    preflight: (changes: { purges?: Change[]; trashes?: Change[] }) =>
      preflight({ purges: [], trashes: [], ...changes }, context),
    stopAt: (at: NonNullable<typeof stopAt>) => {
      stopAt = at;
    },
    sent: () =>
      vendor.writes.map(({ method, path, body }) =>
        [
          method,
          path,
          ...(Object.keys(body).length > 0 ? [JSON.stringify(body)] : []),
        ].join(" "),
      ),
  };
}
export type Carrying = Awaited<ReturnType<typeof carrying>>;

/** A 429 holds its token until it ends by the wall clock, so a test that goes on after one moves the clock. */
export function pastTheLimit(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 61_000);
}
