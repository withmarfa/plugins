import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { token } from "./world.js";
import { maxLoadsPerRun } from "../src/files.js";
import { world, type World } from "./world.js";

let w: World;

beforeEach(async () => {
  w = await world();
});

afterEach(async () => {
  await w.close();
});

async function ok(settings?: Record<string, unknown>): Promise<void> {
  const code = await w.once(settings);
  expect(code, JSON.stringify(w.harness.lastRun())).toBe(0);
}

const find = (key: string) => w.marfa.rows.find((one) => one.source_id === key);

const rowOf = (key: string) => {
  const found = find(key);
  if (found === undefined) throw new Error(`no row ${key}`);
  return found;
};

const copyOf = (id: number) => find(`copy:${String(id)}`);
const fileOf = (id: number) => find(`file:${String(id)}`);

const hashOf = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

/** The bytes Marfa holds for a row of a file kind. */
function storedBytes(key: string): Buffer | undefined {
  const ref = rowOf(key).properties["blob_ref"];
  return typeof ref === "string" ? w.marfa.blobs.get(ref)?.bytes : undefined;
}

const html = (text: string, size = 200): Buffer =>
  Buffer.from(`<html><body>${text.padEnd(size, ".")}</body></html>`);

const requestsFor = (pattern: RegExp): number =>
  w.raindrop.requests.filter((one) => pattern.test(one.path)).length;

const day = 24 * 60 * 60 * 1000;

