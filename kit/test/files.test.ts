import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defineConnector,
  type Entry,
  type TypeDefinition,
} from "../src/define.js";
import { start } from "./installed.js";
import { Harness, linkedType, testFields } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.grants = {
    type_permissions: { "test.entry": "write", "test.file": "write" },
    edge_permissions: { "attached-to": "write" },
  };
});
afterEach(async () => {
  await harness.close();
});

const fileType: TypeDefinition = {
  id: "test.file",
  label: "File",
  description: "An attachment from the test vendor.",
  parent: "core.file",
  link_field: "asset_id",
  fields: { asset_id: { type: "string" } },
};

interface Held {
  entries: Entry[];
  files: Entry[];
  loads: number;
}

function withFiles(
  held: Held,
  fields = ["asset_id", "title", "blob_ref", "mime_type"],
) {
  return defineConnector({
    name: "test",
    source: "test",
    types: [
      { type: linkedType, fields: testFields },
      { type: fileType, fields },
    ],
    connections: [
      {
        id: "attached-to",
        cardinality: "many-to-many",
        cascade_on_delete: "with-hosts",
        from_type_constraints: ["test.file"],
        to_type_constraints: ["test.entry"],
      },
    ],
    settings: [],
    async run(context) {
      await context.upsert("test.entry", held.entries);
      await context.upsert("test.file", held.files);
    },
  });
}

function once(held: Held, fields?: string[]): Promise<number> {
  return start(withFiles(held, fields), harness.runtime(["--once"]));
}

const issue: Entry = {
  source_id: "a:1",
  properties: { title: "One", vendor_id: "v1" },
};

function file(held: Held, key: string, text: string): Entry {
  return {
    source_id: "f:1",
    properties: { asset_id: "f1", title: "notes.txt" },
    file: {
      key,
      load: () => {
        held.loads += 1;
        return Promise.resolve({
          bytes: new TextEncoder().encode(text),
          mime_type: "text/plain",
        });
      },
    },
    connections: { "attached-to": [{ type: "test.entry", id: "v1" }] },
  };
}

