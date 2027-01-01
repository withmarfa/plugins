import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join, resolve as resolvePath } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CONTRACT_VERSION } from "@withmarfa/client";
import { shippedConnection } from "../src/shipped.js";
import { refusedProperties } from "./property-values.js";
import { createResettingServer } from "../../scripts/proof/resetting-server.js";

export interface Row {
  id: string;
  type: string;
  source: string;
  source_id: string | undefined;
  properties: Record<string, unknown>;
  state: "active" | "archived" | "trashed";
  tier: "feed" | "library";
  version: number;
  occurred_at: string;
  created_at: string;
  updated_at: string;
  trashed_at?: string;
  trashed_with?: string;
  trashed_by_cascade?: true;
  trashed_by_server?: boolean;
  read_only_reason?: string | null;
}

export interface Run {
  outcome: string;
  started_at: string;
  finished_at: string;
  summary?: string;
  error?: string;
  run_requested_at?: string | null;
}

interface TableRowHeld {
  values: Record<string, unknown>;
  updated_at: string;
}

export interface Request {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | undefined>;
  body: unknown;
  onClose: (listener: () => void) => void;
}

export interface Delivery {
  id: string;
  endpoint_id: string;
  received_at: string;
  method: string;
  query: string;
  headers: [string, string][];
  body: Buffer;
  duplicate_of: string | null;
  handled_at: string | null;
  outcome: string | null;
}

interface Held {
  waiting: boolean;
  record: Record<string, unknown>;
  link?: string;
  updated_at: string;
}

interface PurgedLink {
  link: string;
  purged_at: string;
  restored_at: string | null;
}