describe("a permanent copy", () => {
  it("lands attached to its bookmark with its bytes and the time Raindrop made it", async () => {
    const one = w.raindrop.bookmark("One");
    const bytes = html("a saved page");
    w.raindrop.copy(one._id, bytes, "2026-11-01T10:00:00.000Z");
    await ok();
    const copy = rowOf(`copy:${String(one._id)}`);
    expect(copy.type).toBe("raindrop.copy");
    expect(copy.properties["copied_at"]).toBe("2026-11-01T10:00:00.000Z");
    expect(storedBytes(`copy:${String(one._id)}`)?.equals(bytes)).toBe(true);
    expect(copy.properties["blob_ref"]).toBe(`sha256:${hashOf(bytes)}`);
    expect(w.marfa.targetsOf(copy.id, "attached-to")).toEqual([
      rowOf(`bookmark:${String(one._id)}`).id,
    ]);
  });

  it("is fetched from the signed address without the token", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.copy(one._id, html("page"));
    await ok();
    expect(w.raindrop.storageRequests).toHaveLength(1);
    expect(w.raindrop.storageRequests[0]?.authorization).toBeUndefined();
    expect(
      w.raindrop.requests.some(
        (request) => request.path === `raindrop/${String(one._id)}/cache`,
      ),
    ).toBe(true);
  });

  it("is not fetched again until Raindrop makes a new copy", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.copy(one._id, html("first"));
    await ok();
    await ok();
    w.raindrop.edit(one._id, { tags: ["a"], title: "Renamed" });
    await ok();
    w.harness.clock.advance(2 * day);
    await ok();
    expect(w.raindrop.storageRequests).toHaveLength(1);

    const second = html("second, longer", 400);
    w.raindrop.copy(one._id, second);
    await ok();
    expect(w.raindrop.storageRequests).toHaveLength(2);
    expect(storedBytes(`copy:${String(one._id)}`)?.equals(second)).toBe(true);
  });

  it("is fetched again where only its size changed", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.copy(one._id, html("first"), "2026-11-01T10:00:00.000Z");
    await ok();
    const bigger = html("first", 900);
    w.raindrop.copies.set(one._id, bigger);
    w.raindrop.edit(one._id, {
      cache: {
        status: "ready",
        size: bigger.length,
        created: "2026-11-01T10:00:00.000Z",
      },
    });
    await ok();
    expect(w.raindrop.storageRequests).toHaveLength(2);
  });

  it("asks for a new address once where the first has expired", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.copy(one._id, html("page"));
    w.raindrop.refuse(/^storage\/copy/, 403);
    await ok();
    expect(requestsFor(/\/cache$/)).toBe(2);
    expect(copyOf(one._id)).toBeDefined();
    expect(Object.keys(w.harness.problems())).toEqual([]);
  });

  it("is dropped, with the run well, where Raindrop has no copy to give", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.edit(one._id, {
      cache: { status: "ready", size: 10, created: "2026-11-01T10:00:00.000Z" },
    });
    await ok();
    expect(copyOf(one._id)).toBeUndefined();
    expect(rowOf(`bookmark:${String(one._id)}`).state).toBe("active");
    const reads = requestsFor(/\/cache$/);
    await ok();
    expect(requestsFor(/\/cache$/)).toBe(reads);
  });

  it("stays in Marfa where Raindrop no longer offers it", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.copy(one._id, html("page"));
    await ok();
    w.raindrop.edit(one._id, { cache: { status: "failed" } });
    await ok();
    expect(copyOf(one._id)?.state).toBe("active");
    expect(storedBytes(`copy:${String(one._id)}`)).toBeDefined();
  });

  it("follows its bookmark into Trash and back without being fetched again", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.copy(one._id, html("page"));
    await ok();
    w.raindrop.toTrash(one._id);
    await ok();
    expect(copyOf(one._id)?.state).toBe("archived");
    w.raindrop.move(one._id, 0);
    await ok();
    expect(copyOf(one._id)?.state).toBe("active");
    expect(w.raindrop.storageRequests).toHaveLength(1);
  });

  it("is not kept where it is larger than raindrop_file_max_bytes, and one condition names the bookmark", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.copy(one._id, html("big", 500));
    await ok({ raindrop_file_max_bytes: 100 });
    expect(copyOf(one._id)).toBeUndefined();
    expect(w.raindrop.storageRequests).toHaveLength(0);
    const conditions = Object.entries(w.harness.problems()).filter(([key]) =>
      key.startsWith("copy-too-large:"),
    );
    expect(conditions).toHaveLength(1);
    expect(JSON.stringify(conditions)).toContain(String(one._id));
  });

  it("is stopped where more arrives than Raindrop declared", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.copy(one._id, html("big", 500));
    w.raindrop.edit(one._id, {
      cache: {
        status: "ready",
        size: 50,
        created: "2026-11-01T10:00:00.000Z",
      },
    });
    await ok({ raindrop_file_max_bytes: 100 });
    expect(copyOf(one._id)).toBeUndefined();
    expect(
      Object.keys(w.harness.problems()).filter((key) =>
        key.startsWith("copy-too-large:"),
      ),
    ).toHaveLength(1);
  });

  it("is not kept on a free account, with one condition, and uploads are still kept", async () => {
    w.raindrop.pro = false;
    const one = w.raindrop.bookmark("One");
    const two = w.raindrop.bookmark("Two");
    w.raindrop.copy(one._id, html("page"));
    w.raindrop.copy(two._id, html("page two"));
    const three = w.raindrop.bookmark("Three");
    w.raindrop.upload(three._id, "paper.pdf", Buffer.from("%PDF-1.4 body"));
    await ok();
    expect(copyOf(one._id)).toBeUndefined();
    expect(copyOf(two._id)).toBeUndefined();
    expect(w.raindrop.storageRequests).toHaveLength(0);
    expect(
      Object.keys(w.harness.problems()).filter(
        (key) => key === "copies-need-pro",
      ),
    ).toHaveLength(1);
    expect(fileOf(three._id)).toBeDefined();
  });

  it("raises one condition on a free account though no copy is ready", async () => {
    w.raindrop.pro = false;
    w.raindrop.bookmark("One");
    await ok();
    expect(w.harness.problems()).toHaveProperty("copies-need-pro");
  });

  it("is retried after a wait where the transfer is cut off", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.copy(one._id, html("page", 4000));
    w.raindrop.tear(/^storage\/copy/);
    await ok();
    expect(copyOf(one._id)).toBeUndefined();
    const first = w.raindrop.storageRequests.length;
    await ok();
    // Not yet due.
    expect(w.raindrop.storageRequests).toHaveLength(first);
    w.harness.clock.advance(31 * 60 * 1000);
    await ok();
    expect(copyOf(one._id)).toBeDefined();
    expect(storedBytes(`copy:${String(one._id)}`)?.length).toBe(
      html("page", 4000).length,
    );
  });
});