function hashOf(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

describe("a file", () => {
  it("is uploaded once, attached to its item, and loaded again only when the vendor's key changes", async () => {
    const held: Held = { entries: [issue], files: [], loads: 0 };
    held.files = [file(held, "etag-1", "hello")];
    expect(await once(held)).toBe(0);
    const row = harness.server.row("f:1");
    expect(row.properties).toMatchObject({
      blob_ref: hashOf("hello"),
      mime_type: "text/plain",
    });
    expect(harness.server.targetsOf(row.id, "attached-to")).toEqual([
      harness.server.row("a:1").id,
    ]);
    expect([held.loads, harness.server.uploads]).toEqual([1, 1]);

    expect(await once(held)).toBe(0);
    expect([held.loads, harness.server.uploads]).toEqual([1, 1]);
    expect(harness.lastRun().summary).toContain("unchanged 2");

    held.files = [file(held, "etag-2", "hello again")];
    expect(await once(held)).toBe(0);
    expect([held.loads, harness.server.uploads]).toEqual([2, 2]);
    expect(harness.server.row("f:1").properties["blob_ref"]).toBe(
      hashOf("hello again"),
    );
  });

  it("the vendor would not give waits with a condition, and lands once it does", async () => {
    const held: Held = { entries: [issue], files: [], loads: 0 };
    const failing = file(held, "etag-1", "hello");
    held.files = [
      {
        ...failing,
        file: {
          key: "etag-1",
          load: () => Promise.reject(new Error("404 from the vendor")),
        },
      },
    ];
    expect(await once(held)).toBe(0);
    expect(harness.server.rows.map((row) => row.source_id)).toEqual(["a:1"]);
    expect(harness.lastRun().summary).toContain(
      "the file for f:1 could not be fetched from the vendor, so its row waits",
    );
    expect(harness.lastRun().summary).not.toContain("404 from the vendor");
    held.files = [failing];
    expect(await once(held)).toBe(0);
    expect(harness.server.row("f:1").properties["blob_ref"]).toBe(
      hashOf("hello"),
    );
  });

  it("is refused on a kind that does not list where its bytes are written", async () => {
    const held: Held = { entries: [issue], files: [], loads: 0 };
    held.files = [file(held, "etag-1", "hello")];
    expect(await once(held, ["asset_id", "title"])).toBe(0);
    expect(held.loads).toBe(0);
    expect(harness.lastRun().summary).toContain(
      "the entry f:1 carries a file, and its type's fields do not list blob_ref and mime_type",
    );
  });
});

describe("attached-to", () => {
  it("is refused where it declares the instance's own type as one that orphans", async () => {
    const held: Held = { entries: [issue], files: [], loads: 0 };
    held.files = [file(held, "etag-1", "hello")];
    const connector = withFiles(held);
    const orphaning = {
      ...connector,
      connections: (connector.connections ?? []).map((kind) => ({
        ...kind,
        cascade_on_delete: "orphan" as const,
      })),
    };
    expect(connector.connections?.[0]?.cascade_on_delete).toBe("with-hosts");
    expect(await start(orphaning, harness.runtime(["--once"]))).toBe(1);
    expect(harness.lastRun().error).toContain(
      'cascade_on_delete is "orphan" here and "with-hosts" on the server',
    );
    expect(await once(held)).toBe(0);
  });

  it("keeps a person's attachment of the connector's file, to a row of their own or of the connector's, and puts back none", async () => {
    const held: Held = { entries: [issue], files: [], loads: 0 };
    held.files = [file(held, "etag-1", "hello")];
    await once(held);
    const attached = harness.server.row("f:1");
    const note = harness.server.insert(
      undefined,
      { body: "mine" },
      "core.note",
      "person",
    );
    const other = harness.server.insert(
      "a:2",
      { title: "Two", vendor_id: "v2" },
      "test.entry",
    );
    harness.server.drawEdge(attached.id, note.id, "attached-to");
    harness.server.drawEdge(attached.id, other.id, "attached-to");
    expect(await once(held)).toBe(0);
    expect(harness.server.targetsOf(attached.id, "attached-to")).toEqual([
      harness.server.row("a:1").id,
      note.id,
      other.id,
    ]);
    expect(harness.lastRun().summary).not.toContain("put back");
  });

  describe("when a person has drawn one", () => {
    function entry(source: string, vendor: string): Entry {
      return {
        source_id: source,
        properties: { title: source, vendor_id: vendor },
      };
    }

    function hostedBy(held: Held, ...hosts: string[]): void {
      held.files = [
        {
          ...file(held, "etag-1", "hello"),
          connections: {
            "attached-to": hosts.map((id) => ({ type: "test.entry", id })),
          },
        },
      ];
    }

    function unhosted(held: Held): void {
      const bare = file(held, "etag-1", "hello");
      delete bare.connections;
      held.files = [bare];
    }

    function hostsOfFile(): string[] {
      return harness.server
        .targetsOf(harness.server.row("f:1").id, "attached-to")
        .map((id) => String(harness.server.byId(id).source_id))
        .sort();
    }

    function attachByPerson(host: string): void {
      harness.server.drawEdge(
        harness.server.row("f:1").id,
        harness.server.row(host).id,
        "attached-to",
      );
    }

    it("is kept by the first write that names the file's hosts", async () => {
      const held: Held = {
        entries: [entry("a:1", "v1"), entry("a:3", "v3")],
        files: [],
        loads: 0,
      };
      unhosted(held);
      await once(held);
      attachByPerson("a:3");
      hostedBy(held, "v1");
      expect(await once(held)).toBe(0);
      expect(hostsOfFile()).toEqual(["a:1", "a:3"]);
    });

    it("stays while the connector moves its own, which goes once the vendor moves the file", async () => {
      const held: Held = {
        entries: [entry("a:1", "v1"), entry("a:2", "v2"), entry("a:3", "v3")],
        files: [],
        loads: 0,
      };
      hostedBy(held, "v1");
      await once(held);
      attachByPerson("a:3");
      expect(await once(held)).toBe(0);
      expect(hostsOfFile()).toEqual(["a:1", "a:3"]);
      hostedBy(held, "v2");
      expect(await once(held)).toBe(0);
      expect(hostsOfFile()).toEqual(["a:2", "a:3"]);
    });

    it("leaves the connector's old host in place when the vendor moves the file after the state was cleared", async () => {
      const held: Held = {
        entries: [entry("a:1", "v1"), entry("a:2", "v2")],
        files: [],
        loads: 0,
      };
      hostedBy(held, "v1");
      await once(held);
      harness.server.agreements.clear();
      hostedBy(held, "v2");
      expect(await once(held)).toBe(0);
      expect(hostsOfFile()).toEqual(["a:1", "a:2"]);
    });
  });

  it("is the instance's own, never registered, and refused to a key that may not write it", async () => {
    const held: Held = { entries: [issue], files: [], loads: 0 };
    held.files = [file(held, "etag-1", "hello")];
    expect(await once(held)).toBe(0);
    expect(harness.server.requestsTo("POST", "/edge-types")).toEqual([]);

    harness.server.grants = {
      type_permissions: { "test.entry": "write", "test.file": "write" },
    };
    expect(await once(held)).toBe(3);
    expect(harness.lastRun().error).toContain("may not write edge attached-to");
  });
});

function streamed(
  held: Held,
  chunks: readonly string[],
  every: number,
  end: "close" | "break" | "stall" = "close",
): Entry {
  return {
    ...file(held, "etag-1", ""),
    file: {
      key: "etag-1",
      load: () => {
        held.loads += 1;
        let sent = 0;
        const bytes = new ReadableStream<Uint8Array>({
          async pull(controller) {
            await new Promise((done) => setTimeout(done, every));
            const chunk = chunks[sent];
            sent += 1;
            if (chunk !== undefined) {
              controller.enqueue(new TextEncoder().encode(chunk));
            } else if (end === "close") controller.close();
            else if (end === "break") controller.error(new Error("reset"));
            else await new Promise(() => undefined);
          },
        });
        return Promise.resolve({ bytes, mime_type: "text/plain" });
      },
    },
  };
}

describe("a file's upload", () => {
  it("of no bytes is refused for its row alone, and the run goes on", async () => {
    const held: Held = { entries: [issue], files: [], loads: 0 };
    held.files = [file(held, "etag-1", "")];
    expect(await once(held)).toBe(0);
    expect(harness.lastRun().outcome).toBe("succeeded");
    expect(harness.lastRun().summary).toContain(
      "the server refused f:1: validation_error",
    );
    expect(harness.server.rows.map((row) => row.source_id)).toEqual(["a:1"]);
    expect(await once(held)).toBe(0);
  });

  it("streams a file read longer than the request time limit, timed by how long it goes quiet", async () => {
    harness.requestTimeoutMs = 300;
    const held: Held = { entries: [issue], files: [], loads: 0 };
    const chunks = ["one ", "two ", "three ", "four ", "five ", "six "];
    held.files = [streamed(held, chunks, 100)];
    expect(await once(held)).toBe(0);
    expect(harness.server.row("f:1").properties["blob_ref"]).toBe(
      hashOf(chunks.join("")),
    );
  });

  it.each(["break", "stall"] as const)(
    "waits with the vendor's condition when the vendor's stream ends in a %s",
    async (end) => {
      harness.requestTimeoutMs = 300;
      const held: Held = { entries: [issue], files: [], loads: 0 };
      held.files = [streamed(held, ["one "], 10, end)];
      expect(await once(held)).toBe(0);
      expect(harness.lastRun().summary).toContain(
        "the file for f:1 could not be fetched from the vendor, so its row waits",
      );
      expect(harness.server.rows.map((row) => row.source_id)).toEqual(["a:1"]);
    },
  );
});

it("sends a file again where something else answered its upload with a 403", async () => {
  harness.server.proxied = {
    status: 403,
    from: ({ path }) => path === "/blobs",
  };
  const held: Held = { entries: [issue], files: [], loads: 0 };
  held.files = [file(held, "etag-1", "hello")];
  expect(await once(held)).toBe(1);
  harness.server.proxied = undefined;
  expect(await once(held)).toBe(0);
  expect(harness.server.row("f:1").properties["blob_ref"]).toBe(
    hashOf("hello"),
  );
});

describe("a file's upload that meets Marfa's limit", () => {
  const limitUploads = (): void => {
    harness.server.refuseNext(
      "POST /blobs",
      429,
      "rate_limited",
      "slow down",
      "42",
    );
  };

  it("loads a stream again, since the first was read, and lands it whole", async () => {
    limitUploads();
    const held: Held = { entries: [issue], files: [], loads: 0 };
    held.files = [streamed(held, ["one ", "two"], 0)];
    const exit = once(held);
    await harness.clock.sleeping(42_000);
    expect(held.loads).toBe(1);
    await harness.clock.wake(42_000);
    expect(await exit).toBe(0);
    expect(held.loads).toBe(2);
    const ref = harness.server.row("f:1").properties["blob_ref"];
    expect(harness.server.blobs.get(String(ref))?.bytes.toString()).toBe(
      "one two",
    );
  });

  it("sends bytes held whole again without asking the vendor for them", async () => {
    limitUploads();
    const held: Held = { entries: [issue], files: [], loads: 0 };
    held.files = [file(held, "etag-1", "hello")];
    const exit = once(held);
    await harness.clock.wake(42_000);
    expect(await exit).toBe(0);
    expect(held.loads).toBe(1);
    expect(harness.server.row("f:1").properties["blob_ref"]).toBeDefined();
  });
});

describe("a file's upload Marfa cuts off", () => {
  it("fails the run on Marfa, never blaming the vendor", async () => {
    harness.server.resetUploads = true;
    const held: Held = { entries: [issue], files: [], loads: 0 };
    held.files = [streamed(held, ["one ", "two ", "three "], 50)];
    expect(await once(held)).toBe(1);
    expect(harness.lastRun().outcome).toBe("failed");
    expect(harness.lastRun().summary).not.toContain(
      "could not be fetched from the vendor",
    );
  });
});

describe("a file row carried back", () => {
  it("keeps what its bytes were uploaded as, so a carried edit loads nothing again", async () => {
    const held: Held = { entries: [issue], files: [], loads: 0 };
    held.files = [file(held, "etag-1", "hello")];
    const changes: string[] = [];
    const carrying = defineConnector({
      ...withFiles(held),
      async onChange(change) {
        changes.push(change.kind);
        return Promise.resolve(undefined);
      },
    });
    const run = () => start(carrying, harness.runtime(["--once"]));
    expect(await run()).toBe(0);
    harness.server.edit(harness.server.row("f:1").id, { title: "renamed.txt" });
    expect(await run()).toBe(0);
    expect(changes).toContain("updated");
    expect(await run()).toBe(0);
    expect(held.loads).toBe(1);
  });
});
