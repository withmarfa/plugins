import type { Delivery, Hint } from "@withmarfa/connector";
import { describe, expect, it } from "vitest";
import { connector, inboundDeclaration } from "../src/definition.js";
import { everythingEvents, hints, readers } from "../src/hooks.js";
import { events as subscribed } from "../src/setup.js";

const node = (id: string) => ({ node_id: id });
const repository = node("R_1");

// For each event `hints` reads, a delivery that names everything the event can: the widest answer `hints` gives for it.
const fullest: Readonly<Record<string, unknown>> = {
  issues: {
    issue: node("I_1"),
    changes: { new_issue: node("I_2") },
  },
  issue_comment: { comment: node("IC_1"), issue: node("I_1") },
  discussion: { discussion: node("D_1") },
  discussion_comment: { comment: node("DC_1"), discussion: node("D_1") },
  sub_issues: { sub_issue: node("I_1"), parent_issue: node("I_2") },
  issue_relates_to: { issue: node("I_1"), related_issue: node("I_2") },
  issue_dependencies: {
    blocked_issue: node("I_1"),
    blocking_issue: node("I_2"),
  },
  release: { release: node("RE_1"), repository },
  pull_request: { pull_request: node("PR_1") },
  check_run: { check_run: { pull_requests: [node("PR_1")] }, repository },
  check_suite: { check_suite: { pull_requests: [node("PR_1")] }, repository },
  status: { sha: "abcdef0123", repository },
};

function delivery(event: string, payload: unknown): Delivery {
  return {
    id: "d",
    endpointId: "e",
    receivedAt: "2026-09-29T00:00:00Z",
    headers: [["X-GitHub-Event", event]],
    header: (name) =>
      name.toLowerCase() === "x-github-event" ? event : undefined,
    query: "",
    body: new TextEncoder().encode(JSON.stringify(payload)),
  };
}

function kindsOfType(): ReadonlyMap<string, string> {
  return new Map(
    connector().types.map((kind) => [kind.type.id, kind.name ?? ""]),
  );
}

describe("the inbound declaration and hints()", () => {
  const declared = inboundDeclaration;
  const byKind = Object.entries(declared.events) as [string, string[]][];
  const declaredEvents = new Set([
    ...byKind.flatMap(([, events]) => events),
    ...declared.whenAnyKind,
  ]);
  const readEvents = new Set([...readers.keys(), ...everythingEvents]);

  it("names the same events as the code reads, and as unread only events it reads for no kind, so an event added on one side only fails", () => {
    expect([...declaredEvents].sort()).toEqual([...readEvents].sort());
    expect([...declared.whenAnyKind].sort()).toEqual(
      [...everythingEvents].sort(),
    );
    expect(Object.keys(fullest).sort()).toEqual([...readers.keys()].sort());
    for (const event of declared.unread ?? []) {
      expect(readEvents.has(event), event).toBe(false);
      expect(hints(delivery(event, {})), event).toEqual([]);
    }
  });

  it("gives, for each event, the kinds whose type hints() names for a delivery of it", () => {
    const kinds = kindsOfType();
    for (const event of readers.keys()) {
      const answer = hints(delivery(event, fullest[event]));
      expect(answer, event).not.toBe("everything");
      const read = new Set(
        (answer as readonly Hint[]).map((hint) => {
          const kind = kinds.get(hint.type);
          expect(
            kind,
            `${event} names ${hint.type}, which no kind holds`,
          ).toBeDefined();
          return kind;
        }),
      );
      const declaring = byKind
        .filter(([, events]) => events.includes(event))
        .map(([kind]) => kind);
      expect([...read].sort(), event).toEqual(declaring.sort());
    }
  });

  it("makes every event kept while any kind is on one that hints() answers everything for, whatever the payload", () => {
    for (const event of declared.whenAnyKind) {
      expect(hints(delivery(event, {})), event).toBe("everything");
    }
    for (const event of readers.keys()) {
      expect(hints(delivery(event, fullest[event])), event).not.toBe(
        "everything",
      );
    }
  });

  it("names no kind the connector lacks, and the secret and signature the delivery check reads", () => {
    const names = new Set<string | undefined>(
      connector().types.map((kind) => kind.name),
    );
    for (const [kind] of byKind) expect(names.has(kind), kind).toBe(true);
    expect(declared.signature).toEqual({
      header: "x-hub-signature-256",
      prefix: "sha256=",
      algorithm: "sha256",
      encoding: "hex",
      secretSetting: "github_webhook_secret",
    });
    expect(declared.eventHeader).toBe("x-github-event");
  });

  it("reads the events setup subscribes an App to, and only `installation` and `installation_repositories` beside them, which GitHub sends every App and lets none subscribe to", () => {
    expect(
      [...subscribed, "installation", "installation_repositories"].sort(),
    ).toEqual([...readEvents].sort());
  });

  it("is declared for an App and left out under a personal token, which makes no endpoint", () => {
    expect(connector().inbound?.declaration).toBe(declared);
    expect(
      connector({ github_personal_token: "token" }).inbound,
    ).toBeUndefined();
  });
});