describe("an uploaded file", () => {
  it("lands attached to its bookmark with its bytes, fetched from Raindrop with the token", async () => {
    const one = w.raindrop.bookmark("One");
    const bytes = Buffer.from("%PDF-1.4 the paper");
    w.raindrop.upload(one._id, "paper.pdf", bytes);
    await ok();
    const file = rowOf(`file:${String(one._id)}`);
    expect(file.type).toBe("raindrop.file");
    expect(file.properties["file_name"]).toBe("paper.pdf");
    expect(file.properties["mime_type"]).toBe("application/pdf");
    expect(storedBytes(`file:${String(one._id)}`)?.equals(bytes)).toBe(true);
    expect(w.marfa.targetsOf(file.id, "attached-to")).toEqual([
      rowOf(`bookmark:${String(one._id)}`).id,
    ]);
    expect(requestsFor(/\/file$/)).toBe(1);
    expect(token.length).toBeGreaterThan(0);
  });

  it("is not fetched again by an edit of the bookmark, a tag included", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.upload(one._id, "paper.pdf", Buffer.from("%PDF-1.4 the paper"));
    await ok();
    w.raindrop.edit(one._id, { tags: ["a", "b"], title: "Renamed" });
    await ok();
    w.harness.clock.advance(2 * day);
    await ok();
    expect(requestsFor(/\/file$/)).toBe(1);
  });

  it("is fetched again where its name or size changed", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.upload(one._id, "paper.pdf", Buffer.from("%PDF-1.4 the paper"));
    await ok();
    w.raindrop.upload(
      one._id,
      "paper.pdf",
      Buffer.from("%PDF-1.4 the paper, revised"),
    );
    await ok();
    expect(requestsFor(/\/file$/)).toBe(2);
    w.raindrop.upload(
      one._id,
      "paper v2.pdf",
      Buffer.from("%PDF-1.4 the paper, revised"),
    );
    await ok();
    expect(requestsFor(/\/file$/)).toBe(3);
    expect(rowOf(`file:${String(one._id)}`).properties["file_name"]).toBe(
      "paper v2.pdf",
    );
  });

  it("follows a redirect to storage without the token", async () => {
    w.raindrop.redirectUploads = true;
    const one = w.raindrop.bookmark("One");
    const bytes = Buffer.from("%PDF-1.4 the paper");
    w.raindrop.upload(one._id, "paper.pdf", bytes);
    await ok();
    expect(storedBytes(`file:${String(one._id)}`)?.equals(bytes)).toBe(true);
    expect(w.raindrop.storageRequests).toHaveLength(1);
    expect(w.raindrop.storageRequests[0]?.authorization).toBeUndefined();
  });

  it("is not kept where it is larger than raindrop_file_max_bytes, and one condition names the bookmark", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.upload(one._id, "big.pdf", Buffer.alloc(500, 1));
    await ok({ raindrop_file_max_bytes: 100 });
    expect(fileOf(one._id)).toBeUndefined();
    expect(requestsFor(/\/file$/)).toBe(0);
    const conditions = Object.entries(w.harness.problems()).filter(([key]) =>
      key.startsWith("file-too-large:"),
    );
    expect(conditions).toHaveLength(1);
    expect(JSON.stringify(conditions)).toContain("big.pdf");
  });

  it("is stopped where more arrives than Raindrop declared", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.upload(one._id, "big.pdf", Buffer.alloc(500, 1));
    w.raindrop.edit(one._id, {
      file: { name: "big.pdf", size: 50, type: "application/pdf" },
    });
    await ok({ raindrop_file_max_bytes: 100 });
    expect(fileOf(one._id)).toBeUndefined();
    expect(
      Object.keys(w.harness.problems()).filter((key) =>
        key.startsWith("file-too-large:"),
      ),
    ).toHaveLength(1);
  });

  it("is dropped, with the run well, where Raindrop has no file to give", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.edit(one._id, {
      file: { name: "gone.pdf", size: 10, type: "application/pdf" },
    });
    await ok();
    expect(fileOf(one._id)).toBeUndefined();
  });

  it("follows its bookmark into Trash", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.upload(one._id, "paper.pdf", Buffer.from("%PDF-1.4 the paper"));
    await ok();
    w.raindrop.toTrash(one._id);
    await ok();
    expect(fileOf(one._id)?.state).toBe("archived");
  });
});

describe("a kind turned off", () => {
  it("costs no request for its bytes, and its work is done once it is on", async () => {
    const one = w.raindrop.bookmark("One");
    const two = w.raindrop.bookmark("Two");
    w.raindrop.copy(one._id, html("page"));
    w.raindrop.upload(two._id, "paper.pdf", Buffer.from("%PDF-1.4 the paper"));
    w.marfa.mapping.kinds["copy"] = { enabled: false };
    w.marfa.mapping.kinds["file"] = { enabled: false };
    await ok();
    expect(requestsFor(/\/cache$|\/file$/)).toBe(0);
    expect(w.raindrop.storageRequests).toHaveLength(0);
    expect(copyOf(one._id)).toBeUndefined();

    w.marfa.mapping.kinds["copy"] = { enabled: true };
    await ok();
    expect(copyOf(one._id)).toBeDefined();
    expect(fileOf(two._id)).toBeUndefined();
    expect(requestsFor(/\/file$/)).toBe(0);

    w.marfa.mapping.kinds["file"] = { enabled: true };
    await ok();
    expect(fileOf(two._id)).toBeDefined();
  });
});