/** A write a helper refuses as the instance would refuse it over HTTP. */
export class ScriptedRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${String(status)} ${code} ${JSON.stringify(details)}`);
  }
}

export interface EdgeRow {
  id: string;
  from_id: string;
  to_id: string;
  edge_type: string;
  properties: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  version: number;
}

export type Event =
  | {
      id: number;
      event: string;
      item: Row;
      metadata?: Record<string, unknown>;
      /** The row whose restore brought this one back. */
      restored_with?: { id: string; type: string };
    }
  | {
      id: number;
      event: string;
      edge: EdgeRow;
      /** The edge source's type and source when announced, which a purge has
       *  taken by read time. */
      from: { type: string; source: string } | undefined;
      purged_with?: string;
    };

interface Refusal {
  status: number;
  code: string;
  message: string;
  retryAfter?: string;
  details?: Record<string, unknown>;
}

interface EntryError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

interface Landing {
  outcome: "created" | "updated" | "skipped" | "errored";
  id?: string;
  reason?: "trashed" | "unchanged";
  error?: EntryError;
}

/** What a version held, written when a write leaves it. A state move, trash or
 *  restore writes none (`versions/state-keeps-history`). */
interface Snapshot {
  writer: Writer | null;
  version: number;
  type: string;
  properties: Record<string, unknown>;
  occurred_at: string;
  created_at: string;
}

interface Writer {
  kind: "key" | "app";
  id: string;
  name: string;
}
interface StateWriter {
  kind: "browser" | "app" | "key" | "local";
  id: string;
  name: string;
}
const ownerWriter: Writer = { kind: "app", id: "owner-app", name: "Owner app" };
const connectorWriter: Writer = { kind: "key", id: "key-1", name: "scripted" };
const personWriter: StateWriter = {
  kind: "browser",
  id: "person",
  name: "A person",
};

const words = ["not_started", "in_progress", "completed", "canceled"];

// `stub-against-marfa.test.ts` holds these fields to the server's.
export const coreTask = {
  id: "core.task",
  fields: {
    title: { type: "string", required: true },
    description: { type: "string" },
    body: { type: "string" },
    due_at: { type: "datetime" },
    starts_at: { type: "datetime" },
    timezone: { type: "string" },
    completed_at: { type: "datetime" },
    status: {
      type: "status",
      status_values: words.map((value) => ({ value, group: value })),
    },
    priority: {
      type: "enum",
      enum_values: ["low", "medium", "high", "urgent"],
    },
    place: { type: "string" },
    precision: { type: "enum", enum_values: ["year", "month", "day", "time"] },
    url: { type: "url" },
    assignees: {
      type: "array",
      items_type: "object",
      items_fields: { name: { type: "string" }, email: { type: "email" } },
    },
    notes: { type: "string" },
    recurrence: { type: "array", items_type: "string" },
  },
};

type Send = (status: number, payload: unknown) => void;
type Refuse = (
  status: number,
  code: string,
  message?: string,
  details?: Record<string, unknown>,
) => void;

/** As the server judges `read_only_reason`: absent, `null`, or text that is
 *  not only Unicode White_Space, as Rust's `trim` takes it, and at most 500
 *  Unicode scalars. */
function invalidReason(input: Record<string, unknown>): boolean {
  if (!Object.hasOwn(input, "read_only_reason")) return false;
  const value = input["read_only_reason"];
  if (value === null) return false;
  return (
    typeof value !== "string" ||
    /^\p{White_Space}*$/u.test(value) ||
    Array.from(value).length > 500
  );
}

function changedKeys(
  from: Record<string, unknown>,
  to: Record<string, unknown>,
  keys: Iterable<string>,
): Set<string> {
  const changed = new Set<string>();
  for (const key of keys) {
    if (JSON.stringify(from[key]) !== JSON.stringify(to[key])) changed.add(key);
  }
  return changed;
}

function tablesOf(type: Record<string, unknown>): Record<string, unknown> {
  return (type["tables"] ?? {}) as Record<string, unknown>;
}

export function canonicalType(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const tables = Object.entries(tablesOf(value)).map(([name, raw]) => {
    const table = raw as Record<string, unknown>;
    return [
      name,
      {
        ...table,
        columns: Object.fromEntries(
          Object.entries(
            (table["columns"] ?? {}) as Record<string, unknown>,
          ).map(([column, spec]) => [
            column,
            {
              required: false,
              searchable: false,
              ...(spec as Record<string, unknown>),
            },
          ]),
        ),
      },
    ] as const;
  });
  return {
    version: 0,
    ...value,
    ...(tables.length > 0 && { tables: Object.fromEntries(tables) }),
    fields: Object.fromEntries(
      Object.entries(fieldsOf(value)).map(([name, raw]) => {
        const field = {
          required: false,
          searchable: true,
          ...(raw as Record<string, unknown>),
        } as Record<string, unknown>;
        const format = field["format"];
        if (
          typeof format === "string" &&
          ["url", "email", "datetime", "date", "thumbnail"].includes(format)
        ) {
          field[field["type"] === "array" ? "items_type" : "type"] = format;
          delete field["format"];
        }
        return [name, field];
      }),
    ),
  };
}

function fieldsOf(type: Record<string, unknown>): Record<string, unknown> {
  return (type["fields"] ?? {}) as Record<string, unknown>;
}

/** A name's permission-map entry as marfa resolves it: exact first, then the
 *  longest-root wildcard, `*` last. */
function resolve(
  held: Record<string, string>,
  name: string,
): string | undefined {
  const exact = Object.hasOwn(held, name) ? held[name] : undefined;
  if (exact !== undefined) return exact;
  let best: string | undefined;
  let length = 0;
  for (const [pattern, access] of Object.entries(held)) {
    if (pattern === "*") {
      if (length === 0) best = access;
      continue;
    }
    if (!pattern.endsWith(".*")) continue;
    const root = pattern.slice(0, -2);
    if (name !== root && !name.startsWith(`${root}.`)) continue;
    if (root.length > length) {
      best = access;
      length = root.length;
    }
  }
  return best;
}

// Blank as Rust's `is_whitespace` has it, which JavaScript's `\s` is not.
function tagRefused(tag: string): boolean {
  return (
    /^\p{White_Space}*$/u.test(tag) ||
    /\p{Surrogate}/u.test(tag) ||
    Array.from(tag).length > 128 ||
    tag === "." ||
    tag === ".."
  );
}

let folders: Map<string, string> | undefined;

function pluginFolders(): Map<string, string> {
  if (folders !== undefined) return folders;
  folders = new Map();
  const root = resolvePath(import.meta.dirname, "../..");
  const connectors = join(root, "connectors");
  for (const folder of readdirSync(connectors)
    .sort()
    .map((name) => join(connectors, name, "plugin"))) {
    if (!existsSync(join(folder, "types"))) continue;
    for (const file of readdirSync(join(folder, "types"))) {
      if (!file.endsWith(".json")) continue;
      const id = file.slice(0, -".json".length);
      if (!folders.has(id)) folders.set(id, folder);
    }
  }
  return folders;
}

export class ScriptedServer {
  readonly key = "marfa_k1_scripted";
  readonly source: string;
  keySource: string;
  readonly sourceNames = new Map<
    string,
    { name?: string | undefined; mark?: string | undefined }
  >();
  grants: {
    sources?: string[];
    oauth_client_id?: string;
    permissions?: readonly string[];
    type_permissions?: Record<string, string>;
    metadata_permissions?: Record<string, string>;
    edge_permissions?: Record<string, string>;
    extension_permissions?: Record<string, string>;
    profile_permissions?: Record<string, string>;
    enforcement_override?: Record<string, unknown>;
  } = {};
  url = "";
  rows: Row[] = [];
  edges: EdgeRow[] = [];
  edgeSets: { id: string; edges: object }[] = [];
  readonly edgeTypes = new Map<string, Record<string, unknown>>([
    [
      "attached-to",
      {
        id: "attached-to",
        cardinality: "many-to-many",
        from_type_constraints: ["*"],
        to_type_constraints: ["*"],
        cascade_on_delete: "with-hosts",
        property_schema: {
          position: { type: "number", description: "Ordering." },
        },
        reverse_name: "has-attachment",
        written_from: "from",
        shipped: true,
      },
    ],
    [
      "references",
      {
        id: "references",
        cardinality: "many-to-many",
        from_type_constraints: ["*"],
        to_type_constraints: ["*"],
        cascade_on_delete: "orphan",
        property_schema: {},
        written_from: "from",
        shipped: true,
      },
    ],
    [
      "excerpt-of",
      {
        id: "excerpt-of",
        cardinality: "many-to-one",
        from_type_constraints: ["*"],
        to_type_constraints: ["*"],
        cascade_on_delete: "with-hosts",
        property_schema: {},
        written_from: "from",
        shipped: true,
      },
    ],
    [
      "about",
      {
        id: "about",
        cardinality: "many-to-many",
        from_type_constraints: ["*"],
        to_type_constraints: ["*"],
        cascade_on_delete: "orphan",
        property_schema: {},
        written_from: "from",
        shipped: true,
      },
    ],
    [
      "comments-on",
      {
        id: "comments-on",
        cardinality: "many-to-one",
        from_type_constraints: ["*"],
        to_type_constraints: ["*"],
        cascade_on_delete: "with-hosts",
        property_schema: {},
        written_from: "from",
        shipped: true,
      },
    ],
    [
      "derived-from",
      {
        id: "derived-from",
        cardinality: "many-to-many",
        from_type_constraints: ["*"],
        to_type_constraints: ["*"],
        cascade_on_delete: "orphan",
        property_schema: {},
        written_from: "from",
        shipped: true,
      },
    ],
    [
      "parent-of",
      {
        id: "parent-of",
        cardinality: "one-to-many",
        from_type_constraints: ["*"],
        to_type_constraints: ["*"],
        cascade_on_delete: "cascade",
        property_schema: {},
        reverse_name: "child-of",
        written_from: "to",
        shipped: true,
      },
    ],
    [
      "in-collection",
      {
        id: "in-collection",
        cardinality: "many-to-many",
        from_type_constraints: ["*"],
        to_type_constraints: ["role:container"],
        cascade_on_delete: "orphan",
        property_schema: {
          position: { type: "number", description: "Ordering." },
        },
        written_from: "from",
        shipped: true,
      },
    ],
    [
      "in-thread",
      {
        id: "in-thread",
        cardinality: "many-to-one",
        from_type_constraints: ["*"],
        to_type_constraints: ["*"],
        cascade_on_delete: "orphan",
        property_schema: {
          position: { type: "number", description: "Ordering." },
        },
        written_from: "from",
        shipped: true,
      },
    ],
  ]);
  readonly tags = new Map<string, string[]>();
  readonly blobs = new Map<string, { bytes: Buffer; mime_type: string }>();
  uploads = 0;
  // Mirrors the server's cap of 50 edges per type in a lookup.
  edgePageCap = 50;
  types = new Map<string, Record<string, unknown>>();
  /** What a type holds itself, for comparing a replacement; valid only for the
   *  type it was made with, so a test setting `types` directly is not judged
   *  against an older own. */
  readonly owned = new Map<
    string,
    { served: Record<string, unknown>; own: Record<string, unknown> }
  >();
  runs: Run[] = [];
  heartbeats = 0;
  registrations = 0;
  settings: Record<string, unknown> = {};
  unreadable = new Set<string>();
  secrets = new Set<string>();
  /** The settings a sign-in names for its client secret and token, which Marfa
   *  answers as set with no value, whatever they hold. */
  withheld = new Set<string>(["google_client_secret", "google_refresh_token"]);
  missing: string[] = [];
  /** Whether a connector host minted the key, which alone reads the settings
   *  door; others get `404`. */
  hosted = true;
  settingsReads = 0;
  accessTokenCalls = 0;
  /** What `POST /connectors/{id}/access-token` answers; unset, a token that lasts an hour. */
  accessToken:
    | (() => {
        status: number;
        body: unknown;
        headers?: Record<string, string>;
        /** Never answers, so the caller's own limit is what ends the request. */
        hang?: true;
      })
    | undefined;
  readOnlyTypes: string[] = [];
  registered: { name: unknown; description: unknown; at: string } | undefined;
  requests: Request[] = [];
  readonly log: Event[] = [];
  readonly entryRefusals = new Map<string, Refusal>();
  afterRead: ((request: Request) => void) | undefined;
  beforeAnswer: ((request: Request) => Promise<void> | void) | undefined;
  /** The connection is cut as an upload's first bytes arrive. */
  resetUploads = false;
  /** Apply the next state request, then lose its response. */
  loseStateAnswer = false;
  /** Lose the response to the next request on this route, having applied it
   *  or not; with `status`, answer that failure in its place, as a proxy
   *  does. */
  cutAnswer: { route: string; applied: boolean; status?: number } | undefined;
  /** Replace the next applied state write's acknowledgment payload. */
  stateAnswer: { value: unknown } | undefined;
  /** The owner's mapping as the mapping door answers: the default while unset;
   *  an unnamed kind keeps its type, on, at the feed. */
  mapping: {
    version: number;
    kinds: Record<
      string,
      {
        enabled?: boolean;
        target_type?: string;
        tier?: "feed" | "library";
        status_overrides?: Record<string, string>;
        tags?: "marfa" | "none" | { field: string };
        favorite?: boolean;
        owner_items?: boolean;
        fields?: Record<
          string,
          { from: string } | { fixed: unknown } | { template: string }
        >;
      }
    >;
    rewrites: {
      number: number;
      version: number;
      kinds: string[];
      requested_at: string;
    }[];
  } = { version: 0, kinds: {}, rewrites: [] };
  kindTypes: Record<string, string> = {};
  /** Answers the owner's items of a mapped type whatever `owner_items` says, as
   *  Marfa does to a run that read the mapping before the owner turned it on. */
  ownerItemsAnswered = false;
  /** Each kind's direction as its plugin declares it, two-way where unset. */
  kindDirections: Record<string, "in" | "out" | "both"> = {};
  /** Installed plugins' connector sources. `GET /plugins` names these and no others. */
  readonly connectorSources = new Set<string>();
  /** A source a connector's key claims, or a registration's key claims. */
  readonly claimedSources = new Set<string>();
  /** A connector registration's own source, after its plugin is gone. */
  readonly registrationSources = new Set<string>();
  /** A source that keeps an inbound endpoint. */
  readonly inboundSources = new Set<string>();
  /** A mapped target's listing includes every source, as it does when the key
   *  may read that type. */
  listReadableSources = false;
  /** The control answer omits `held_sources`, as a server that has not sent it. */
  omitHeldSources = false;
  readonly formerTargets = new Map<string, Set<string>>();
  private readonly savedTargets = new Map<string, string>();
  mappingReads = 0;
  control: { paused: boolean; run_requested_at: string | null } = {
    paused: false,
    run_requested_at: null,
  };
  controlReads = 0;
  controlRefusal: { status: number; code: string } | undefined;
  previews: {
    id: string;
    kind: string;
    item_id: string | null;
    mapping: Record<string, unknown> | null;
    status: "pending" | "ready" | "failed";
    result: Record<string, unknown> | null;
    error: string | null;
  }[] = [];
  readonly previewAnswers: { id: string; body: Record<string, unknown> }[] = [];
  readonly rewritesDone: number[] = [];
  /** Former target types the key cannot reach while a rewrite is open, as a
   *  server without that reach answers. */
  readonly withheldReach = new Set<string>();
  // The key is refused as a revoked one is: 401 at every door.
  revoked = false;
  // Types the owner registered in the place of the plugin's own, which the
  // plugin did not bring.
  readonly ownersTypes = new Set<string>();
  // The kinds of the connector installed, by name, with the type of each.
  private readonly kinds = new Map<string, string>();
  // Answers in Marfa's place each request `from` accepts, as a proxy that asks
  // for a sign-in does: with no contract header and no envelope.
  proxied: { status: number; from?: (request: Request) => boolean } | undefined;
  // A server before 0.0.145 answers an item without `read_only_reason`.
  readOnlyReasonField = true;
  // A server before 0.0.166 names no `trashed_by_server` on an item in the
  // bin, and what it logged stays without it.
  trashedByServerField = true;
  // Without it, as from a log that an older server wrote.
  restoredWithField = true;
  // The registration is gone: every door under it answers 404 until the
  // connector registers again.
  lost = false;
  /** What the hold answers for `ttl_seconds` where not the window: a non-number
   *  or none. */
  ttlAnswer: { value: unknown } | undefined;
  bodyCap: number | undefined;
  // Marfa's limit on a key's requests, over windows on this server's clock.
  limit: { requests: number; windowMs: number } | undefined;
  readonly limitWindows: { taken: number; refused: number }[] = [];
  private limitEnds = 0;
  // Refuses the first request that `from` accepts and every one after it, until
  // `ms` have passed.
  shut: { from: (request: Request) => boolean; ms: number } | undefined;
  private shutUntil: number | undefined;
  // A page of `GET /edges` or `GET /items` holds at most these, below the
  // server's 500.
  edgeListCap = 500;
  listCap = 500;
  tooOld = false;
  /** The log no longer holds the events up to this one. */
  retired = 0;
  // The cursor asked for is past the head, as after a restore.
  cursorAhead = false;
  incompleteAfter: number | undefined;
  withholdLive = false;
  stallAfter: number | undefined;
  liveCursorNull = false;
  liveCursor: string | undefined;
  /** Answers the list of inbound endpoints with a server error. */
  failEndpoints = false;
  endpoints: { id: string; retired_at: string | null }[] = [
    { id: "endpoint-1", retired_at: null },
  ];
  readonly deliveries: Delivery[] = [];
  holder: { process: string; until: number } | undefined;
  holdMs = 180_000;
  readonly holds: { process: string; released: boolean }[] = [];
  readonly tombstones = new Map<
    string,
    { purged_at: string; settled_at: string }
  >();
  readonly problems = new Map<string, Record<string, string>>();
  readonly states = new Map<string, Record<string, unknown>>();
  private readonly statesAt = new Map<string, string>();
  private readonly statesRestored = new Map<
    string,
    { restored_at: string; restored_event_id: string }
  >();
  private readonly agreementsBySource = new Map<string, Map<string, Held>>();
  private readonly purgedLinksBySource = new Map<
    string,
    Map<string, PurgedLink>
  >();
  /** Whether the connector's plugin is installed: `connectors/purged-link-uninstalled`. */
  pluginInstalled = true;

  get connectorState(): Record<string, unknown> | undefined {
    return this.states.get(this.keySource);
  }

  get agreements(): Map<string, Held> {
    let held = this.agreementsBySource.get(this.keySource);
    if (held === undefined) {
      held = new Map();
      this.agreementsBySource.set(this.keySource, held);
    }
    return held;
  }

  get purgedLinks(): Map<string, PurgedLink> {
    let held = this.purgedLinksBySource.get(this.keySource);
    if (held === undefined) {
      held = new Map();
      this.purgedLinksBySource.set(this.keySource, held);
    }
    return held;
  }
  private readonly refusals = new Map<string, Refusal[]>();
  private readonly refusalsWhere: {
    route: string;
    match: (request: Request) => boolean;
    refusal: Refusal;
  }[] = [];
  readonly snapshots = new Map<string, Snapshot[]>();
  private readonly writers = new Map<string, Writer>();
  private readonly stateWriters = new Map<string, StateWriter | null>();
  // Items a writer other than the connector's key moved between states, which
  // the connector's key may no longer purge.
  private readonly movedByOthers = new Set<string>();
  private readonly http = createResettingServer((req, res) => {
    void this.answer(req, res);
  });
  private sequence = 0;
  private clock = Date.parse("2026-09-25T00:00:00.000Z");
  private wall = this.clock;

  private readonly mintedTypes: readonly string[];

  private readonly minted: {
    type_permissions: Record<string, string>;
    edge_permissions: Record<string, string>;
  };

  constructor(
    source: string,
    minted: { types?: readonly string[]; edges?: readonly string[] } = {},
  ) {
    this.source = source;
    this.keySource = source;
    this.mintedTypes = [...(minted.types ?? [])];
    this.minted = {
      type_permissions: Object.fromEntries(
        (minted.types ?? []).map((type) => [type, "write"]),
      ),
      edge_permissions: Object.fromEntries(
        (minted.edges ?? []).map((edge) => [edge, "write"]),
      ),
    };
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => {
      this.http.listen(0, "127.0.0.1", resolve);
    });
    const { port } = this.http.address() as AddressInfo;
    this.url = `http://127.0.0.1:${String(port)}`;
    ScriptedServer.running.set(this.url, this);
    return this;
  }

  private handed = false;

  private installHeld(): void {
    if (this.handed || !this.installs) return;
    this.handed = true;
    for (const type of this.mintedTypes) {
      const folder = pluginFolders().get(type);
      if (folder !== undefined) {
        this.installFolder(folder);
        return;
      }
    }
  }

  private static readonly running = new Map<string, ScriptedServer>();

  static at(url: string | undefined): ScriptedServer | undefined {
    return url === undefined ? undefined : ScriptedServer.running.get(url);
  }

  installs = true;

  private connector(): Record<string, unknown> {
    const at = this.registered?.at ?? this.now();
    return {
      id: "connector-1",
      key_id: "key-1",
      source: this.keySource,
      name: this.registered?.name,
      description: this.registered?.description ?? null,
      registered_at: at,
      updated_at: at,
      last_heartbeat_at: null,
      read_only_types: this.readOnlyTypes,
      last_run: null,
      problems: {
        ...this.typesNotWritten(),
        ...this.problems.get(this.keySource),
      },
    };
  }

  // As `type_problems` in Marfa's connector_hosts.rs words them.
  private typesNotWritten(): Record<string, string> {
    const own = new Set(this.kinds.values());
    const problems: Record<string, string> = {};
    for (const [name, ofKind] of this.kinds) {
      const kind = this.mapping.kinds[name];
      const type = kind?.target_type ?? ofKind;
      if (
        kind?.enabled === false ||
        !own.has(type) ||
        this.permission(type) === "write"
      )
        continue;
      const plugin = this.source;
      const rest = !this.types.has(type)
        ? `remove the plugin ${plugin}, then install it and set up its connector again. This instance does not hold the type.`
        : this.ownersTypes.has(type)
          ? `remove the plugin ${plugin}, delete the type, then install the plugin and set up its connector again. The plugin did not bring the type here.`
          : `revoke its key, and its host makes a new one. The plugin ${plugin} brought the type, but the key does not hold it.`;
      problems[`type_not_written:${type}`] =
        `To let this connector write the type ${type}, ${rest}`;
    }
    return problems;
  }

  // With its items kept, as a forced delete keeps them, and out of the key.
  deleteType(id: string): void {
    this.types.delete(id);
    this.installs = false;
    this.grants.type_permissions = Object.fromEntries(
      Object.entries(
        this.grants.type_permissions ?? this.minted.type_permissions,
      ).filter(([type]) => type !== id),
    );
  }

  installType(type: Record<string, unknown>): void {
    if (type["parent"] === coreTask.id && !this.types.has(coreTask.id))
      this.store(coreTask);
    if (!this.types.has(String(type["id"]))) this.store(type);
  }

  installConnection(connection: Record<string, unknown>): void {
    const id = String(connection["id"]);
    if (this.edgeTypes.has(id)) return;
    this.edgeTypes.set(id, {
      from_type_constraints: [],
      to_type_constraints: [],
      cascade_on_delete: "orphan",
      property_schema: {},
      written_from: "from",
      ...connection,
      shipped: false,
    });
  }

  install(connector: {
    readonly types: readonly {
      readonly name?: string | undefined;
      readonly type: { readonly id: string };
    }[];
    readonly connections?: readonly { readonly id: string }[] | undefined;
  }): void {
    this.kinds.clear();
    for (const { name, type } of connector.types) {
      if (name !== undefined) this.kindTypes[name] = type.id;
      this.kinds.set(name ?? type.id, type.id);
    }
    this.handed = true;
    if (!this.installs) return;
    for (const { type } of connector.types) {
      this.installType({ ...type });
    }
    for (const connection of connector.connections ?? []) {
      if (shippedConnection(connection.id) === undefined) {
        this.installConnection({ ...connection });
      }
    }
  }

  installFolder(folder: string): void {
    const read = (directory: string): Record<string, unknown>[] => {
      let names: string[];
      try {
        names = readdirSync(join(folder, directory)).sort();
      } catch {
        return [];
      }
      return names
        .filter((name) => name.endsWith(".json"))
        .map(
          (name) =>
            JSON.parse(
              readFileSync(join(folder, directory, name), "utf8"),
            ) as Record<string, unknown>,
        );
    };
    const { connector } = JSON.parse(
      readFileSync(join(folder, "plugin.json"), "utf8"),
    ) as { connector: { kinds: { name: string; type: string }[] } };
    for (const { name, type } of connector.kinds) this.kindTypes[name] = type;
    for (const type of read("types")) this.installType(type);
    for (const connection of read("edge-types")) {
      this.installConnection(connection);
    }
  }

  mapOntoTickets(kind: string): void {
    for (const id of ["common.ticket", "common.ticket.task"]) {
      const file = new URL(
        `../../types/tickets/types/${id}.json`,
        import.meta.url,
      );
      this.installType(
        JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>,
      );
    }
    this.mapping.version += 1;
    this.mapping.kinds[kind] = {
      enabled: true,
      target_type: "common.ticket.task",
      tier: "feed",
    };
    this.saveMapping();
  }

  async stop(): Promise<void> {
    ScriptedServer.running.delete(this.url);
    this.http.closeAllConnections();
    await new Promise<void>((resolve) => {
      this.http.close(() => {
        resolve();
      });
    });
  }

  /** What a connector's process starts with, from one record: a capitalized
   *  name (`MARFA_API_URL`, `PATH`) is environment, a lowercase setting name is
   *  set in this server's settings door, where the connector reads it. */
  processEnv(
    values: Readonly<Record<string, unknown>>,
  ): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {
      MARFA_CONNECTOR_STAND_INS: "1",
    };
    const settings: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(values)) {
      if (/^[a-z]/.test(name)) {
        if (value !== undefined) settings[name] = value;
      } else
        env[name] =
          value === undefined
            ? undefined
            : typeof value === "string"
              ? value
              : JSON.stringify(value);
    }
    this.settings = settings;
    return env;
  }

  refuseNext(
    route: string,
    status: number,
    code: string,
    message = code,
    retryAfter?: string,
    details?: Record<string, unknown>,
  ): void {
    const queue = this.refusals.get(route) ?? [];
    queue.push({
      status,
      code,
      message,
      ...(retryAfter !== undefined && { retryAfter }),
      ...(details !== undefined && { details }),
    });
    this.refusals.set(route, queue);
  }

  refuseWhere(
    route: string,
    match: (request: Request) => boolean,
    status: number,
    code: string,
  ): void {
    this.refusalsWhere.push({
      route,
      match,
      refusal: { status, code, message: code },
    });
  }

  stopRefusing(): void {
    this.refusalsWhere.length = 0;
  }

  deliver(
    body: string | Buffer,
    headers: [string, string][] = [],
    duplicateOf: string | null = null,
  ): Delivery {
    const delivery: Delivery = {
      id: `delivery-${String(this.deliveries.length + 1)}`,
      endpoint_id: "endpoint-1",
      received_at: this.now(),
      method: "POST",
      query: "",
      headers,
      body: typeof body === "string" ? Buffer.from(body) : body,
      duplicate_of: duplicateOf,
      handled_at: null,
      outcome: null,
    };
    this.deliveries.push(delivery);
    return delivery;
  }

  private deliveryView(delivery: Delivery): Record<string, unknown> {
    const original =
      delivery.duplicate_of === null
        ? undefined
        : this.deliveries.find(
            (candidate) => candidate.id === delivery.duplicate_of,
          );
    return {
      id: delivery.id,
      endpoint_id: delivery.endpoint_id,
      received_at: delivery.received_at,
      method: delivery.method,
      query: delivery.query,
      headers: delivery.headers,
      size: delivery.body.length,
      sha256: "",
      duplicate_of:
        original === undefined
          ? null
          : { id: original.id, outcome: original.outcome },
      handled_at: delivery.handled_at,
      outcome: delivery.outcome,
    };
  }

  row(sourceId: string): Row {
    const row = this.rows.find((candidate) => candidate.source_id === sourceId);
    if (row === undefined) throw new Error(`no row ${sourceId}`);
    return row;
  }

  byId(id: string): Row {
    const row = this.rows.find((candidate) => candidate.id === id);
    if (row === undefined) throw new Error(`no row with id ${id}`);
    return row;
  }

  touch(sourceId: string, properties: Record<string, unknown>): void {
    const row = this.row(sourceId);
    this.write(row, { ...row.properties, ...properties });
  }

  /** Saves the mapping as it stands: a kind moved off a type no kind owns keeps
   *  that type as mapped-onto until a save makes it the target again. The door
   *  saves what a test set first. */
  saveMapping(): void {
    const owns = new Set(Object.values(this.kindTypes));
    for (const [name, kind] of Object.entries(this.mapping.kinds)) {
      const target = kind.target_type ?? this.kindTypes[name];
      if (target === undefined) continue;
      const before = this.savedTargets.get(name) ?? this.kindTypes[name];
      const formers = this.formerTargets.get(name) ?? new Set<string>();
      if (before !== undefined && before !== target && !owns.has(before))
        formers.add(before);
      formers.delete(target);
      this.formerTargets.set(name, formers);
      this.savedTargets.set(name, target);
    }
  }

  private rewriteFrom(kinds: readonly string[]): Record<string, string[]> {
    return Object.fromEntries(
      kinds.map((name) => {
        const kind = this.mapping.kinds[name];
        if (kind?.enabled === false) return [name, []];
        const target = kind?.target_type ?? this.kindTypes[name];
        const own = this.kindTypes[name];
        const types = new Set([
          ...(own === undefined ? [] : [own]),
          ...(this.formerTargets.get(name) ?? []),
        ]);
        if (target !== undefined) types.delete(target);
        return [name, [...types].sort()];
      }),
    );
  }

  private pendingRewrites(): unknown[] {
    return this.mapping.rewrites.map((rewrite) => ({
      ...structuredClone(rewrite),
      from: this.rewriteFrom(rewrite.kinds),
    }));
  }

  private movesOnto(row: Row, type: string): boolean {
    return (
      row.source === this.source &&
      this.formerlyMapped(row.type) &&
      this.mapping.rewrites.some((rewrite) =>
        rewrite.kinds.some((name) => {
          const kind = this.mapping.kinds[name];
          return (
            kind?.enabled !== false &&
            this.formerTargets.get(name)?.has(row.type) === true &&
            (kind?.target_type ?? this.kindTypes[name]) === type
          );
        }),
      )
    );
  }

  private formerlyMapped(type: string): boolean {
    return (
      !this.withheldReach.has(type) &&
      this.mapping.rewrites.some((rewrite) =>
        rewrite.kinds.some(
          (name) =>
            this.mapping.kinds[name]?.enabled !== false &&
            this.formerTargets.get(name)?.has(type) === true,
        ),
      )
    );
  }

  rewrite(
    sourceId: string,
    properties: Record<string, unknown>,
    occurredAt?: string,
  ): void {
    const row = this.row(sourceId);
    this.write(row, properties, occurredAt);
  }

  retype(id: string, type: string): Row {
    const row = this.byId(id);
    this.write(row, { ...row.properties }, undefined, type);
    return row;
  }

  edit(id: string, properties: Record<string, unknown>): Row {
    const row = this.byId(id);
    this.write(row, { ...row.properties, ...properties });
    return row;
  }

  /** Moves a row between states as a person does, unless `by` names another
   *  sign-in. A move Marfa refuses throws `ScriptedRefusal`. */
  transition(
    id: string,
    state: Row["state"],
    by: StateWriter | null = personWriter,
  ): Row {
    const row = this.byId(id);
    if (
      row.state === state ||
      (row.state === "trashed" && state === "archived")
    )
      throw new ScriptedRefusal(400, "invalid_transition");
    if (state === "trashed") this.bin(row, id, by, true);
    else if (row.state === "trashed") this.unbin(row, by, true);
    else {
      this.moved(id, by);
      row.state = state;
      row.updated_at = this.now();
      this.announce("item.state_changed", row);
    }
    return row;
  }

  // A server job's move, recorded as no writer, takes nothing from the key.
  private moved(id: string, by: StateWriter | null): void {
    this.stateWriters.set(id, by);
    if (by !== null && (by.kind !== "key" || by.id !== connectorWriter.id))
      this.movedByOthers.add(id);
  }

  stateWriter(id: string): StateWriter | null {
    return this.stateWriters.get(id) ?? null;
  }

  setStateWriter(id: string, writer: StateWriter | null): void {
    this.byId(id);
    this.moved(id, writer);
  }

  /** A person bins a row, which writes no version. `by` names a sign-in other
   *  than a person's, or null for the server's own job. */
  trash(id: string, by: StateWriter | null = personWriter): Row {
    const row = this.byId(id);
    if (row.state === "trashed")
      throw new ScriptedRefusal(404, "item_not_found");
    this.bin(row, id, by);
    return row;
  }

  private bin(
    row: Row,
    root: string,
    by: StateWriter | null,
    transition = false,
  ): void {
    this.moved(row.id, by);
    row.trashed_by_server = by === null;
    row.state = "trashed";
    if (root !== row.id) {
      row.trashed_with = root;
      row.trashed_by_cascade = true;
    }
    row.updated_at = this.now();
    row.trashed_at = row.updated_at;
    if (transition) this.announce("item.state_changed", row);
    this.cascadeFrom(row.id, root, by);
    this.announce("item.trashed", row);
  }

  /** A cascading edge type bins every active target at every depth, marked with
   *  the root; the part on a `with-hosts` edge is binned with its last host out
   *  of the bin. */
  private cascadeFrom(id: string, root: string, by: StateWriter | null): void {
    const rule = (edge: EdgeRow): unknown =>
      this.edgeTypes.get(edge.edge_type)?.["cascade_on_delete"];
    for (const edge of this.edges) {
      if (edge.from_id === id && rule(edge) === "cascade") {
        const target = this.byId(edge.to_id);
        if (target.state !== "trashed") this.bin(target, root, by);
      }
      if (edge.to_id === id && rule(edge) === "with-hosts") {
        const part = this.byId(edge.from_id);
        if (part.state === "trashed") continue;
        const hosted = this.edges.filter(
          (one) => one.from_id === part.id && rule(one) === "with-hosts",
        );
        if (hosted.every((one) => this.byId(one.to_id).state === "trashed"))
          this.bin(part, root, by);
      }
    }
  }

  cascadeTrash(
    id: string,
    root: string,
    by: StateWriter | null = personWriter,
  ): Row {
    const row = this.byId(id);
    this.bin(row, root, by);
    return row;
  }

  /** Restores a row as a person does, unless `by` names another sign-in. */
  restore(id: string, by: StateWriter | null = personWriter): Row {
    const row = this.byId(id);
    if (row.state !== "trashed")
      throw new ScriptedRefusal(400, "invalid_transition");
    this.unbin(row, by);
    return row;
  }

  private unbin(
    row: Row,
    by: StateWriter | null,
    transition = false,
    restoredWith?: Row,
  ): void {
    this.moved(row.id, by);
    row.state = "active";
    this.leaveBin(row);
    row.updated_at = this.now();
    if (transition) this.announce("item.state_changed", row);
    this.announce("item.restored", row, restoredWith);
    for (const taken of this.rows.filter(
      (candidate) =>
        candidate.state === "trashed" &&
        candidate.trashed_by_cascade === true &&
        candidate.trashed_with === row.id,
    ))
      this.unbin(taken, by, false, row);
  }

  private leaveBin(row: Row): void {
    Reflect.deleteProperty(row, "trashed_at");
    Reflect.deleteProperty(row, "trashed_with");
    Reflect.deleteProperty(row, "trashed_by_cascade");
    Reflect.deleteProperty(row, "trashed_by_server");
  }

  purge(sourceId: string): void {
    const row = this.row(sourceId);
    this.purgeById(row.id);
  }

  /** Takes a backup of a row and its agreement, and answers its restore. */
  backup(id: string): () => void {
    const row = structuredClone(this.byId(id));
    const agreement = structuredClone(this.agreements.get(id));
    return () => {
      this.rows.push(row);
      this.reclaim(row);
      for (const links of this.purgedLinksBySource.values()) links.delete(id);
      if (agreement !== undefined) this.agreements.set(id, agreement);
      this.announce("item.created", row);
    };
  }

  /** Restores an archive of everything held here into another Marfa, or into this
   *  one once its state was cleared, which then answers in this one's place. One
   *  before `connectors/state-restored` doesn't say where the restore ended. */
  restoreElsewhere({ marks = true, instance = "another-instance" } = {}): void {
    this.instanceId = instance;
    const at = this.now();
    for (const source of this.states.keys()) this.statesAt.set(source, at);
    for (const agreements of this.agreementsBySource.values())
      for (const agreement of agreements.values()) agreement.updated_at = at;
    for (const links of this.purgedLinksBySource.values())
      for (const one of links.values()) one.restored_at = at;
    this.problems.clear();
    this.tombstones.clear();
    this.log.length = 0;
    for (const row of this.rows) this.announce("item.created", row);
    for (const edge of this.edges) this.announceEdge("edge.created", edge);
    this.statesRestored.clear();
    if (marks)
      for (const source of this.states.keys())
        this.statesRestored.set(source, {
          restored_at: at,
          restored_event_id: String(this.head),
        });
  }

  clearState(): void {
    this.states.delete(this.keySource);
    this.statesRestored.delete(this.keySource);
    this.problems.delete(this.keySource);
    this.agreementsBySource.delete(this.keySource);
    this.purgedLinksBySource.delete(this.keySource);
  }

  linkOf(row: Pick<Row, "type" | "properties">): string | undefined {
    const field = this.types.get(row.type)?.["link_field"];
    if (typeof field !== "string") return undefined;
    const value = row.properties[field];
    return typeof value === "string" && value !== "" ? value : undefined;
  }

  private linkHolder(
    type: string,
    properties: Record<string, unknown>,
    except: string | undefined,
  ): Row | undefined {
    const value = this.linkOf({ type, properties });
    if (value === undefined) return undefined;
    return this.rows.find(
      (row) =>
        row.id !== except && row.type === type && this.linkOf(row) === value,
    );
  }

  private reclaim(row: Row): void {
    const link = this.linkOf(row);
    if (link !== undefined)
      this.tombstones.delete(`${row.type}\u0000link:${link}`);
    if (row.source_id !== undefined) {
      this.tombstones.delete(
        `${row.type}\u0000key:${row.source}:${row.source_id}`,
      );
    }
  }

  /** As a person purges it: `items/purge-live` refuses one outside the bin. */
  purgeById(id: string): void {
    if (this.byId(id).state !== "trashed") this.trash(id);
    this.remove(id);
  }

  /** Purges an item where it stands, as removing an app's data does. */
  removeWithApp(id: string): void {
    this.remove(id);
  }

  private remove(id: string, by?: string): void {
    const row = this.byId(id);
    this.rows = this.rows.filter((candidate) => candidate.id !== id);
    const at = this.now();
    const link = this.linkOf(row);
    if (link !== undefined) {
      this.tombstones.set(`${row.type}\u0000link:${link}`, {
        purged_at: at,
        settled_at: at,
      });
    }
    if (row.source_id !== undefined) {
      this.tombstones.set(
        `${row.type}\u0000key:${row.source}:${row.source_id}`,
        { purged_at: at, settled_at: at },
      );
    }
    for (const [source, held] of this.agreementsBySource) {
      const kept = held.get(id)?.link;
      if (kept !== undefined && source !== by && this.pluginInstalled) {
        const links =
          this.purgedLinksBySource.get(source) ?? new Map<string, PurgedLink>();
        links.set(id, { link: kept, purged_at: at, restored_at: null });
        this.purgedLinksBySource.set(source, links);
      }
      held.delete(id);
    }
    const withHosts = (edge: EdgeRow): boolean =>
      this.edgeTypes.get(edge.edge_type)?.["cascade_on_delete"] ===
      "with-hosts";
    const parts = this.edges
      .filter((edge) => edge.to_id === id && withHosts(edge))
      .map((edge) => edge.from_id);
    for (const edge of this.edges.filter(
      (candidate) => candidate.from_id === id || candidate.to_id === id,
    )) {
      this.announceEdge("edge.deleted", edge, id, row);
    }
    this.edges = this.edges.filter(
      (edge) => edge.from_id !== id && edge.to_id !== id,
    );
    this.announce("item.purged", row);
    // A part that went to the bin with its hosts goes with the last of them.
    for (const part of new Set(parts)) {
      const held = this.rows.find((candidate) => candidate.id === part);
      if (
        held?.state === "trashed" &&
        held.trashed_by_cascade === true &&
        !this.edges.some((edge) => edge.from_id === part && withHosts(edge))
      )
        this.remove(part, by);
    }
  }

  /**
   * A stale `PATCH ?conflict=auto` colliding on a `keep_both_copies` property
   * (`versions/copy-written`): the losing value goes on a new row of the
   * original's type and source, no natural key or link, tagged
   * `conflicted-copy` and joined by one `derived-from` edge.
   *
   * None of the original's other edges is copied (`versions/copy-edges-own`; a
   * test needing one draws it).
   *
   * `winning` is written to the original after the copy's events.
   */
  conflictedCopy(
    id: string,
    losing: Record<string, unknown>,
    winning?: Record<string, unknown>,
  ): Row {
    const original = this.byId(id);
    const field = this.types.get(original.type)?.["link_field"];
    const properties = { ...original.properties, ...losing };
    if (typeof field === "string") Reflect.deleteProperty(properties, field);
    const copy = this.newRow(
      original.type,
      original.source,
      undefined,
      properties,
      original.occurred_at,
      original.tier,
    );
    this.rows.push(copy);
    this.tags.set(copy.id, [
      ...(this.tags.get(original.id) ?? []),
      "conflicted-copy",
    ]);
    this.announce("item.created", copy);
    this.copyEdges(original, copy, false);
    this.drawEdge(copy.id, original.id, "derived-from");
    if (winning !== undefined)
      this.write(original, { ...original.properties, ...winning });
    return copy;
  }

  /**
   * Gives a conflicted copy the original's edges as `versions/copy-edges-own`
   * says, leaving off those the rules after it withhold. `asked` holds the
   * copy to the edges the key could have written (`versions/copy-edges-grants`).
   */
  private copyEdges(original: Row, copy: Row, asked: boolean): void {
    for (const edge of [...this.edges]) {
      const kind = this.edgeTypes.get(edge.edge_type);
      const outbound = edge.from_id === original.id;
      if (kind === undefined || outbound === (edge.to_id === original.id))
        continue;
      const written = kind["written_from"] ?? "from";
      const cardinality = String(kind["cardinality"]);
      const rule = kind["cascade_on_delete"];
      if (
        rule === "block" ||
        (outbound &&
          (written === "to" ||
            edge.edge_type === "derived-from" ||
            rule === "cascade" ||
            cardinality.startsWith("one-to-"))) ||
        (!outbound && (written !== "to" || cardinality.endsWith("-to-one")))
      )
        continue;
      const from = outbound ? copy.id : edge.from_id;
      const to = outbound ? edge.to_id : copy.id;
      const other = this.rows.find((row) => row.id === (outbound ? to : from));
      if (other === undefined || other.state === "trashed") continue;
      if (asked) {
        const fromType = outbound ? copy.type : other.type;
        const toType = outbound ? other.type : copy.type;
        if (
          resolve(
            this.grants.edge_permissions ?? this.minted.edge_permissions,
            edge.edge_type,
          ) !== "write" ||
          this.permission(fromType) !== "write" ||
          this.permission(toType) === "none"
        )
          continue;
      }
      this.drawEdge(from, to, edge.edge_type, edge.properties);
    }
  }

  /** The copies a `POST /items` naming `conflicted_copy_of` wrote, by their ids, with the original each was asked of. */
  readonly copiesAsked = new Map<string, string>();

  /**
   * A conflicted copy a client asks for (`versions/copy-asked`), written as
   * the contract says: under the client's id, tagged and joined to the
   * original. A repeat answers the copy as it stands, and an id another item
   * holds is `id_reused`.
   */
  private askedCopy(
    input: Record<string, unknown>,
    send: Send,
    refuse: Refuse,
  ): void {
    const named = ["source", "source_id", "version", "mode", "state", "edges"];
    const first = named.find((field) => input[field] !== undefined);
    if (first !== undefined) {
      refuse(400, "validation_error", first, { field: first });
      return;
    }
    const id = input["id"];
    if (typeof id !== "string") {
      refuse(400, "missing_required_field", "id", { field: "id" });
      return;
    }
    const original = this.rows.find(
      (row) => row.id === input["conflicted_copy_of"],
    );
    if (original === undefined || this.permission(original.type) === "none") {
      refuse(404, "item_not_found");
      return;
    }
    const held = this.rows.find((row) => row.id === id);
    if (held !== undefined) {
      if (this.copiesAsked.get(id) !== original.id) {
        refuse(409, "id_reused");
        return;
      }
      send(200, {
        item: { ...this.wire(held), edges: {} },
        metadata: this.metadata(held),
        acknowledged: true,
      });
      return;
    }
    const properties = { ...(input["properties"] ?? {}) } as Record<
      string,
      unknown
    >;
    const field = this.types.get(original.type)?.["link_field"];
    if (
      typeof field === "string" &&
      properties[field] === original.properties[field]
    )
      Reflect.deleteProperty(properties, field);
    const invalid = this.invalid(String(input["type"]), properties);
    if (invalid !== undefined) {
      refuse(400, invalid.code, invalid.message, invalid.details);
      return;
    }
    const copy = this.newRow(
      String(input["type"]),
      original.source,
      undefined,
      properties,
      input["occurred_at"] as string | undefined,
      input["tier"] === "feed" ? "feed" : "library",
      connectorWriter,
      id,
    );
    this.rows.push(copy);
    this.copiesAsked.set(id, original.id);
    this.tags.set(copy.id, [
      ...(this.tags.get(original.id) ?? []),
      "conflicted-copy",
    ]);
    this.announce("item.created", copy);
    this.copyEdges(original, copy, true);
    this.drawEdge(copy.id, original.id, "derived-from");
    send(201, {
      item: { ...this.wire(copy), edges: {} },
      metadata: this.metadata(copy),
    });
  }

  insert(
    sourceId: string | undefined,
    properties: Record<string, unknown>,
    type: string,
    source = this.source,
    writer: Writer = ownerWriter,
  ): Row {
    const row = this.newRow(
      type,
      source,
      sourceId,
      properties,
      undefined,
      "feed",
      writer,
    );
    this.rows.push(row);
    this.announce("item.created", row);
    return row;
  }

  requestsTo(method: string, path: string): Request[] {
    return this.requests.filter(
      (request) => request.method === method && request.path === path,
    );
  }

  get head(): number {
    return this.log[this.log.length - 1]?.id ?? 0;
  }

  private now(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  get time(): number {
    return this.clock;
  }

  advance(ms: number): void {
    this.clock += ms;
    this.wall += ms;
  }

  private announce(event: string, row: Row, restoredWith?: Row): void {
    this.log.push({
      id: this.log.length + 1,
      event,
      item: this.marked(row),
      metadata: this.metadata(row),
      ...(restoredWith !== undefined && {
        restored_with: { id: restoredWith.id, type: restoredWith.type },
      }),
    });
  }

  private marked(row: Row): Row {
    const { trashed_by_server: mark, ...rest } = row;
    return this.trashedByServerField && mark !== undefined
      ? { ...rest, trashed_by_server: mark }
      : rest;
  }

  private announceEdge(
    event: string,
    edge: EdgeRow,
    purgedWith?: string,
    taken?: Row,
  ): void {
    this.log.push({
      id: this.log.length + 1,
      event,
      edge: { ...edge },
      from: [...this.rows, ...(taken === undefined ? [] : [taken])]
        .filter((row) => row.id === edge.from_id)
        .map(({ type, source }) => ({ type, source }))[0],
      ...(purgedWith !== undefined && { purged_with: purgedWith }),
    });
  }

  private heldElsewhere(process: unknown): boolean {
    return (
      this.holder !== undefined &&
      this.holder.process !== process &&
      this.holder.until > this.wall
    );
  }

  private heldBy(process: unknown): boolean {
    return (
      this.holder !== undefined &&
      this.holder.process === process &&
      this.holder.until > this.wall
    );
  }

  private refuseHeld(res: ServerResponse): void {
    res.writeHead(409, {
      "Content-Type": "application/json",
      "X-Marfa-Contract": String(CONTRACT_VERSION),
    });
    res.end(
      JSON.stringify({
        error: {
          code: "connector_held",
          status: 409,
          message: "this process does not hold this connector",
          details:
            this.holder !== undefined && this.holder.until > this.wall
              ? { expires_at: new Date(this.holder.until).toISOString() }
              : {},
        },
      }),
    );
  }

  drawEdge(
    sourceId: string,
    targetId: string,
    edgeType: string,
    properties: Record<string, unknown> = {},
  ): EdgeRow {
    const at = this.now();
    this.sequence += 1;
    const edge: EdgeRow = {
      id: `edge-${String(this.sequence)}`,
      from_id: sourceId,
      to_id: targetId,
      edge_type: edgeType,
      properties: { ...properties },
      created_at: at,
      updated_at: at,
      version: 1,
    };
    this.edges.push(edge);
    this.announceEdge("edge.created", edge);
    return edge;
  }

  /** `PATCH /items/{id}` with edges alone, which is logged as the item's too, at
   *  the version it had (`versions/update-edges-only`). */
  patchEdges(id: string, write: () => void): void {
    this.announce("item.updated", this.byId(id));
    write();
  }

  removeEdge(id: string): void {
    const edge = this.edges.find((candidate) => candidate.id === id);
    if (edge === undefined) throw new Error(`no scripted edge ${id}`);
    this.edges = this.edges.filter((candidate) => candidate.id !== id);
    this.announceEdge("edge.deleted", edge);
  }

  /** `PATCH /edges/{id}`: moves one end or merges properties, keeping the id,
   *  with one `edge.updated` in the log. A refused move throws
   *  `ScriptedRefusal` with its code and changes nothing. */
  updateEdge(
    id: string,
    change: {
      from_id?: string;
      to_id?: string;
      properties?: Record<string, unknown>;
    },
  ): EdgeRow {
    const edge = this.edges.find((candidate) => candidate.id === id);
    if (edge === undefined) throw new ScriptedRefusal(404, "edge_not_found");
    const moves = (["from_id", "to_id"] as const).filter(
      (end) => change[end] !== undefined && change[end] !== edge[end],
    );
    const [end] = moves;
    const invalid = (path: string) =>
      new ScriptedRefusal(400, "validation_error", {
        errors: [{ path: `/${path}` }],
      });
    if (moves.length > 1) throw invalid("to_id");
    const kind = this.edgeTypes.get(edge.edge_type);
    if (kind === undefined) throw new Error(`no edge type ${edge.edge_type}`);
    const cardinality = String(kind["cardinality"]);
    // The end that stays must hold one edge of the type, or there is no one
    // edge to move.
    if (
      (end === "from_id" &&
        !["one-to-one", "one-to-many"].includes(cardinality)) ||
      (end === "to_id" && !["one-to-one", "many-to-one"].includes(cardinality))
    )
      throw invalid(end);
    const to = end === undefined ? undefined : change[end];
    const moved = { ...edge, ...(end !== undefined && { [end]: to }) };
    const source = this.rows.find((row) => row.id === moved.from_id);
    const target = this.rows.find((row) => row.id === moved.to_id);
    if (
      source === undefined ||
      target === undefined ||
      (end !== undefined &&
        (source.state === "trashed" || target.state === "trashed"))
    )
      throw new ScriptedRefusal(404, "item_not_found");
    if (end === undefined && change.properties === undefined)
      throw new ScriptedRefusal(400, "missing_required_field");
    if (end !== undefined && to !== undefined) {
      if (source.id === target.id)
        throw new ScriptedRefusal(400, "edge_cycle", {
          edge_type: edge.edge_type,
        });
      const allowed = (constraints: unknown, type: string) =>
        this.admits(constraints, type);
      if (!allowed(kind["from_type_constraints"], source.type))
        throw new ScriptedRefusal(400, "edge_constraint_violation", {
          source_type: source.type,
        });
      if (!allowed(kind["to_type_constraints"], target.type))
        throw new ScriptedRefusal(400, "edge_constraint_violation", {
          target_type: target.type,
        });
      if (
        cardinality === "one-to-one" &&
        this.edges.some(
          (other) =>
            other.id !== edge.id &&
            other.edge_type === edge.edge_type &&
            other[end] === to,
        )
      )
        throw new ScriptedRefusal(400, "edge_constraint_violation", {
          constraint: "cardinality",
          edge_type: edge.edge_type,
          [end]: to,
        });
      edge[end] = to;
    }
    edge.properties = { ...edge.properties, ...change.properties };
    edge.version += 1;
    edge.updated_at = this.now();
    this.announceEdge("edge.updated", edge);
    return edge;
  }

  targetsOf(sourceId: string, edgeType: string): string[] {
    return this.edges
      .filter(
        (edge) => edge.from_id === sourceId && edge.edge_type === edgeType,
      )
      .map((edge) => edge.to_id);
  }

  private snapshot(row: Row): void {
    this.snapshots.get(row.id)?.push({
      writer: this.writers.get(row.id) ?? null,
      version: row.version,
      type: row.type,
      properties: row.properties,
      occurred_at: row.occurred_at,
      created_at: this.now(),
    });
  }

  private write(
    row: Row,
    properties: Record<string, unknown>,
    occurredAt?: string,
    type?: string,
    writer = ownerWriter,
  ): void {
    if (writer === ownerWriter)
      this.assertTakes(type ?? row.type, properties, row.properties);
    this.snapshot(row);
    this.writers.set(row.id, writer);
    if (type !== undefined) row.type = type;
    row.properties = this.stored(row.type, properties);
    if (occurredAt !== undefined) row.occurred_at = occurredAt;
    row.version += 1;
    row.updated_at = this.now();
    this.announce("item.updated", row);
  }

  private newRow(
    type: string,
    source: string,
    sourceId: string | undefined,
    properties: Record<string, unknown>,
    occurredAt: string | undefined,
    tier: "feed" | "library",
    writer = ownerWriter,
    id?: string,
  ): Row {
    if (writer === ownerWriter) this.assertTakes(type, properties);
    const at = this.now();
    this.sequence += 1;
    const row: Row = {
      id:
        id ??
        `0190a000-0000-7000-8000-${String(this.sequence).padStart(12, "0")}`,
      type,
      source,
      source_id: sourceId,
      properties: this.stored(type, properties, true),
      state: "active",
      tier,
      version: 1,
      occurred_at: occurredAt ?? at,
      created_at: at,
      updated_at: at,
    };
    this.snapshots.set(row.id, []);
    this.writers.set(row.id, writer);
    return row;
  }

  instanceId = "scripted-instance";
  keyId = "key-1";
  tagWrites = 0;
  /** Runs once, as the next tag write arrives: another writer's change. */
  beforeTagWrite: ((id: string) => void) | undefined;

  setTags(id: string, tags: readonly string[]): void {
    this.tags.set(id, [...tags]);
    const row = this.rows.find((candidate) => candidate.id === id);
    if (row === undefined) return;
    row.updated_at = this.now();
    this.announce("metadata.changed", row);
  }

  private metadata(row: Row): Record<string, unknown> {
    return {
      item_id: row.id,
      tags: [...(this.tags.get(row.id) ?? [])],
      extensions: {},
    };
  }

  private writersOf(row: Row): Record<string, unknown> {
    return {
      writer: this.writers.get(row.id) ?? null,
      state_writer: this.stateWriters.get(row.id) ?? null,
    };
  }

  private wire(row: Row): Record<string, unknown> {
    const { read_only_reason: mark, ...rest } = this.marked(row);
    return {
      ...rest,
      ...(this.readOnlyReasonField && { read_only_reason: mark ?? null }),
      ...(row.source_id === undefined && { source_id: undefined }),
    };
  }

  private async answer(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    if (this.resetUploads && url.pathname === "/blobs") {
      this.uploads += 1;
      req.once("data", () => req.socket.destroy());
      return;
    }
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) chunks.push(chunk as Buffer);
    } catch {
      // The client gave up on the request while sending it.
      return;
    }
    const raw = Buffer.concat(chunks);
    const text = raw.toString("utf8");
    const body: unknown =
      text === "" || req.url?.startsWith("/blobs") === true
        ? undefined
        : JSON.parse(text);
    const method = req.method ?? "GET";
    const headers: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      headers[name] = Array.isArray(value) ? value.join(", ") : value;
    }
    const request = {
      method,
      path: url.pathname,
      query: url.searchParams,
      headers,
      body,
      onClose: (listener: () => void) => {
        res.on("close", () => {
          if (!res.writableEnded) listener();
        });
      },
    };
    this.requests.push(request);

    if (this.proxied !== undefined && this.proxied.from?.(request) !== false) {
      res.writeHead(this.proxied.status, { "Content-Type": "text/html" });
      res.end("<title>Sign in</title>");
      return;
    }

    const cut =
      this.cutAnswer?.route === `${method} ${url.pathname}`
        ? this.cutAnswer
        : undefined;
    const send: Send = (status, payload) => {
      let answered = { status, payload };
      if (cut !== undefined) {
        this.cutAnswer = undefined;
        if (cut.status === undefined) {
          res.destroy();
          return;
        }
        answered = {
          status: cut.status,
          payload: { error: { code: "bad_gateway", message: "bad_gateway" } },
        };
      }
      res.writeHead(answered.status, {
        "Content-Type": "application/json",
        "X-Marfa-Contract": String(CONTRACT_VERSION),
      });
      res.end(JSON.stringify(answered.payload));
    };
    const refuse: Refuse = (status, code, message = code, details) => {
      send(status, {
        error: { code, message, ...(details !== undefined && { details }) },
      });
    };

    if (this.revoked || req.headers.authorization !== `Bearer ${this.key}`) {
      refuse(401, "unauthorized");
      return;
    }
    await this.beforeAnswer?.(request);
    if (this.shut === undefined) this.shutUntil = undefined;
    else if (this.shutUntil !== undefined || this.shut.from(request)) {
      this.shutUntil ??= this.wall + this.shut.ms;
      const left = Math.ceil((this.shutUntil - this.wall) / 1000);
      if (left > 0) {
        res.setHeader("Retry-After", String(left));
        refuse(429, "rate_limited", "slow down");
        return;
      }
      this.shut = undefined;
    }
    if (this.limit !== undefined) {
      if (this.wall >= this.limitEnds) {
        this.limitEnds = this.wall + this.limit.windowMs;
        this.limitWindows.push({ taken: 0, refused: 0 });
      }
      const window = this.limitWindows.at(-1);
      if (window !== undefined && window.taken >= this.limit.requests) {
        window.refused += 1;
        const left = Math.ceil((this.limitEnds - this.wall) / 1000);
        res.setHeader("Retry-After", String(left));
        refuse(429, "rate_limited", "slow down", {
          retry_after_seconds: left,
        });
        return;
      }
      if (window !== undefined) window.taken += 1;
    }
    if (this.bodyCap !== undefined && Buffer.byteLength(text) > this.bodyCap) {
      refuse(413, "request_too_large");
      return;
    }
    const route = `${method} ${url.pathname}`;
    if (cut?.applied === false) {
      this.cutAnswer = undefined;
      res.destroy();
      return;
    }
    const matched = this.refusalsWhere.find(
      (one) => one.route === route && one.match(request),
    );
    const scripted = matched?.refusal ?? this.refusals.get(route)?.shift();
    if (scripted !== undefined) {
      if (scripted.retryAfter !== undefined) {
        res.setHeader("Retry-After", scripted.retryAfter);
      }
      refuse(
        scripted.status,
        scripted.code,
        scripted.message,
        scripted.details,
      );
      return;
    }

    const parts = url.pathname.split("/").filter((part) => part !== "");
    const input = (body ?? {}) as Record<string, unknown>;

    if (method === "GET" && url.pathname === "/") {
      send(200, { name: "scripted", instance_id: this.instanceId });
      return;
    }
    if (method === "GET" && url.pathname === "/keys/current") {
      send(200, {
        id: this.keyId,
        label: "scripted",
        source: this.keySource,
        sources: [],
        permissions: [],
        default_tier: "feed",
        ...this.minted,
        extension_permissions: {},
        metadata_permissions: {},
        profile_permissions: {},
        created_at: this.now(),
        expires_at: null,
        last_used_at: null,
        ...this.grants,
      });
      return;
    }
    if (parts[0] === "sources" && parts.length === 2) {
      const code = decodeURIComponent(parts[1] ?? "");
      const held = this.sourceNames.get(code) ?? {};
      if (method === "PATCH") {
        const next = { ...held };
        for (const field of ["name", "mark"] as const) {
          const value = input[field];
          if (value === null) next[field] = undefined;
          else if (typeof value === "string") next[field] = value;
        }
        this.sourceNames.set(code, next);
        Object.assign(held, next);
      }
      send(200, {
        source: code,
        name: held.name ?? code,
        name_from: held.name === undefined ? "key" : "set",
        ...(held.mark !== undefined && { mark: held.mark }),
      });
      return;
    }
    if (this.lost && parts[0] === "connectors" && parts[1] !== undefined) {
      refuse(404, "connector_not_found");
      return;
    }
    if (
      method === "GET" &&
      parts[0] === "connectors" &&
      parts[2] === "settings" &&
      parts.length === 3
    ) {
      if (!this.hosted) {
        refuse(404, "connector_not_found");
        return;
      }
      this.settingsReads += 1;
      const names = [
        ...new Set([
          ...Object.keys(this.settings),
          ...this.unreadable,
          ...this.withheld,
        ]),
      ];
      send(200, {
        plugin: this.source,
        settings: names.map((name) => {
          const unreadable = this.unreadable.has(name);
          const withheld = !unreadable && this.withheld.has(name);
          const value =
            unreadable || withheld ? null : (this.settings[name] ?? null);
          return {
            name,
            kind:
              typeof value === "boolean"
                ? "boolean"
                : typeof value === "number"
                  ? "number"
                  : "text",
            secret: unreadable || withheld || this.secrets.has(name),
            required: false,
            value,
            set: withheld || value !== null,
            unreadable,
          };
        }),
        missing: this.missing,
      });
      return;
    }
    if (
      method === "POST" &&
      parts[0] === "connectors" &&
      parts[2] === "access-token" &&
      parts.length === 3
    ) {
      if (!this.hosted) {
        refuse(404, "connector_not_found");
        return;
      }
      this.accessTokenCalls += 1;
      const answer = this.accessToken?.() ?? {
        status: 200,
        body: {
          access_token: `ya29.scripted-token-${String(this.accessTokenCalls)}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          scopes: [],
        },
      };
      if (answer.hang === true) return;
      for (const [name, value] of Object.entries(answer.headers ?? {})) {
        res.setHeader(name, value);
      }
      send(answer.status, answer.body);
      return;
    }
    if (method === "GET" && url.pathname === "/connectors") {
      send(200, {
        data: this.registrations === 0 || this.lost ? [] : [this.connector()],
      });
      return;
    }
    if (
      parts[0] === "plugins" &&
      parts[2] === "connector" &&
      parts.length === 3 &&
      method === "GET"
    ) {
      this.controlReads += 1;
      if (this.controlRefusal !== undefined) {
        refuse(this.controlRefusal.status, this.controlRefusal.code);
        return;
      }
      send(200, {
        plugin: parts[1],
        source: this.source,
        host: null,
        registration: null,
        ...this.control,
        mapping_version: this.mapping.version,
        rewrites: this.mapping.rewrites.length,
        previews: this.previews.filter((one) => one.status === "pending")
          .length,
        ...(this.omitHeldSources ? {} : { held_sources: this.heldSources() }),
      });
      return;
    }
    if (
      parts[0] === "plugins" &&
      parts[2] === "connector" &&
      parts[3] === "previews"
    ) {
      if (method === "GET" && parts.length === 4) {
        send(200, {
          data: this.previews.filter(
            (one) =>
              url.searchParams.get("status") === null ||
              one.status === url.searchParams.get("status"),
          ),
          next_cursor: null,
        });
        return;
      }
      if (method === "POST" && parts.length === 5) {
        const held = this.previews.find((one) => one.id === parts[4]);
        if (held === undefined) {
          refuse(404, "connector_preview_not_found");
          return;
        }
        if (held.status !== "pending") {
          refuse(409, "connector_preview_answered");
          return;
        }
        this.previewAnswers.push({ id: held.id, body: input });
        if (input["result"] !== undefined) {
          held.status = "ready";
          held.result = input["result"] as Record<string, unknown>;
        } else {
          held.status = "failed";
          held.error = input["error"] as string;
        }
        send(200, held);
        return;
      }
    }
    if (method === "GET" && parts[0] === "plugins" && parts.length === 1) {
      const at = this.now();
      const sources = this.connectorSources;
      send(200, {
        data: [...sources].sort().map((source) => ({
          name: source.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "connector",
          title: source,
          description: "A connector.",
          mark: "lucide:box",
          maker: "Test",
          marfa: "0.0.0",
          version: "0.0.0",
          types: [],
          edge_types: [],
          connector: {
            source,
            source_name: source,
            kinds: [],
            runs: { on: "host" },
          },
          connector_host: null,
          fingerprint: "0".repeat(64),
          installed_at: at,
          installed_by: null,
          updated_at: at,
        })),
        next_cursor: null,
      });
      return;
    }
    if (
      parts[0] === "plugins" &&
      parts[2] === "connector" &&
      parts[3] === "mapping"
    ) {
      if (method === "GET" && parts.length === 4) {
        this.mappingReads += 1;
        this.saveMapping();
        const answered = structuredClone(this.mapping);
        for (const [name, kind] of Object.entries(answered.kinds))
          if (!this.twoWay(name)) delete kind.owner_items;
        send(200, { ...answered, rewrites: this.pendingRewrites() });
        return;
      }
      if (method === "POST" && parts[4] === "rewrite" && parts[5] === "done") {
        const number = Number(input["number"]);
        this.rewritesDone.push(number);
        this.mapping.rewrites = this.mapping.rewrites.filter(
          (rewrite) => rewrite.number !== number,
        );
        send(200, { rewrites: this.pendingRewrites() });
        return;
      }
    }
    if (method === "GET" && parts[0] === "types" && parts.length === 2) {
      const type = this.types.get(decodeURIComponent(parts[1] ?? ""));
      if (type === undefined) {
        refuse(404, "type_not_found");
        return;
      }
      send(200, { fields: {}, ...type });
      return;
    }
    if (method === "POST" && url.pathname === "/connectors") {
      this.installHeld();
      // A registration removed takes its hold with it.
      if (this.lost) this.holder = undefined;
      this.lost = false;
      this.registrations += 1;
      this.readOnlyTypes = (input["read_only_types"] ?? []) as string[];
      this.registered = {
        name: input["name"],
        description: input["description"] ?? null,
        at: this.now(),
      };
      send(this.registrations === 1 ? 201 : 200, this.connector());
      return;
    }
    if (
      method === "POST" &&
      parts[0] === "connectors" &&
      parts[2] === "heartbeat"
    ) {
      this.heartbeats += 1;
      send(200, { last_heartbeat_at: this.now() });
      return;
    }
    if (method === "POST" && parts[0] === "connectors" && parts[2] === "runs") {
      const run = input as unknown as Run;
      const long = (value: unknown): boolean =>
        typeof value === "string" && value.length > 2000;
      if (long(run.summary) || long(run.error)) {
        refuse(
          400,
          "validation_error",
          "summary or error over 2000 characters",
        );
        return;
      }
      this.runs.push(run);
      const named: unknown = run.run_requested_at;
      if (
        typeof named === "string" &&
        this.control.run_requested_at !== null &&
        Date.parse(named) === Date.parse(this.control.run_requested_at)
      )
        this.control.run_requested_at = null;
      send(201, {
        ...run,
        id: `run-${String(this.runs.length)}`,
        reported_at: this.now(),
      });
      return;
    }
    if (
      method === "POST" &&
      parts[0] === "connectors" &&
      parts[2] === "endpoints"
    ) {
      this.sequence += 1;
      const endpoint = {
        id: `endpoint-${String(this.endpoints.length + 1)}`,
        retired_at: null,
      };
      this.endpoints.push(endpoint);
      send(201, {
        ...endpoint,
        connector_id: parts[1],
        label: input["label"] ?? null,
        duplicate_header:
          typeof input["duplicate_header"] === "string"
            ? input["duplicate_header"].toLowerCase()
            : null,
        path: `/inbound/in_${String(this.sequence).padStart(24, "0")}`,
        created_at: this.now(),
      });
      return;
    }
    if (
      method === "DELETE" &&
      parts[0] === "connectors" &&
      parts[2] === "endpoints"
    ) {
      const endpoint = this.endpoints.find(
        (candidate) => candidate.id === parts[3],
      );
      if (endpoint === undefined) {
        refuse(404, "endpoint_not_found");
        return;
      }
      endpoint.retired_at ??= this.now();
      send(200, {
        ...endpoint,
        connector_id: parts[1],
        label: null,
        duplicate_header: null,
        path: "/inbound/****abcd",
        created_at: this.now(),
      });
      return;
    }
    if (
      method === "GET" &&
      parts[0] === "connectors" &&
      parts[2] === "endpoints"
    ) {
      if (this.failEndpoints) {
        send(500, { error: "unavailable" });
        return;
      }
      send(200, {
        data: this.endpoints.map((endpoint) => ({
          ...endpoint,
          connector_id: parts[1],
          label: null,
          duplicate_header: null,
          path: "/inbound/****abcd",
          created_at: this.now(),
        })),
        next_cursor: null,
      });
      return;
    }
    if (
      method === "GET" &&
      parts[0] === "connectors" &&
      parts[2] === "deliveries" &&
      parts[4] === "body"
    ) {
      const delivery = this.deliveries.find(
        (candidate) => candidate.id === parts[3],
      );
      if (delivery === undefined) {
        refuse(404, "delivery_not_found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(delivery.body.length),
        "X-Marfa-Contract": String(CONTRACT_VERSION),
      });
      res.end(delivery.body);
      return;
    }
    if (
      method === "GET" &&
      parts[0] === "connectors" &&
      parts[2] === "deliveries"
    ) {
      const limit = Number(url.searchParams.get("limit") ?? "50");
      const from = Number(url.searchParams.get("cursor") ?? "0");
      const waiting = this.deliveries.filter(
        (delivery) => delivery.handled_at === null,
      );
      const page = waiting.slice(from, from + limit);
      send(200, {
        data: page.map((delivery) => this.deliveryView(delivery)),
        next_cursor:
          from + limit < waiting.length ? String(from + limit) : null,
      });
      return;
    }
    if (
      method === "POST" &&
      parts[0] === "connectors" &&
      parts[2] === "deliveries" &&
      parts[3] === "handled"
    ) {
      const ids = input["ids"] as string[];
      if (ids.length === 0 || ids.length > 200) {
        refuse(400, "validation_error");
        return;
      }
      const marked = ids.map((id) =>
        this.deliveries.find((delivery) => delivery.id === id),
      );
      if (marked.some((delivery) => delivery === undefined)) {
        refuse(404, "delivery_not_found");
        return;
      }
      for (const delivery of marked) {
        if (delivery?.handled_at !== null) continue;
        delivery.handled_at = this.now();
        delivery.outcome = String(input["outcome"]);
      }
      send(200, {
        data: marked.map((delivery) =>
          delivery === undefined ? null : this.deliveryView(delivery),
        ),
      });
      return;
    }
    if (parts[0] === "connectors" && parts[2] === "hold") {
      const process =
        method === "DELETE"
          ? (url.searchParams.get("process") ?? "")
          : String(input["process"]);
      const now = this.wall;
      if (method === "DELETE") {
        if (this.holder?.process === process) this.holder = undefined;
        this.holds.push({ process, released: true });
        send(200, { ok: true });
        return;
      }
      if (this.heldElsewhere(process)) {
        this.refuseHeld(res);
        return;
      }
      const renewed =
        this.holder?.process === process && this.holder.until > now;
      this.holder = { process, until: now + this.holdMs };
      this.holds.push({ process, released: false });
      res.setHeader("Date", new Date(now).toUTCString());
      send(200, {
        expires_at: new Date(this.holder.until).toISOString(),
        ttl_seconds:
          this.ttlAnswer === undefined
            ? this.holdMs / 1000
            : this.ttlAnswer.value,
        renewed,
      });
      return;
    }
    if (
      parts[0] === "connectors" &&
      parts[1] !== undefined &&
      parts.length === 2 &&
      method === "GET"
    ) {
      send(200, { ...this.connector(), id: parts[1] });
      return;
    }
    if (
      parts[0] === "connectors" &&
      parts[2] === "state" &&
      method === "DELETE"
    ) {
      this.clearState();
      send(200, { ok: true });
      return;
    }
    if (
      parts[0] === "connectors" &&
      parts[1] !== undefined &&
      parts.length === 2 &&
      method === "DELETE"
    ) {
      this.lost = true;
      this.holder = undefined;
      send(200, { ok: true });
      return;
    }
    if (
      parts[0] === "connectors" &&
      parts[2] === "state" &&
      (method === "GET" || method === "PUT")
    ) {
      if (method === "PUT") {
        const state = input["state"];
        if (typeof state !== "object" || state === null) {
          refuse(400, "validation_error");
          return;
        }
        if (!this.heldBy(input["process"])) {
          this.refuseHeld(res);
          return;
        }
        if (Buffer.byteLength(JSON.stringify(state)) > 512 * 1024) {
          refuse(400, "validation_error", "a state is at most 512 KiB");
          return;
        }
        const problems = input["problems"];
        if (
          Object.hasOwn(input, "problems") &&
          (typeof problems !== "object" ||
            problems === null ||
            Array.isArray(problems) ||
            Object.keys(problems).length > 200 ||
            Object.values(problems).some(
              (message) => typeof message !== "string" || message.length > 500,
            ) ||
            Buffer.byteLength(JSON.stringify(problems)) > 512 * 1024)
        ) {
          refuse(400, "validation_error", "invalid problems");
          return;
        }
        if (Object.hasOwn(input, "problems"))
          this.problems.set(
            this.keySource,
            structuredClone(problems) as Record<string, string>,
          );
        this.states.set(
          this.keySource,
          structuredClone(state) as Record<string, unknown>,
        );
        this.statesAt.set(this.keySource, this.now());
      }
      if (method === "PUT" && this.loseStateAnswer) {
        this.loseStateAnswer = false;
        res.destroy();
        return;
      }
      if (method === "PUT" && this.stateAnswer !== undefined) {
        const payload = this.stateAnswer.value;
        this.stateAnswer = undefined;
        send(200, payload);
        return;
      }
      send(200, {
        state: this.connectorState ?? {},
        problems: this.problems.get(this.keySource) ?? {},
        updated_at:
          this.connectorState === undefined
            ? null
            : (this.statesAt.get(this.keySource) ?? this.now()),
        ...(this.statesRestored.get(this.keySource) ?? {
          restored_at: null,
          restored_event_id: null,
        }),
      });
      return;
    }
    if (
      method === "POST" &&
      parts[0] === "connectors" &&
      parts[2] === "agreements" &&
      parts[3] === "lookup"
    ) {
      const ids = input["item_ids"] as string[];
      if (ids.length > 500) {
        refuse(400, "validation_error");
        return;
      }
      send(200, {
        data: ids.flatMap((id) => {
          const held = this.agreements.get(id);
          return held === undefined || !this.agreementVisible(id)
            ? []
            : [{ item_id: id, link: null, ...structuredClone(held) }];
        }),
        purged: [...new Set(ids)].flatMap((id) => {
          const kept = this.purgedLinks.get(id);
          return kept?.restored_at !== null
            ? []
            : [{ item_id: id, link: kept.link, purged_at: kept.purged_at }];
        }),
      });
      return;
    }
    if (
      method === "POST" &&
      parts[0] === "connectors" &&
      parts[2] === "agreements"
    ) {
      const set = (input["set"] ?? []) as {
        item_id: string;
        waiting: boolean;
        record: Record<string, unknown>;
        link?: string | null;
      }[];
      const clear = (input["clear"] ?? []) as string[];
      if (set.length > 500 || clear.length > 500) {
        refuse(400, "validation_error");
        return;
      }
      if (!this.heldBy(input["process"])) {
        this.refuseHeld(res);
        return;
      }
      if (
        set.some(
          (entry) =>
            Buffer.byteLength(JSON.stringify(entry.record)) > 16 * 1024,
        )
      ) {
        refuse(400, "validation_error", "a record is at most 16 KiB");
        return;
      }
      if (
        set.some(
          ({ link }) =>
            typeof link === "string" &&
            (link.length === 0 || link.length > 16_384 || link.includes("\0")),
        )
      ) {
        refuse(400, "validation_error", "a link is 1 to 16384 characters");
        return;
      }
      const skipped: string[] = [];
      for (const entry of set) {
        if (!this.agreementVisible(entry.item_id)) {
          skipped.push(entry.item_id);
          continue;
        }
        this.agreements.set(entry.item_id, {
          waiting: entry.waiting,
          record: structuredClone(entry.record),
          ...(typeof entry.link === "string" && { link: entry.link }),
          updated_at: this.now(),
        });
      }
      const written = set.length - skipped.length;
      let cleared = 0;
      for (const id of clear) {
        if (this.agreementVisible(id)) {
          if (this.agreements.delete(id)) cleared += 1;
        } else if (this.purgedLinks.delete(id)) cleared += 1;
        else skipped.push(id);
      }
      send(200, {
        written,
        cleared,
        skipped,
      });
      return;
    }
    if (
      method === "GET" &&
      parts[0] === "connectors" &&
      parts[2] === "agreements" &&
      parts[3] === "purged"
    ) {
      const limit = Number(url.searchParams.get("limit") ?? "50");
      const after = url.searchParams.get("cursor");
      const listed = [...this.purgedLinks]
        .map(([id, held]) => ({ item_id: id, ...held }))
        .sort(
          (one, other) =>
            one.purged_at.localeCompare(other.purged_at) ||
            one.item_id.localeCompare(other.item_id),
        )
        .filter(
          ({ item_id, purged_at }) =>
            after === null || `${purged_at} ${item_id}` > after,
        );
      const page = listed.slice(0, limit);
      const last = page.at(-1);
      send(200, {
        data: page,
        next_cursor:
          last !== undefined && listed.length > limit
            ? `${last.purged_at} ${last.item_id}`
            : null,
      });
      return;
    }
    if (
      method === "GET" &&
      parts[0] === "connectors" &&
      parts[2] === "agreements"
    ) {
      const limit = Number(url.searchParams.get("limit") ?? "50");
      const after = url.searchParams.get("cursor");
      const waiting = url.searchParams.get("waiting");
      const placeOf = (one: { item_id: string; updated_at: string }) =>
        `${one.updated_at} ${one.item_id}`;
      const listed = [...this.agreements]
        .filter(
          ([id, held]) =>
            this.agreementVisible(id) &&
            (waiting === null || held.waiting === (waiting === "true")),
        )
        .map(([id, held]) => ({
          item_id: id,
          link: null,
          ...structuredClone(held),
        }))
        .sort((one, other) => (placeOf(one) < placeOf(other) ? -1 : 1))
        .filter((one) => after === null || placeOf(one) > after);
      const page = listed.slice(0, limit);
      const last = page.at(-1);
      send(200, {
        data: page,
        next_cursor:
          last !== undefined && listed.length > limit ? placeOf(last) : null,
      });
      return;
    }
    if (method === "POST" && url.pathname === "/types/normalize") {
      const served = this.types.get(String(input["id"]));
      send(200, {
        type: canonicalType(input),
        registered_type:
          served === undefined
            ? null
            : canonicalType(this.ownOf(String(input["id"]), served)),
        resolved_type: served === undefined ? null : canonicalType(served),
      });
      return;
    }
    if (method === "GET" && url.pathname === "/events") {
      const named = url.searchParams.get("type")?.split(",") ?? [];
      // `events/type-unreadable`, `events/type-unknown`, `events/type-entry-order`
      const refused = named.find(
        (type) => !this.types.has(type) || this.permission(type) === "none",
      );
      if (refused !== undefined) {
        if (this.types.has(refused))
          refuse(403, "type_not_permitted", `Missing type.${refused}:read`);
        else
          refuse(400, "unknown_type", `Unknown type: ${refused}`, {
            type: refused,
          });
        return;
      }
      this.stream(url.searchParams, headers["last-event-id"], res);
      return;
    }
    if (
      parts[0] === "items" &&
      parts[2] === "tables" &&
      parts[1] !== undefined
    ) {
      this.tableDoor(method, parts, url, input, headers, send, refuse, res);
      return;
    }
    if (method === "GET" && url.pathname === "/items/stats") {
      this.countItems(url.searchParams, send);
      return;
    }
    if (method === "GET" && url.pathname === "/items") {
      const type = url.searchParams.get("type") ?? "";
      if (this.closed(type)) {
        refuse(403, "type_not_permitted", `Missing type.${type}:read`);
        return;
      }
      this.listItems(url.searchParams, send, refuse);
      this.afterRead?.(request);
      return;
    }
    if (
      method === "POST" &&
      url.pathname === "/items" &&
      input["conflicted_copy_of"] !== undefined
    ) {
      this.askedCopy(input, send, refuse);
      return;
    }
    if (method === "POST" && url.pathname === "/items") {
      const { outcome, id, error } = this.land(input);
      if (error !== undefined) {
        const status =
          { type_mismatch: 409, link_taken: 409, type_not_permitted: 403 }[
            error.code
          ] ?? 400;
        refuse(status, error.code, error.message, error.details);
        return;
      }
      const row = this.byId(String(id));
      send(outcome === "created" ? 201 : 200, {
        item: { ...this.wire(row), edges: this.hydrated(row.id) },
        metadata: this.metadata(row),
        ...(outcome === "skipped" && { acknowledged: true }),
      });
      return;
    }
    if (method === "POST" && url.pathname === "/blobs") {
      if (raw.length === 0) {
        refuse(400, "validation_error", "the upload holds no bytes");
        return;
      }
      const hash = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
      const mime = req.headers["content-type"] ?? "application/octet-stream";
      this.blobs.set(hash, { bytes: raw, mime_type: mime });
      this.uploads += 1;
      send(201, { hash, mime_type: mime, size_bytes: raw.length });
      return;
    }
    if (method === "GET" && url.pathname === "/edge-types") {
      send(200, { data: [...this.edgeTypes.values()], next_cursor: null });
      return;
    }
    if (method === "POST" && url.pathname === "/edges") {
      const source = this.rows.find((row) => row.id === input["from_id"]);
      if (source === undefined || source.state === "trashed") {
        refuse(404, "item_not_found");
        return;
      }
      if (
        url.searchParams.has("from_version") &&
        Number(url.searchParams.get("from_version")) !== source.version
      ) {
        refuse(409, "version_conflict");
        return;
      }
      const result = this.upsertEdge(input, 0);
      if (result.outcome === "errored") {
        refuse(400, result.error?.code ?? "unknown");
        return;
      }
      send(201, { edge: this.edges.find((edge) => edge.id === result.id) });
      return;
    }
    if (method === "POST" && url.pathname === "/edges/bulk") {
      const entries = (input["edges"] ?? []) as Record<string, unknown>[];
      const results = entries.map((entry, index) =>
        this.upsertEdge(entry, index),
      );
      send(200, {
        counts: {
          created: results.filter((r) => r.outcome === "created").length,
          updated: results.filter((r) => r.outcome === "updated").length,
          skipped: 0,
          errored: results.filter((r) => r.outcome === "errored").length,
        },
        results,
      });
      return;
    }
    if (method === "PATCH" && parts[0] === "edges" && parts[1] !== undefined) {
      const edge = this.edges.find((candidate) => candidate.id === parts[1]);
      if (edge === undefined) {
        refuse(404, "edge_not_found");
        return;
      }
      if (input["version"] !== edge.version) {
        refuse(409, "version_conflict");
        return;
      }
      try {
        const moved = this.updateEdge(edge.id, {
          ...(typeof input["from_id"] === "string" && {
            from_id: input["from_id"],
          }),
          ...(typeof input["to_id"] === "string" && { to_id: input["to_id"] }),
          ...(typeof input["properties"] === "object" &&
            input["properties"] !== null && {
              properties: input["properties"] as Record<string, unknown>,
            }),
        });
        send(200, { edge: moved });
      } catch (error) {
        if (!(error instanceof ScriptedRefusal)) throw error;
        refuse(error.status, error.code);
      }
      return;
    }
    if (method === "DELETE" && parts[0] === "edges" && parts[1] !== undefined) {
      const edge = this.edges.find((candidate) => candidate.id === parts[1]);
      if (edge === undefined) {
        refuse(404, "edge_not_found");
        return;
      }
      if (
        url.searchParams.has("from_version") &&
        Number(url.searchParams.get("from_version")) !==
          this.byId(edge.from_id).version
      ) {
        refuse(409, "version_conflict");
        return;
      }
      this.removeEdge(edge.id);
      send(200, { ok: true });
      return;
    }
    if (method === "GET" && url.pathname === "/edges") {
      const types = (url.searchParams.get("edge_type") ?? "")
        .split(",")
        .filter((type) => type !== "");
      const from = Number(url.searchParams.get("cursor") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "50");
      if (limit < 1 || limit > 500) {
        refuse(400, "validation_error", "limit is 1 to 500", {});
        return;
      }
      // Newest first. Pages are cut from every edge of the type, then edges the
      // key may not read are dropped whatever the target, so a page can be
      // short or empty with a cursor (`edges/read-list-withheld`,
      // `edges/read-list-short`).
      const all = this.edges
        .filter((edge) => types.length === 0 || types.includes(edge.edge_type))
        .reverse();
      const size = Math.min(limit, this.edgeListCap);
      send(200, {
        data: all
          .slice(from, from + size)
          .filter((edge) => this.mayReadEdge(edge)),
        next_cursor: from + size < all.length ? String(from + size) : null,
      });
      return;
    }
    if (
      method === "GET" &&
      parts[0] === "items" &&
      (parts[2] === "edges" || parts[2] === "backrefs") &&
      parts[1] !== undefined
    ) {
      // `readsSomeType` refuses a key reaching no type before the anchor is
      // looked at; the anchor is then read as `requireReadableRow` reads it,
      // bin included, an unreadable one answering as missing.
      if (this.reachesNoType()) {
        refuse(
          403,
          "type_not_permitted",
          "This credential's type permissions reach no type, so there is nothing on the data plane it may read.",
        );
        return;
      }
      const anchor = this.rows.find((candidate) => candidate.id === parts[1]);
      if (
        anchor === undefined ||
        this.hidden(anchor) ||
        this.permission(anchor.type) === "none"
      ) {
        refuse(404, "item_not_found");
        return;
      }
      const type = url.searchParams.get("edge_type");
      const from = Number(url.searchParams.get("cursor") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "50");
      // Cut from every edge of the anchor, then unreadable ones dropped, so a
      // page can be short or empty with a cursor (`edges/read-item-withheld`).
      const all = this.edges.filter(
        (edge) =>
          (parts[2] === "edges"
            ? edge.from_id === parts[1]
            : edge.to_id === parts[1]) &&
          (type === null || edge.edge_type === type),
      );
      send(200, {
        data: all
          .slice(from, from + limit)
          .filter((edge) => this.mayReadEdge(edge)),
        next_cursor: from + limit < all.length ? String(from + limit) : null,
      });
      return;
    }
    if (method === "POST" && url.pathname === "/items/lookup") {
      const type = String(input["type"]);
      if (this.permission(type) === "none") {
        refuse(403, "type_not_permitted", `Missing type.${type}:read`);
        return;
      }
      if (!this.types.has(type)) {
        refuse(400, "unknown_type", `Unknown type: ${type}`, { type });
        return;
      }
      send(200, this.lookup(input));
      this.afterRead?.(request);
      return;
    }
    if (method === "POST" && url.pathname === "/items/tombstones") {
      const type = String(input["type"]);
      const until = String(input["settled_at"]);
      const keys = this.tombstoneKeys(type, input);
      // As `plugins/reach-tombstones-own` and `items/tombstone-settle-grant`.
      if (
        !this.reachedByGrant(type) &&
        (this.permission(type) !== "write" ||
          input["source"] !== this.keySource)
      ) {
        refuse(403, "type_not_permitted", `Missing type.${type}:write`);
        return;
      }
      if (keys.length > 500) {
        refuse(400, "validation_error", "more than 500 values");
        return;
      }
      for (const key of keys) {
        const held = this.tombstones.get(key);
        if (held !== undefined && until > held.settled_at) {
          held.settled_at = until;
        }
      }
      send(200, { data: this.tombstonesOf(keys) });
      return;
    }
    if (method === "POST" && url.pathname === "/items/bulk") {
      // Judged from the text of the page, so one bad tag refuses every entry.
      const bad = (input["items"] as Record<string, unknown>[]).flatMap(
        ({ tags = [] }, index) => {
          const given = tags as string[];
          const at = given.findIndex(tagRefused);
          return at >= 0
            ? [`/items/${String(index)}/tags/${String(at)}`]
            : given.length > 100
              ? [`/items/${String(index)}/tags`]
              : [];
        },
      );
      if (bad[0] !== undefined) {
        refuse(400, "validation_error", "a tag is refused", {
          errors: [{ path: bad[0] }],
        });
        return;
      }
      send(200, this.bulk(input));
      return;
    }
    if (method === "POST" && url.pathname === "/items/bulk-get") {
      const ids = Array.isArray(input["ids"]) ? input["ids"] : [];
      if (ids.length > 100) {
        refuse(400, "validation_error", "at most 100 ids");
        return;
      }
      const found = [...new Set(ids.map(String))].flatMap((id) => {
        const row = this.rows.find((candidate) => candidate.id === id);
        return row === undefined || row.state === "trashed" ? [] : [row];
      });
      const include = Array.isArray(input["include"]) ? input["include"] : [];
      send(200, {
        data: found.map((row) => ({
          ...this.wire(row),
          ...(include.includes("writer") && this.writersOf(row)),
        })),
        ...(include.includes("metadata") && {
          metadata: found.map((row) => this.metadata(row)),
        }),
      });
      this.afterRead?.(request);
      return;
    }
    const id = parts[1];
    if (parts[0] === "items" && id !== undefined) {
      const found = this.rows.find((candidate) => candidate.id === id);
      const row = found === undefined || this.hidden(found) ? undefined : found;
      const move = (act: () => Row, answer: () => unknown): void => {
        try {
          act();
        } catch (error) {
          if (!(error instanceof ScriptedRefusal)) throw error;
          refuse(error.status, error.code);
          return;
        }
        send(200, answer());
      };
      if (method === "GET" && parts.length === 2) {
        if (
          row === undefined ||
          this.permission(row.type) === "none" ||
          (row.state === "trashed" && url.searchParams.get("state") !== "any")
        ) {
          refuse(404, "item_not_found");
          return;
        }
        send(200, {
          item: {
            ...this.wire(row),
            edges: this.hydrated(row.id),
            ...(url.searchParams
              .get("include")
              ?.split(",")
              .includes("writer") && this.writersOf(row)),
          },
          metadata: this.metadata(row),
        });
        return;
      }
      if (method === "GET" && parts[2] === "versions") {
        if (row === undefined || row.state === "trashed") {
          refuse(404, "item_not_found");
          return;
        }
        const data = (this.snapshots.get(id) ?? []).map((snapshot, at) => ({
          id: `${id}-${String(at)}`,
          item_id: id,
          version: snapshot.version,
          type: snapshot.type,
          properties: snapshot.properties,
          writer: snapshot.writer,
          created_at: snapshot.created_at,
        }));
        const from = Number(url.searchParams.get("cursor") ?? "0");
        const limit = Number(url.searchParams.get("limit") ?? "50");
        send(200, {
          data: data.slice(from, from + limit),
          next_cursor: from + limit < data.length ? String(from + limit) : null,
        });
        return;
      }
      if (method === "PATCH" && parts.length === 2) {
        this.update(id, input, send, refuse);
        return;
      }
      if (method === "PUT" && parts[2] === "tags" && parts.length === 3) {
        if (row === undefined || row.state === "trashed") {
          refuse(404, "item_not_found");
          return;
        }
        this.tagWrites += 1;
        if (this.beforeTagWrite !== undefined) {
          const hook = this.beforeTagWrite;
          this.beforeTagWrite = undefined;
          hook(row.id);
        }
        const now = this.tags.get(row.id) ?? [];
        const read = input["read_tags"];
        if (
          Array.isArray(read) &&
          (new Set(read).size !== new Set(now).size ||
            read.some((tag) => !now.includes(tag as string)))
        ) {
          refuse(409, "version_conflict");
          return;
        }
        const tags = [...new Set(input["tags"] as string[])];
        if (
          tags.some(tagRefused) ||
          (tags.length > 100 && tags.length > now.length)
        ) {
          refuse(400, "validation_error");
          return;
        }
        this.setTags(row.id, tags);
        send(200, { tags });
        return;
      }
      if (method === "DELETE" && parts.length === 2) {
        if (row === undefined) {
          refuse(404, "item_not_found");
          return;
        }
        if (
          url.searchParams.has("version") &&
          Number(url.searchParams.get("version")) !== row.version
        ) {
          refuse(409, "version_conflict");
          return;
        }
        move(
          () => this.trash(id, connectorWriter),
          () => ({ ok: true }),
        );
        return;
      }
      if (method === "POST" && parts[2] === "restore") {
        if (row === undefined) {
          refuse(404, "item_not_found");
          return;
        }
        move(
          () => this.restore(id, connectorWriter),
          () => ({ item: this.wire(row), metadata: this.metadata(row) }),
        );
        return;
      }
      if (method === "POST" && parts[2] === "purge") {
        // Only the source's own key, and only for an item no one else wrote
        // (`plugins/purge-own-source`); a missing item is refused the same way.
        const own =
          row?.source === this.keySource &&
          !this.movedByOthers.has(row.id) &&
          [
            ...(this.snapshots.get(row.id) ?? []).map((one) => one.writer),
            this.writers.get(row.id) ?? null,
          ].every(
            (writer) =>
              writer?.kind === "key" && writer.id === connectorWriter.id,
          );
        if (row === undefined || !own) {
          refuse(403, "forbidden", "Forbidden", {
            required_scope: "items.purge",
          });
          return;
        }
        if (
          url.searchParams.has("version") &&
          Number(url.searchParams.get("version")) !== row.version
        ) {
          refuse(409, "version_conflict");
          return;
        }
        if (row.state !== "trashed") {
          refuse(400, "invalid_transition");
          return;
        }
        this.remove(id, this.keySource);
        send(200, { ok: true });
        return;
      }
      if (method === "POST" && parts[2] === "transition") {
        if (row === undefined) {
          refuse(404, "item_not_found");
          return;
        }
        if (
          url.searchParams.has("version") &&
          Number(url.searchParams.get("version")) !== row.version
        ) {
          refuse(409, "version_conflict");
          return;
        }
        const state = input["state"] as Row["state"];
        if (!["active", "archived", "trashed"].includes(state)) {
          refuse(400, "validation_error", "state");
          return;
        }
        move(
          () => this.transition(id, state, connectorWriter),
          () => ({ item: this.wire(row), metadata: this.metadata(row) }),
        );
        return;
      }
    }
    refuse(404, "not_found", `no scripted door for ${route}`);
  }

  /** As the server reads an edge type's constraint: `*`, a type, or
   *  `role:<name>` (held by a type or its parents). `core.collection`, the
   *  instance's container, is not registered by test types. */
  admits(constraints: unknown, type: string): boolean {
    if (!Array.isArray(constraints) || constraints.length === 0) return true;
    if (constraints.includes("*") || constraints.includes(type)) return true;
    const seen = new Set<string>();
    for (
      let at: string | undefined = type;
      at !== undefined && !seen.has(at);
      at = ((parent: unknown) =>
        typeof parent === "string" ? parent : undefined)(
        this.types.get(at)?.["parent"],
      )
    ) {
      seen.add(at);
      const roles = [
        ...((this.types.get(at)?.["roles"] ?? []) as string[]),
        ...(at === "core.collection" ? ["container"] : []),
      ];
      if (roles.some((role) => constraints.includes(`role:${role}`)))
        return true;
    }
    return false;
  }

  /** A type filter names the type, types whose identifier begins with it and a
   *  dot, and types whose parent chain reaches it (`types/listing-subtree`). */
  private ofType(row: Pick<Row, "type">, type: string | null): boolean {
    if (type === null || row.type === type) return true;
    if (row.type.startsWith(`${type}.`)) return true;
    const seen = new Set([row.type]);
    let parent = this.types.get(row.type)?.["parent"];
    while (typeof parent === "string" && !seen.has(parent)) {
      if (parent === type) return true;
      seen.add(parent);
      parent = this.types.get(parent)?.["parent"];
    }
    return false;
  }

  // `by=type` alone, which the kit asks for.
  private countItems(query: URLSearchParams, send: Send): void {
    const types = (query.get("type") ?? "").split(",");
    const states = query.get("state")?.split(",");
    const counts: Record<string, number> = {};
    for (const row of this.rows)
      if (
        this.permission(row.type) !== "none" &&
        !this.hidden(row) &&
        types.some((type) => this.ofType(row, type)) &&
        (query.get("source") === null || row.source === query.get("source")) &&
        states?.includes(row.state) !== false
      )
        counts[row.type] = (counts[row.type] ?? 0) + 1;
    send(200, counts);
  }

  private listItems(query: URLSearchParams, send: Send, refuse: Refuse): void {
    const state = query.get("state") ?? "active";
    const type = query.get("type");
    // The edge terms a filter takes, joined by OR, up to the server's caps
    // of 10 conditions and 2,048 characters, or one property and up to 50 texts.
    const text = query.get("filter");
    const property = /^properties\.(\w+) (?:in (\[.*\])|eq (".*"))$/.exec(
      text ?? "",
    );
    let values: unknown[];
    try {
      const [, , several, one] = property ?? [];
      values = JSON.parse(several ?? `[${one ?? ""}]`) as unknown[];
    } catch {
      send(400, { error: { code: "validation_error" } });
      return;
    }
    const terms =
      text === null || property !== null
        ? undefined
        : text
            .split(" OR ")
            .map((term) =>
              /^(edge|backref)\[([^\]]+)\] eq "([^"]+)"$/.exec(term),
            );
    if (
      text !== null &&
      (text.length > 2048 ||
        (property !== null &&
          (values.length === 0 ||
            values.length > 50 ||
            values.includes(null))) ||
        (terms !== undefined &&
          (terms.length > 10 || terms.some((term) => term === null))))
    ) {
      send(400, { error: { code: "validation_error" } });
      return;
    }
    if (
      type !== null &&
      this.types.has(type) &&
      ![...this.types.keys()].some(
        (id) =>
          this.ofType({ type: id }, type) && this.permission(id) !== "none",
      )
    ) {
      refuse(
        403,
        "type_not_permitted",
        `Read access to type "${type}" denied`,
        { grant: { kind: "type", name: type, level: "read" } },
      );
      return;
    }
    // A row of a type the key cannot read is left out of every page, as
    // though it were not there.
    const matches = this.rows.filter(
      (row) =>
        this.permission(row.type) !== "none" &&
        !this.hidden(row) &&
        this.ofType(row, type) &&
        (query.get("source") === null || row.source === query.get("source")) &&
        (state === "any" || row.state === state) &&
        (query.get("tier") === null || row.tier === query.get("tier")) &&
        (query.get("tags") ?? "")
          .split(",")
          .every(
            (tag) =>
              tag === "" || this.tags.get(row.id)?.includes(tag) === true,
          ) &&
        (property === null ||
          [row.properties[property[1] ?? ""]]
            .flat()
            .some((value) => values.includes(value))) &&
        (terms === undefined ||
          terms.some(
            (term) =>
              term !== null &&
              this.edges.some((edge) =>
                term[1] === "edge"
                  ? edge.from_id === row.id &&
                    edge.edge_type === term[2] &&
                    edge.to_id === term[3]
                  : edge.to_id === row.id &&
                    edge.edge_type === term[2] &&
                    edge.from_id === term[3],
              ),
          )),
    );
    const limit = Math.min(
      Number(query.get("limit") ?? "50"),
      500,
      this.listCap,
    );
    const start = Number(query.get("cursor") ?? "0");
    const page = matches.slice(start, start + limit);
    const next = start + limit < matches.length ? String(start + limit) : null;
    const include = (query.get("include") ?? "").split(",");
    send(200, {
      data: page.map((row) => {
        const item = {
          ...this.wire(row),
          ...(include.includes("edges") && { edges: this.hydrated(row.id) }),
        };
        return include.includes("metadata")
          ? { item, metadata: this.metadata(row) }
          : item;
      }),
      next_cursor: next,
    });
  }

  /**
   * The stream: a comment, the head, every event after the asked type's cursor
   * (each frame carrying the row as it then was), then the marker naming where the
   * stream reached (the real server's also covers writes during the replay); then
   * it stays open until the reader closes it.
   */
  private stream(
    query: URLSearchParams,
    lastEventId: string | undefined,
    res: ServerResponse,
  ): void {
    if ((query.get("type")?.split(",").length ?? 0) > 10) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_request" }));
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Marfa-Contract": String(CONTRACT_VERSION),
    });
    const frame = (event: string, data: unknown, id?: number): void => {
      res.write(
        `${id === undefined ? "" : `id: ${String(id)}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
      );
    };
    res.write(": connected\n\n");
    const cursor = lastEventId === undefined ? undefined : Number(lastEventId);
    if (cursor !== undefined && (this.tooOld || cursor < this.retired)) {
      frame("catchup_too_old", {
        event_type: "catchup_too_old",
        min_retained_id: String((this.tooOld ? this.head : this.retired) + 1),
        requested: String(cursor),
      });
      res.end();
      return;
    }
    if (cursor !== undefined && this.cursorAhead) {
      frame("cursor_ahead", {
        event_type: "cursor_ahead",
        requested: String(cursor),
        head: String(this.head),
      });
      res.end();
      return;
    }
    frame("stream_cursor", {
      event_type: "stream_cursor",
      cursor: String(this.head),
    });
    // Up to ten types, comma-separated, as the real stream takes them.
    const types = query.get("type")?.split(",") ?? [null];
    let sent = 0;
    let lastSent: number | undefined;
    const edges = query.get("edges") !== "none";
    for (const event of this.log) {
      if (cursor === undefined || event.id <= cursor) continue;
      if ("edge" in event) {
        // As `announcedEdgeReadable` asks it: an event that carries no
        // source type is withheld.
        if (
          !edges ||
          !this.readsEdgeType(event.edge.edge_type) ||
          event.from === undefined ||
          this.permission(event.from.type) === "none" ||
          this.hidden(event.from)
        ) {
          continue;
        }
      } else if (
        !types.some((type) => this.ofType(event.item, type)) ||
        this.hidden(event.item)
      ) {
        continue;
      }
      if (this.stallAfter !== undefined && sent === this.stallAfter) return;
      if (this.incompleteAfter !== undefined && sent === this.incompleteAfter) {
        frame("stream_incomplete", {
          event_type: "stream_incomplete",
          reason: "replay_failed",
          cursor: lastSent === undefined ? null : String(lastSent),
        });
        res.end();
        return;
      }
      frame(
        event.event,
        "edge" in event
          ? {
              event_type: event.event,
              edge: event.edge,
              ...(event.purged_with !== undefined && {
                purged_with: event.purged_with,
              }),
            }
          : {
              event_type: event.event,
              item: this.wire(event.item),
              metadata: event.metadata,
              ...(event.restored_with !== undefined &&
                this.restoredWithField &&
                this.permission(event.restored_with.type) !== "none" && {
                  restored_with: event.restored_with.id,
                }),
            },
        event.id,
      );
      sent += 1;
      lastSent = event.id;
    }
    // Replay done: the marker names the furthest of the announced head and rows
    // walked, withheld included, as the server's, with no id. Never sent after
    // a stream that ended short.
    if (this.withholdLive) return;
    frame("stream_live", {
      event_type: "stream_live",
      cursor: this.liveCursorNull
        ? null
        : (this.liveCursor ?? String(this.head)),
    });
  }

  private tombstoneKeys(
    type: string,
    input: Record<string, unknown>,
  ): string[] {
    const links = (input["links"] ?? []) as string[];
    const sourceIds = (input["source_ids"] ?? []) as string[];
    return [
      ...links.map((link) => `${type}\u0000link:${link}`),
      ...sourceIds.map(
        (sourceId) => `${type}\u0000key:${String(input["source"])}:${sourceId}`,
      ),
    ];
  }

  private tombstonesOf(keys: readonly string[]): Record<string, unknown>[] {
    return keys.flatMap((key) => {
      const held = this.tombstones.get(key);
      const name = key
        .slice(key.indexOf("\u0000") + 1)
        .replace(/^(link|key:[^:]*):/, "");
      return held === undefined ? [] : [{ key: name, ...held }];
    });
  }

  /** Why no new edge can run from `source`, which may not be written yet, to
   *  the target, in the order the server judges it. */
  private edgeRefused(
    source: Pick<Row, "id" | "type">,
    targetId: string,
    edgeType: string,
  ): EntryError | undefined {
    const refused = (code: string, message: string, details = {}) => ({
      code,
      message,
      details,
    });
    if (
      !["write", "admin"].includes(
        resolve(
          this.grants.edge_permissions ?? this.minted.edge_permissions,
          edgeType,
        ) ?? "none",
      )
    )
      return refused(
        "edge_type_not_permitted",
        `Missing edge.${edgeType}:write permission`,
        { edge_type: edgeType, required: "write" },
      );
    const kind = this.edgeTypes.get(edgeType);
    if (kind === undefined)
      return refused("edge_type_not_found", `No edge type ${edgeType}`);
    const target = this.rows.find((row) => row.id === targetId);
    if (target === undefined || target.state === "trashed")
      return refused("item_not_found", `Edge to item not found: ${targetId}`);
    if (
      !this.admits(kind["from_type_constraints"], source.type) ||
      !this.admits(kind["to_type_constraints"], target.type)
    )
      return refused(
        "edge_constraint_violation",
        "an end's type is outside the edge type's constraints",
      );
    // As the server counts them: one-to-many or one-to-one caps a
    // target at one inbound edge, many-to-one or one-to-one a source.
    const cardinality = String(kind["cardinality"]);
    const ofType = this.edges.filter((edge) => edge.edge_type === edgeType);
    return (["one-to-many", "one-to-one"].includes(cardinality) &&
      ofType.some((edge) => edge.to_id === target.id)) ||
      (["many-to-one", "one-to-one"].includes(cardinality) &&
        ofType.some((edge) => edge.from_id === source.id))
      ? refused(
          "edge_constraint_violation",
          `the edge type is ${cardinality}`,
          { constraint: "cardinality", edge_type: edgeType },
        )
      : undefined;
  }

  /** One bulk entry, as the server upserts on `(from_id, to_id, edge_type)`:
   *  `properties` merge into a held edge, and a stale `version` errors it. */
  private upsertEdge(
    entry: Record<string, unknown>,
    index: number,
  ): {
    index: number;
    outcome: "created" | "updated" | "errored";
    id?: string;
    error?: EntryError;
  } {
    const edgeType = String(entry["edge_type"]);
    const targetId = String(entry["to_id"]);
    const source = this.rows.find((row) => row.id === entry["from_id"]);
    // As the server does, a held edge's properties change with its target in
    // the bin; only a new edge needs both ends out of it.
    const held = this.edges.find(
      (edge) =>
        edge.from_id === source?.id &&
        edge.to_id === targetId &&
        edge.edge_type === edgeType,
    );
    const refused =
      source === undefined || source.state === "trashed"
        ? { code: "item_not_found", message: "an end is missing" }
        : held === undefined
          ? this.edgeRefused(source, targetId, edgeType)
          : undefined;
    if (source === undefined || refused !== undefined)
      return {
        index,
        outcome: "errored",
        ...(refused !== undefined && { error: refused }),
      };
    const properties =
      typeof entry["properties"] === "object" && entry["properties"] !== null
        ? (entry["properties"] as Record<string, unknown>)
        : undefined;
    if (held !== undefined) {
      if (entry["version"] !== undefined && entry["version"] !== held.version) {
        return {
          index,
          outcome: "errored",
          error: { code: "version_conflict", message: "the edge has moved on" },
        };
      }
      if (properties !== undefined) this.updateEdge(held.id, { properties });
      return { index, outcome: "updated", id: held.id };
    }
    const made = this.drawEdge(source.id, targetId, edgeType, properties);
    return { index, outcome: "created", id: made.id };
  }

  /** An item's outbound edges by type as the server hydrates them: each block
   *  cut at the cap, then unreadable edges dropped, so a block can be short
   *  with a cursor and an emptied one is removed (`edges/read-hydrated-block`). */
  private hydrated(id: string): Record<string, unknown> {
    const byType = new Map<string, EdgeRow[]>();
    for (const edge of this.edges.filter((edge) => edge.from_id === id)) {
      byType.set(edge.edge_type, [...(byType.get(edge.edge_type) ?? []), edge]);
    }
    return Object.fromEntries(
      [...byType].flatMap(([type, edges]) => {
        const data = edges
          .slice(0, this.edgePageCap)
          .filter((edge) => this.mayReadEdge(edge));
        return data.length === 0
          ? []
          : [
              [
                type,
                {
                  data,
                  next_cursor:
                    edges.length > this.edgePageCap
                      ? String(this.edgePageCap)
                      : null,
                },
              ],
            ];
      }),
    );
  }

  private lookup(input: Record<string, unknown>): unknown {
    const type = String(input["type"]);
    const links = input["links"] as string[] | undefined;
    const sourceIds = input["source_ids"] as string[] | undefined;
    const ids = input["ids"] as string[] | undefined;
    const rows =
      links !== undefined
        ? links.flatMap((link) =>
            this.rows.filter(
              (row) => row.type === type && this.linkOf(row) === link,
            ),
          )
        : sourceIds !== undefined
          ? sourceIds.flatMap((sourceId) =>
              // A natural key is looked up within the type named, as the
              // server does.
              this.rows.filter(
                (row) =>
                  this.ofType(row, type) &&
                  row.source === input["source"] &&
                  row.source_id === sourceId,
              ),
            )
          : (ids ?? []).flatMap((id) =>
              this.rows.filter((row) => row.id === id),
            );
    const include = (input["include"] ?? []) as string[];
    return {
      data: rows
        .filter((row) => !this.hidden(row))
        .map((row) =>
          include.includes("edges")
            ? { ...this.wire(row), edges: this.hydrated(row.id) }
            : this.wire(row),
        ),
      tombstones:
        ids === undefined && this.showsTombstones(type, input)
          ? this.tombstonesOf(this.tombstoneKeys(type, input))
          : [],
    };
  }

  readonly tableRows = new Map<
    string,
    Map<string, Map<string, TableRowHeld>>
  >();
  private readonly batchKeys = new Map<
    string,
    { body: string; payload: unknown }
  >();
  batches = 0;

  private tableDoor(
    method: string,
    parts: string[],
    url: URL,
    input: Record<string, unknown>,
    headers: Record<string, string | undefined>,
    send: Send,
    refuse: Refuse,
    res: ServerResponse,
  ): void {
    const id = parts[1] ?? "";
    const item = this.rows.find((row) => row.id === id);
    const level =
      item === undefined || this.hidden(item)
        ? "none"
        : this.permission(item.type);
    if (item === undefined || level === "none") {
      refuse(404, "item_not_found");
      return;
    }
    if (item.state === "trashed") {
      refuse(404, "item_not_found", "item_not_found", { trashed: true });
      return;
    }
    const declared = tablesOf(this.types.get(item.type) ?? {});
    if (parts.length === 3 && method === "GET") {
      send(200, {
        data: Object.keys(declared).map((name) => ({
          name,
          row_count: this.tableRows.get(id)?.get(name)?.size ?? 0,
        })),
        next_cursor: null,
      });
      return;
    }
    const table = parts[3] ?? "";
    const spec = declared[table] as Record<string, unknown> | undefined;
    if (spec === undefined || parts[4] !== "rows") {
      refuse(404, "table_not_found");
      return;
    }
    const columns = (spec["columns"] ?? {}) as Record<
      string,
      Record<string, unknown>
    >;
    const held: Map<string, TableRowHeld> =
      this.tableRows.get(id)?.get(table) ?? new Map<string, TableRowHeld>();
    if (method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const from = Number(url.searchParams.get("cursor") ?? "0");
      const ids = [...held.keys()].sort();
      send(200, {
        data: ids.slice(from, from + limit).map((rowId) => ({
          id: rowId,
          values: structuredClone(held.get(rowId)?.values),
          updated_at: held.get(rowId)?.updated_at,
        })),
        next_cursor: from + limit < ids.length ? String(from + limit) : null,
      });
      return;
    }
    if (level !== "write") {
      refuse(403, "type_not_permitted");
      return;
    }
    const key = headers["idempotency-key"];
    const body = JSON.stringify(input);
    const kept = key === undefined ? undefined : this.batchKeys.get(key);
    if (kept !== undefined) {
      if (kept.body !== body) {
        refuse(422, "idempotency_key_reused");
        return;
      }
      res.setHeader("Idempotency-Replayed", "true");
      send(200, kept.payload);
      return;
    }
    const operations = input["operations"];
    if (
      !Array.isArray(operations) ||
      operations.length === 0 ||
      operations.length > 1000
    ) {
      refuse(400, "validation_error", "operations", {});
      return;
    }
    const work = new Map(
      [...held].map(([rowId, row]) => [rowId, structuredClone(row)]),
    );
    const now = new Date().toISOString();
    const results: { id: string; outcome: string }[] = [];
    let changed = 0;
    const invalid = (
      operation: number,
      path: string,
      message: string,
      status = 400,
      code = "validation_error",
    ): void => {
      refuse(status, code, message, {
        operation,
        errors: [
          {
            path: `/operations/${String(operation)}/${path.replaceAll(".", "/")}`,
            message,
          },
        ],
      });
    };
    for (const [index, raw] of operations.entries()) {
      const op = raw as Record<string, unknown>;
      const rowId = op["id"];
      if (
        rowId !== undefined &&
        !(
          typeof rowId === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
            rowId,
          )
        )
      ) {
        invalid(index, "id", "the id is not a lowercase UUIDv7");
        return;
      }
      const name =
        typeof rowId === "string"
          ? rowId
          : `0190${String(index).padStart(4, "0")}-0000-7000-8000-000000000000`;
      if (op["op"] === "delete") {
        results.push({
          id: name,
          outcome: work.delete(name) ? "deleted" : "absent",
        });
        if (results.at(-1)?.outcome === "deleted") changed += 1;
        continue;
      }
      if (op["op"] !== "put" && op["op"] !== "patch") {
        invalid(index, "op", "the op is not put, patch or delete");
        return;
      }
      const values = op["values"];
      if (
        typeof values !== "object" ||
        values === null ||
        Array.isArray(values)
      ) {
        invalid(index, "values", "values is not an object");
        return;
      }
      for (const [column, value] of Object.entries(values)) {
        const def = columns[column];
        if (def === undefined) {
          invalid(
            index,
            `values.${column}`,
            `the table declares no column ${column}`,
          );
          return;
        }
        if (value === null) continue;
        const type = def["type"];
        const bad =
          (type === "string" && typeof value !== "string") ||
          (type === "boolean" && typeof value !== "boolean") ||
          (type === "integer" && !Number.isInteger(value)) ||
          (type === "number" && typeof value !== "number") ||
          (type === "url" &&
            !(typeof value === "string" && URL.canParse(value))) ||
          (type === "datetime" &&
            !(
              typeof value === "string" && Number.isFinite(Date.parse(value))
            )) ||
          (type === "enum" &&
            !((def["enum_values"] ?? []) as unknown[]).includes(value));
        if (bad) {
          invalid(index, `values.${column}`, `the value is not a ${type}`);
          return;
        }
        const longest = def["max_length"];
        if (
          typeof longest === "number" &&
          typeof value === "string" &&
          value.length > longest
        ) {
          invalid(
            index,
            `values.${column}`,
            `the value is longer than ${String(longest)} characters`,
          );
          return;
        }
      }
      const before = work.get(name);
      if (op["op"] === "patch" && before === undefined) {
        invalid(
          index,
          "id",
          "the table holds no such row",
          404,
          "row_not_found",
        );
        return;
      }
      const merged: Record<string, unknown> =
        op["op"] === "patch" ? { ...before?.values } : {};
      for (const [column, value] of Object.entries(values)) {
        if (value === null) Reflect.deleteProperty(merged, column);
        else merged[column] = value;
      }
      if (op["op"] === "put") {
        for (const [column, def] of Object.entries(columns)) {
          if (def["required"] === true && merged[column] === undefined) {
            invalid(
              index,
              `values.${column}`,
              `the column ${column} is required`,
            );
            return;
          }
        }
      }
      if (before !== undefined && isDeepStrictEqual(before.values, merged)) {
        results.push({ id: name, outcome: "unchanged" });
        continue;
      }
      work.set(name, { values: merged, updated_at: now });
      changed += 1;
      results.push({
        id: name,
        outcome:
          before === undefined
            ? "created"
            : op["op"] === "put"
              ? "replaced"
              : "patched",
      });
    }
    let itemRows = this.tableRows.get(id);
    if (itemRows === undefined) {
      itemRows = new Map<string, Map<string, TableRowHeld>>();
      this.tableRows.set(id, itemRows);
    }
    itemRows.set(table, work);
    this.batches += changed > 0 ? 1 : 0;
    const payload = {
      batch:
        changed > 0
          ? `0190${String(this.batches).padStart(4, "0")}-0000-7000-8000-000000000001`
          : null,
      last_activity_at: now,
      results,
    };
    if (key !== undefined) this.batchKeys.set(key, { body, payload });
    send(200, payload);
  }

  /** Stores a type by its own holdings and answers as `GET /types/{id}`: the
   *  parent's fields, roles and policies resolved under its own. */
  store(own: Record<string, unknown>): Record<string, unknown> {
    const id = String(own["id"]);
    const parent = this.types.get(String(own["parent"]));
    let served = own;
    if (parent !== undefined) {
      const roles = [
        ...new Set([
          ...((parent["roles"] ?? []) as string[]),
          ...((own["roles"] ?? []) as string[]),
        ]),
      ];
      const versions = {
        ...(parent["version_policy"] as object | undefined),
        ...(own["version_policy"] as object | undefined),
      };
      const above = (parent["merge_policy"] ?? {}) as Record<string, unknown>;
      const below = (own["merge_policy"] ?? {}) as Record<string, unknown>;
      const merging =
        Object.keys(above).length > 0 || Object.keys(below).length > 0;
      const hints = {
        ...(parent["display_hints"] as object | undefined),
        ...(own["display_hints"] as object | undefined),
      };
      const tables = { ...tablesOf(parent), ...tablesOf(own) };
      const inheritedFields = fieldsOf(parent);
      const fields = { ...inheritedFields, ...fieldsOf(own) };
      for (const [name, raw] of Object.entries(fieldsOf(own))) {
        const field = raw as Record<string, unknown>;
        const inherited = inheritedFields[name] as
          Record<string, unknown> | undefined;
        if (field["type"] === "status" && inherited?.["type"] === "status")
          fields[name] = {
            ...field,
            status_values: [
              ...((inherited["status_values"] ?? []) as unknown[]),
              ...((field["status_values"] ?? []) as unknown[]),
            ],
          };
      }
      served = {
        ...own,
        fields,
        ...(Object.keys(tables).length > 0 && { tables }),
        ...(Object.keys(hints).length > 0 && { display_hints: hints }),
        ...(roles.length > 0 && { roles }),
        ...(Object.keys(versions).length > 0 && { version_policy: versions }),
        ...(merging && {
          merge_policy: {
            ...above,
            ...below,
            fields: {
              ...(above["fields"] as object | undefined),
              ...(below["fields"] as object | undefined),
            },
          },
        }),
      };
    }
    this.types.set(id, served);
    this.owned.set(id, { served, own });
    return served;
  }

  private ownOf(
    id: string,
    served: Record<string, unknown>,
  ): Record<string, unknown> {
    const held = this.owned.get(id);
    return held?.served === served ? held.own : served;
  }

  // Reading an edge needs read access to its type and its starting item's type.
  private mayReadEdge(edge: EdgeRow): boolean {
    return this.readsEdgeType(edge.edge_type) && this.readsSourceOf(edge);
  }

  private readsEdgeType(edgeType: string): boolean {
    const held = this.grants.edge_permissions ?? this.minted.edge_permissions;
    const level = resolve(held, edgeType);
    return level === "read" || level === "write";
  }

  // A missing starting item supplies no type to refuse.
  private readsSourceOf(edge: EdgeRow): boolean {
    const source = this.rows.find((row) => row.id === edge.from_id);
    return (
      source === undefined ||
      (this.permission(source.type) !== "none" && !this.hidden(source))
    );
  }

  // One of the connector's own types, which the key alone opens.
  private closed(type: string): boolean {
    return (
      [...this.kinds.values()].includes(type) &&
      this.permission(type) === "none"
    );
  }

  // On a type only the mapping opens, another source's row is the key's only
  // as an owner's item a two-way kind's `owner_items` opens on its current
  // target (`plugins/reach-owner-read`, `plugins/reach-former-read`).
  private hidden(row: { type: string; source: string }): boolean {
    if (this.closed(row.type)) return true;
    // `plugins/reach-read-own` holds only while a kind maps onto the type.
    if (row.source === this.keySource)
      return this.permission(row.type) === "none";
    if (this.reachedByGrant(row.type)) return false;
    // A key that may read the type is answered every source on it.
    if (
      this.listReadableSources &&
      Object.values(this.mapping.kinds).some(
        (kind) => kind.enabled !== false && kind.target_type === row.type,
      )
    )
      return false;
    const mapped = Object.entries(this.mapping.kinds).filter(
      ([, kind]) => kind.enabled !== false && kind.target_type === row.type,
    );
    if (mapped.length === 0) return this.formerlyMapped(row.type);
    const opened =
      this.ownerItemsAnswered ||
      mapped.some(
        ([name, kind]) => kind.owner_items === true && this.twoWay(name),
      );
    return !opened || this.heldByConnector(row.source);
  }

  private twoWay(kind: string): boolean {
    return (this.kindDirections[kind] ?? "both") === "both";
  }

  private heldByConnector(source: string): boolean {
    return this.heldSources().includes(source);
  }

  /** Every source `plugins/reach-owner-source` keeps from counting as the owner's. */
  heldSources(): string[] {
    return [
      ...new Set([
        ...this.connectorSources,
        ...this.claimedSources,
        ...this.registrationSources,
        ...this.states.keys(),
        ...this.agreementsBySource.keys(),
        ...this.inboundSources,
      ]),
    ].sort();
  }

  private reachedByGrant(type: string): boolean {
    const level = resolve(
      this.grants.type_permissions ?? this.minted.type_permissions,
      type,
    );
    return level === "read" || level === "write";
  }

  private permission(type: string): string {
    if (
      ![...this.kinds.values()].includes(type) &&
      Object.values(this.mapping.kinds).some(
        (kind) => kind.enabled !== false && kind.target_type === type,
      )
    )
      return "write";
    if (this.formerlyMapped(type)) return "read";
    const level = resolve(
      this.grants.type_permissions ?? this.minted.type_permissions,
      type,
    );
    return level === "read" || level === "write" ? level : "none";
  }

  // `plugins/reach-tombstones-lookup` and `plugins/reach-former-tombstones`.
  private showsTombstones(
    type: string,
    { source }: Record<string, unknown>,
  ): boolean {
    return (
      this.reachedByGrant(type) ||
      (source === this.keySource && this.permission(type) !== "none")
    );
  }

  // `plugins/reach-agreements-own` and `plugins/reach-former-agreements`.
  private agreementVisible(id: string): boolean {
    const row = this.rows.find((one) => one.id === id);
    if (!row) return false;
    if (this.hidden(row)) return false;
    const grant = resolve(
      this.grants.type_permissions ?? this.minted.type_permissions,
      row.type,
    );
    return (
      grant === "read" ||
      grant === "write" ||
      this.formerlyMapped(row.type) ||
      Object.values(this.mapping.kinds).some(
        (kind) => kind.enabled !== false && kind.target_type === row.type,
      )
    );
  }

  private reachesNoType(): boolean {
    return !Object.values(
      this.grants.type_permissions ?? this.minted.type_permissions,
    ).some((level) => level === "read" || level === "write");
  }

  private assertTakes(
    type: string,
    left: Record<string, unknown>,
    held?: Record<string, unknown>,
  ): void {
    const invalid = this.invalid(type, left, held);
    if (invalid !== undefined)
      throw new ScriptedRefusal(400, invalid.code, invalid.details);
  }

  private judged(type: string): Record<string, Record<string, unknown>> {
    return fieldsOf(canonicalType(this.types.get(type) ?? {})) as Record<
      string,
      Record<string, unknown>
    >;
  }

  private invalid(
    type: string,
    left: Record<string, unknown>,
    held?: Record<string, unknown>,
  ): EntryError | undefined {
    const refused = refusedProperties(this.judged(type), left, held);
    return refused.length === 0
      ? undefined
      : {
          code: "invalid_properties",
          message: refused.join(", "),
          details: {
            errors: refused.map((name) => ({ path: `/properties/${name}` })),
          },
        };
  }

  // Marfa trims an address, and drops a null but for one that a create gives a
  // field the type doesn't declare.
  private stored(
    type: string,
    properties: object,
    creates = false,
  ): Record<string, unknown> {
    const fields = new Map(Object.entries(this.judged(type)));
    const trimmed = (value: unknown): unknown =>
      typeof value === "string" ? value.trim() : value;
    return Object.fromEntries(
      (Object.entries(properties) as [string, unknown][]).flatMap(
        ([name, value]) => {
          const field = fields.get(name);
          if (value === undefined) return [];
          if (value === null && !(creates && field === undefined)) return [];
          if (field?.["type"] === "url") return [[name, trimmed(value)]];
          if (field?.["items_type"] === "url" && Array.isArray(value))
            return [[name, value.map(trimmed)]];
          return [[name, value]];
        },
      ),
    );
  }

  private land(entry: Record<string, unknown>): Landing {
    const refused = (
      code: string,
      message: string,
      details?: Record<string, unknown>,
      id?: string,
    ): Landing => ({
      outcome: "errored",
      ...(id !== undefined && { id }),
      error: { code, message, ...(details !== undefined && { details }) },
    });
    const type = String(entry["type"]);
    const sourceId =
      typeof entry["source_id"] === "string" ? entry["source_id"] : undefined;
    const source =
      typeof entry["source"] === "string" ? entry["source"] : this.keySource;
    const scripted = this.entryRefusals.get(String(sourceId));
    if (scripted !== undefined) return refused(scripted.code, scripted.message);
    // Check write access before revealing the resolved row's identity or
    // type.
    if (this.permission(type) !== "write")
      return refused(
        "type_not_permitted",
        `Write access to type "${type}" denied`,
      );
    if (!this.types.has(type))
      return refused("unknown_type", `Unknown type: ${type}`, { type });
    const marks = Object.hasOwn(entry, "read_only_reason");
    const mark = entry["read_only_reason"] as string | null;
    if (invalidReason(entry))
      return refused(
        "validation_error",
        "read_only_reason is blank or too long",
        { field: "read_only_reason" },
      );
    if (marks && source !== this.keySource)
      return refused(
        "forbidden",
        "only the source's own key marks an item read only",
        { source },
      );
    const existing = this.rows.find(
      (row) =>
        sourceId !== undefined &&
        row.source === source &&
        row.source_id === sourceId,
    );
    if (existing !== undefined && this.permission(existing.type) !== "write")
      return refused(
        "type_not_permitted",
        "The natural key resolves a row of a type this credential may not reach",
      );
    if (existing !== undefined && existing.type !== type)
      return refused(
        "type_mismatch",
        `the key names a ${existing.type}`,
        { actual_type: existing.type },
        existing.id,
      );
    const expired =
      existing?.state === "trashed" && existing.trashed_by_server === true;
    if (existing?.state === "trashed" && !expired)
      return { outcome: "skipped", id: existing.id, reason: "trashed" };
    const held = expired ? undefined : existing;
    const id = held === undefined ? {} : { id: held.id };
    if (held !== undefined && entry["version"] === 0)
      return refused("ancestor_unavailable", "no row", undefined, held.id);
    const sent = {
      ...held?.properties,
      ...(entry["properties"] as Record<string, unknown> | undefined),
    };
    const invalid = this.invalid(type, sent, held?.properties);
    if (invalid !== undefined)
      return { outcome: "errored", ...id, error: invalid };
    const properties = {
      ...held?.properties,
      ...this.stored(type, entry["properties"] ?? {}, held === undefined),
    };
    const edges = Object.entries(
      (entry["edges"] ?? {}) as Record<string, string[]>,
    ).flatMap(([edgeType, targets]) =>
      [...new Set(targets)].map((target) => ({ edgeType, target })),
    );
    if (held === undefined)
      for (const [at, { edgeType, target }] of edges.entries()) {
        const limit = String(this.edgeTypes.get(edgeType)?.["cardinality"]);
        const error =
          this.edgeRefused({ id: "", type }, target, edgeType) ??
          (limit.endsWith("-to-one") && edges[at - 1]?.edgeType === edgeType
            ? {
                code: "edge_constraint_violation",
                message: `the edge type is ${limit}`,
                details: { constraint: "cardinality", edge_type: edgeType },
              }
            : undefined);
        if (error !== undefined) return { outcome: "errored", error };
      }
    const holder = this.linkHolder(type, properties, existing?.id);
    if (holder !== undefined)
      return refused(
        "link_taken",
        "another item holds the link",
        this.hidden(holder) ? {} : { existing_id: holder.id },
        held?.id,
      );
    const occurredAt = entry["occurred_at"] as string | undefined;
    const tier = entry["tier"] as Row["tier"] | undefined;
    const tags = Array.isArray(entry["tags"])
      ? [...new Set(entry["tags"] as string[])]
      : undefined;
    if (held !== undefined) {
      if (
        isDeepStrictEqual(properties, held.properties) &&
        (occurredAt === undefined || occurredAt === held.occurred_at) &&
        (!marks || mark === (held.read_only_reason ?? null)) &&
        (tier === undefined || tier === held.tier) &&
        (tags === undefined ||
          isDeepStrictEqual(tags, this.tags.get(held.id) ?? []))
      )
        return { outcome: "skipped", id: held.id, reason: "unchanged" };
      if (marks) held.read_only_reason = mark;
      if (tier !== undefined) held.tier = tier;
      if (tags !== undefined) this.tags.set(held.id, tags);
      this.write(held, properties, occurredAt, undefined, connectorWriter);
      return { outcome: "updated", id: held.id };
    }
    // The feed's expiry leaves the key and the link to the item that comes next.
    if (existing !== undefined) {
      const left = { ...existing.properties };
      const link = this.types.get(type)?.["link_field"];
      if (typeof link === "string") Reflect.deleteProperty(left, link);
      existing.source_id = undefined;
      this.write(existing, left, undefined, undefined, connectorWriter);
    }
    const row = this.newRow(
      type,
      source,
      sourceId,
      properties,
      occurredAt,
      tier ??
        Object.values(this.mapping.kinds).find(
          (kind) => kind.enabled !== false && kind.target_type === type,
        )?.tier ??
        "feed",
      connectorWriter,
    );
    if (marks) row.read_only_reason = mark;
    this.reclaim(row);
    this.rows.push(row);
    if (tags !== undefined) this.tags.set(row.id, tags);
    this.announce("item.created", row);
    for (const { edgeType, target } of edges)
      this.drawEdge(row.id, target, edgeType);
    return { outcome: "created", id: row.id };
  }

  private bulk(input: Record<string, unknown>): unknown {
    const entries = input["items"] as Record<string, unknown>[];
    const results = entries.map((entry, index) => ({
      index,
      ...this.land(entry),
    }));
    const count = (outcome: string): number =>
      results.filter((result) => result.outcome === outcome).length;
    return {
      counts: {
        created: count("created"),
        updated: count("updated"),
        skipped: count("skipped"),
        errored: count("errored"),
      },
      results,
    };
  }

  private update(
    id: string,
    input: Record<string, unknown>,
    send: Send,
    refuse: Refuse,
  ): void {
    const row = this.rows.find((candidate) => candidate.id === id);
    // Read as every read does, bin excluded, an unreadable row as missing
    // (`keys-and-oauth/unreadable-as-missing`).
    if (
      row === undefined ||
      this.hidden(row) ||
      row.state === "trashed" ||
      this.permission(row.type) === "none"
    ) {
      refuse(404, "item_not_found");
      return;
    }
    const moving =
      input["retype"] === true &&
      typeof input["type"] === "string" &&
      this.movesOnto(row, input["type"]);
    if (!moving && this.permission(row.type) !== "write") {
      refuse(
        403,
        "type_not_permitted",
        `Write access to type "${row.type}" denied`,
      );
      return;
    }
    const version = input["version"];
    if (typeof version !== "number") {
      refuse(400, "missing_required_field");
      return;
    }
    if (invalidReason(input)) {
      refuse(400, "validation_error", "read_only_reason", {
        field: "read_only_reason",
      });
      return;
    }
    const mark = Object.hasOwn(input, "read_only_reason")
      ? (input["read_only_reason"] as string | null)
      : undefined;
    if (mark !== undefined && row.source !== this.keySource) {
      refuse(403, "forbidden", "only the source's own key marks it", {
        source: row.source,
      });
      return;
    }
    const edgeSets = input["edges"];
    if (typeof edgeSets === "object" && edgeSets !== null) {
      this.setEdgesOf(row, version, input, edgeSets, send, refuse);
      return;
    }
    const properties = this.stored(
      input["retype"] === true ? String(input["type"]) : row.type,
      input["properties"] ?? {},
    );
    if (input["retype"] === true && typeof input["type"] === "string") {
      if (this.permission(input["type"]) !== "write") {
        refuse(403, "type_not_permitted");
        return;
      }
      if (version !== row.version) {
        refuse(409, "version_conflict");
        return;
      }
      const left = { ...row.properties, ...properties };
      for (const name of (input["clear_properties"] ?? []) as string[]) {
        Reflect.deleteProperty(left, name);
      }
      const invalid = this.invalid(input["type"], left);
      if (invalid !== undefined) {
        refuse(400, invalid.code, invalid.message, invalid.details);
        return;
      }
      this.write(row, left, undefined, input["type"], connectorWriter);
      send(200, {
        item: { ...this.wire(row), edges: this.hydrated(row.id) },
        metadata: this.metadata(row),
      });
      return;
    }
    const occurredAt = input["occurred_at"];
    // Judged on the properties the write leaves (`items/link-every-write`): a
    // stale write leaves the merge of its changes over the row, not its body.
    const refusedAs = (left: Record<string, unknown>): boolean => {
      const nulls = Object.entries(input["properties"] ?? {}).filter(
        ([, value]) => value === null,
      );
      const invalid = this.invalid(
        row.type,
        { ...left, ...Object.fromEntries(nulls) },
        row.properties,
      );
      if (invalid !== undefined) {
        refuse(400, invalid.code, invalid.message, invalid.details);
        return true;
      }
      const holder = this.linkHolder(row.type, left, row.id);
      if (holder === undefined) return false;
      refuse(
        409,
        "link_taken",
        "another item holds the link",
        this.hidden(holder) ? {} : { existing_id: holder.id },
      );
      return true;
    };
    const sourceId = input["source_id"];
    // A write that would leave the row as it stands writes no version and
    // is answered `acknowledged` (`versions/update-unchanged`).
    const land = (
      left: Record<string, unknown>,
      at: string | undefined,
    ): boolean => {
      if (
        isDeepStrictEqual(left, row.properties) &&
        (at === undefined || at === row.occurred_at) &&
        (typeof sourceId !== "string" || sourceId === row.source_id) &&
        (mark === undefined || mark === (row.read_only_reason ?? null))
      )
        return true;
      if (typeof sourceId === "string") row.source_id = sourceId;
      if (mark !== undefined) row.read_only_reason = mark;
      this.write(row, left, at, undefined, connectorWriter);
      return false;
    };
    let unchanged: boolean;
    if (
      typeof sourceId === "string" &&
      this.rows.some(
        (candidate) =>
          candidate.id !== row.id &&
          candidate.source === row.source &&
          candidate.source_id === sourceId,
      )
    ) {
      refuse(409, "source_id_conflict");
      return;
    }
    if (input["version_match"] === "exact" && version !== row.version) {
      refuse(409, "version_conflict");
      return;
    }
    if (version !== row.version) {
      const ancestor = this.snapshots
        .get(row.id)
        ?.find((snapshot) => snapshot.version === version);
      if (ancestor === undefined) {
        refuse(409, "ancestor_unavailable");
        return;
      }
      // Under `replace` the body is all the caller's properties, so a key the
      // ancestor had and the body lacks is a clear; one the row no longer holds
      // is a clear both made, an echo.
      const cleared =
        input["properties_mode"] === "replace"
          ? Object.keys(ancestor.properties).filter(
              (key) =>
                !Object.hasOwn(properties, key) &&
                Object.hasOwn(row.properties, key),
            )
          : [];
      const mine = changedKeys(ancestor.properties, properties, [
        ...Object.keys(properties),
        ...cleared,
      ]);
      const theirs = changedKeys(ancestor.properties, row.properties, [
        ...Object.keys(ancestor.properties),
        ...Object.keys(row.properties),
      ]);
      // The row's time is compared against the named version as a property is:
      // an echo of the ancestor's value is no change, a change collides with a
      // later one.
      const movesTime =
        typeof occurredAt === "string" && occurredAt !== ancestor.occurred_at;
      const timeMovedSince = row.occurred_at !== ancestor.occurred_at;
      if (
        [...mine].some((key) => theirs.has(key)) ||
        (movesTime && timeMovedSince)
      ) {
        refuse(409, "version_conflict");
        return;
      }
      const merged = { ...row.properties };
      for (const key of mine) {
        if (Object.hasOwn(properties, key)) merged[key] = properties[key];
        else Reflect.deleteProperty(merged, key);
      }
      if (refusedAs(merged)) return;
      unchanged = land(merged, movesTime ? occurredAt : undefined);
    } else {
      const left =
        input["properties_mode"] === "replace"
          ? properties
          : { ...row.properties, ...properties };
      if (refusedAs(left)) return;
      unchanged = land(
        left,
        typeof occurredAt === "string" ? occurredAt : undefined,
      );
    }
    send(200, {
      item: { ...this.wire(row), edges: this.hydrated(row.id) },
      metadata: this.metadata(row),
      ...(unchanged && { acknowledged: true }),
    });
  }

  // Edges don't count toward the item's version (`edges/inline-read-stale`).
  private setEdgesOf(
    row: Row,
    version: number,
    input: Record<string, unknown>,
    edgeSets: object,
    send: Send,
    refuse: Refuse,
  ): void {
    this.edgeSets.push({ id: row.id, edges: edgeSets });
    if (
      version !== row.version &&
      (input["version_match"] === "exact" || input["properties"] === undefined)
    ) {
      refuse(409, "version_conflict");
      return;
    }
    // Every target listed, kept or new, is read as the key reads it, and one
    // it may not read is a missing one (`inline_gates`).
    for (const listed of Object.values(edgeSets) as string[][]) {
      for (const target of listed) {
        const end = this.rows.find((candidate) => candidate.id === target);
        if (end === undefined || this.permission(end.type) === "none") {
          refuse(404, "item_not_found");
          return;
        }
      }
    }
    const read = (input["read_edges"] ?? {}) as Record<
      string,
      { id: string; version: number }[]
    >;
    for (const [type, named] of Object.entries(read)) {
      if (!Object.hasOwn(edgeSets, type)) {
        refuse(400, "validation_error", "read_edges", {
          field: `read_edges.${type}`,
        });
        return;
      }
      const keys = (listed: readonly { id: string; version: number }[]) =>
        new Set(listed.map(({ id, version }) => `${id}@${String(version)}`));
      const held = this.edges.filter(
        (edge) => edge.from_id === row.id && edge.edge_type === type,
      );
      if (!isDeepStrictEqual(keys(named), keys(held))) {
        refuse(409, "version_conflict");
        return;
      }
    }
    const edges = [...this.edges];
    const logged = this.log.length;
    for (const [type, listed] of Object.entries(edgeSets)) {
      const wanted = new Set(listed as string[]);
      for (const edge of this.edges.filter(
        (edge) =>
          edge.from_id === row.id &&
          edge.edge_type === type &&
          !wanted.has(edge.to_id),
      ))
        this.removeEdge(edge.id);
      for (const target of wanted) {
        const result = this.upsertEdge(
          { from_id: row.id, to_id: target, edge_type: type },
          0,
        );
        if (result.outcome === "errored") {
          this.edges = edges;
          this.log.length = logged;
          refuse(400, result.error?.code ?? "unknown");
          return;
        }
      }
    }
    send(200, {
      item: { ...this.wire(row), edges: this.hydrated(row.id) },
      metadata: this.metadata(row),
    });
  }
}