describe("a bookmark with a copy and an uploaded file", () => {
  it("keeps the upload waiting when a run stops after the copy", async () => {
    const one = w.raindrop.bookmark("Both");
    w.raindrop.copy(one._id, html("page"));
    w.raindrop.upload(one._id, "paper.pdf", Buffer.from("%PDF-1.4 both"));
    const reached = w.raindrop.hold(/^raindrop\/\d+\/file/);
    const running = w.begin();
    await reached;
    expect(copyOf(one._id)).toBeDefined();
    w.harness.stop();
    await running;
    expect(fileOf(one._id)).toBeUndefined();
    await ok();
    expect(fileOf(one._id)).toBeDefined();
    expect(storedBytes(`file:${String(one._id)}`)?.toString()).toBe(
      "%PDF-1.4 both",
    );
  });
});

describe("copies and files Marfa already holds", () => {
  it("cost no request and no write on a sweep", async () => {
    const made = Array.from({ length: 30 }, (_, at) => {
      const one = w.raindrop.bookmark(`Bookmark ${String(at)}`);
      w.raindrop.copy(one._id, html(`page ${String(at)}`));
      w.raindrop.upload(
        one._id,
        `f${String(at)}.pdf`,
        Buffer.from(`%PDF ${String(at)}`),
      );
      return one;
    });
    await ok();
    await ok();
    for (const one of made) {
      expect(copyOf(one._id)).toBeDefined();
      expect(fileOf(one._id)).toBeDefined();
    }
    const raindrop = w.raindrop.requests.length;
    const marfa = w.marfa.requests.length;
    const storage = w.raindrop.storageRequests.length;
    w.harness.clock.advance(day + 1000);
    await ok();
    const asked = w.raindrop.requests
      .slice(raindrop)
      .map((one) => one.path)
      .filter((path) => !path.startsWith("raindrops/"));
    expect(asked.filter((path) => path.startsWith("raindrop/"))).toEqual([]);
    expect(w.raindrop.storageRequests).toHaveLength(storage);
    // Neither an item written nor a scope of a copy or file saved.
    const writes = (from: number, to?: number): string[] =>
      w.marfa.requests
        .slice(from, to)
        .filter((one) => one.method !== "GET" && one.path !== "/items/lookup")
        .map((one) => `${one.method} ${one.path} ${JSON.stringify(one.body)}`)
        .filter((one) => /"(copy|file):\d|files:/.test(one));
    expect(writes(0, marfa).length).toBeGreaterThan(0);
    expect(writes(marfa)).toEqual([]);
    // The 30 bookmarks alone are written again, and no copy or file.
    expect(w.harness.lastRun().summary).toMatch(/unchanged 30,/);
  });
});

describe("a run's bounds on the files", () => {
  it("fetches no more than the bound in one run and finishes the rest in the next, from the saved queue", async () => {
    const count = maxLoadsPerRun + 5;
    const made = Array.from({ length: count }, (_, at) => {
      const one = w.raindrop.bookmark(`Bookmark ${String(at)}`);
      w.raindrop.upload(
        one._id,
        `f${String(at)}.pdf`,
        Buffer.from(`%PDF-1.4 ${String(at)}`),
      );
      return one;
    });
    await ok();
    const first = w.marfa.rows.filter((one) => one.type === "raindrop.file");
    expect(first).toHaveLength(maxLoadsPerRun);
    expect(
      w.marfa.rows.filter((one) => one.type === "raindrop.bookmark"),
    ).toHaveLength(count);

    await ok();
    expect(
      w.marfa.rows.filter((one) => one.type === "raindrop.file"),
    ).toHaveLength(count);
    expect(requestsFor(/\/file$/)).toBe(count);
    for (const one of made) expect(fileOf(one._id)).toBeDefined();
  });

  it("is not held up by files that cannot be fetched, which are not asked for again", async () => {
    const lost = Array.from({ length: maxLoadsPerRun + 2 }, (_, at) => {
      const one = w.raindrop.bookmark(`Lost ${String(at)}`);
      w.raindrop.edit(one._id, {
        file: {
          name: `lost${String(at)}.pdf`,
          size: 10,
          type: "application/pdf",
        },
      });
      return one;
    });
    const good = w.raindrop.bookmark("Good");
    w.raindrop.upload(good._id, "good.pdf", Buffer.from("%PDF-1.4 good"));
    await ok();
    await ok();
    expect(fileOf(good._id)).toBeDefined();
    const asked = requestsFor(/\/file$/);
    expect(asked).toBe(lost.length + 1);
    await ok();
    expect(requestsFor(/\/file$/)).toBe(asked);
  });
});
