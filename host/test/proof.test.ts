import { createServer } from "node:http";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  judgeProof,
  ProofRefused,
  ProofUnchecked,
  sigstoreTrust,
} from "../src/proof.js";
import { scratch } from "./helpers.js";
import {
  fixture,
  fixtures,
  fixtureTrust,
  released,
  releasedArchive,
} from "./proof-fixtures.js";

type Json = Record<string, unknown>;

function edited(edit: (bundle: Json) => void): Buffer {
  const bundle = JSON.parse(
    fixture("v0.0.41.sigstore.json").toString(),
  ) as Json;
  edit(bundle);
  return Buffer.from(JSON.stringify(bundle));
}

function entries(bundle: Json): Json[] {
  return (bundle["verificationMaterial"] as { tlogEntries: Json[] })
    .tlogEntries;
}

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ProofRefused);
    return (error as Error).message;
  }
  throw new Error("the proof held");
}

describe("the proof of a release", () => {
  it("holds for v0.0.41 and names its darwin-arm64 archive by name and SHA-256", () => {
    const vouched = judgeProof(
      fixture("v0.0.41.sigstore.json"),
      released,
      fixtureTrust,
    );
    expect(vouched.names(releasedArchive.name, releasedArchive.sha256)).toBe(
      true,
    );
  });

  it("names no other digest, and not the same digest under another file's name", () => {
    const vouched = judgeProof(
      fixture("v0.0.41.sigstore.json"),
      released,
      fixtureTrust,
    );
    expect(vouched.names(releasedArchive.name, "0".repeat(64))).toBe(false);
    expect(
      vouched.names(
        "marfa-connector-host-0.0.40-darwin-arm64.tar.gz",
        releasedArchive.sha256,
      ),
    ).toBe(false);
  });

  it("is refused for another tag, though that release attested the same archive", () => {
    expect(
      refusal(() =>
        judgeProof(fixture("v0.0.40.sigstore.json"), released, fixtureTrust),
      ),
    ).toMatch(/signing workflow|tag/);
    expect(
      refusal(() =>
        judgeProof(
          fixture("v0.0.41.sigstore.json"),
          { ...released, version: "0.0.40" },
          fixtureTrust,
        ),
      ),
    ).toMatch(/signing workflow|tag/);
    // The witness: the same proof holds at its own tag.
    expect(
      judgeProof(
        fixture("v0.0.40.sigstore.json"),
        { ...released, version: "0.0.40" },
        fixtureTrust,
      ).names(
        "marfa-connector-host-0.0.40-darwin-arm64.tar.gz",
        releasedArchive.sha256,
      ),
    ).toBe(true);
  });

  it("is refused for another repository, and for the same name under other numbers", () => {
    const proof = fixture("v0.0.41.sigstore.json");
    expect(
      refusal(() =>
        judgeProof(
          proof,
          { ...released, repository: "someone/plugins" },
          fixtureTrust,
        ),
      ),
    ).toMatch(/signing workflow|repository/);
    expect(
      refusal(() =>
        judgeProof(
          proof,
          {
            ...released,
            publisher: { ...released.publisher, repositoryId: "1" },
          },
          fixtureTrust,
        ),
      ),
    ).toBe("its repository number is not 1");
    expect(
      refusal(() =>
        judgeProof(
          proof,
          { ...released, publisher: { ...released.publisher, ownerId: "2" } },
          fixtureTrust,
        ),
      ),
    ).toBe("its owner number is not 2");
  });

  it("is refused when an entry carries no proof of inclusion in the log", () => {
    const unproven = (bundle: Json): void => {
      for (const entry of entries(bundle)) delete entry["inclusionProof"];
    };
    expect(
      refusal(() => judgeProof(edited(unproven), released, fixtureTrust)),
    ).toMatch(/not a Sigstore bundle/);
    // A v0.1 bundle may carry only the log's promise, which the library accepts.
    const promised = edited((bundle) => {
      unproven(bundle);
      bundle["mediaType"] =
        "application/vnd.dev.sigstore.bundle+json;version=0.1";
    });
    expect(refusal(() => judgeProof(promised, released, fixtureTrust))).toBe(
      "it does not prove its entry in a transparency log",
    );
    const unlogged = edited((bundle) => {
      (bundle["verificationMaterial"] as Json)["tlogEntries"] = [];
    });
    expect(refusal(() => judgeProof(unlogged, released, fixtureTrust))).toBe(
      "it does not prove its entry in a transparency log",
    );
  });

  it("is refused when it is malformed, cut short or its statement changed", () => {
    const whole = fixture("v0.0.41.sigstore.json");
    for (const bytes of [
      Buffer.from("not json"),
      Buffer.from("[]"),
      Buffer.from("{}"),
      whole.subarray(0, whole.length / 2),
    ])
      expect(refusal(() => judgeProof(bytes, released, fixtureTrust))).toMatch(
        /not a Sigstore bundle/,
      );
    const changed = edited((bundle) => {
      const envelope = bundle["dsseEnvelope"] as { payload: string };
      const statement = JSON.parse(
        Buffer.from(envelope.payload, "base64").toString(),
      ) as { subject: { digest: { sha256: string } }[] };
      for (const subject of statement.subject)
        subject.digest.sha256 = "0".repeat(64);
      envelope.payload = Buffer.from(JSON.stringify(statement)).toString(
        "base64",
      );
    });
    refusal(() => judgeProof(changed, released, fixtureTrust));
  });
});

function silent(): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer(() => undefined);
  return new Promise((done) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      done({
        origin: `http://127.0.0.1:${String(port)}`,
        close: () =>
          new Promise((closed) => {
            server.closeAllConnections();
            server.close(() => {
              closed();
            });
          }),
      });
    });
  });
}

describe("Sigstore's trust root", () => {
  // A mirror of our own needs a TUF root to start from, as the default one has the library's.
  function seeded(): { root: string; kept: string } {
    const root = scratch();
    mkdirSync(join(root, "sigstore"), { mode: 0o700 });
    const kept = join(root, "sigstore", "root.json");
    copyFileSync(join(fixtures, "tuf-root.json"), kept);
    return { root, kept };
  }

  async function unchecked(work: Promise<unknown>): Promise<string> {
    try {
      await work;
    } catch (error) {
      expect(error).toBeInstanceOf(ProofUnchecked);
      return (error as Error).message;
    }
    throw new Error("the trust root arrived");
  }

  it("cannot be checked offline, keeps its root and leaves no working folder", async () => {
    const { root, kept } = seeded();
    const before = readFileSync(kept);
    const server = await silent();
    await server.close();
    const trust = sigstoreTrust(root, { mirror: server.origin });
    expect(
      await unchecked(trust(new AbortController().signal, 30_000)),
    ).toMatch(/could not be fetched/);
    expect(readFileSync(kept)).toEqual(before);
    expect(readdirSync(join(root, "sigstore"))).toEqual(["root.json"]);
    expect(statSync(join(root, "sigstore")).mode & 0o777).toBe(0o700);
  });

  it("stops waiting for a mirror that never answers at its deadline, and when asked to stop", async () => {
    const { root } = seeded();
    const server = await silent();
    try {
      const trust = sigstoreTrust(root, { mirror: server.origin });
      expect(await unchecked(trust(new AbortController().signal, 200))).toMatch(
        /within 0.2 seconds/,
      );
      const stop = new AbortController();
      const asked = trust(stop.signal, 60_000);
      setTimeout(() => {
        stop.abort();
      }, 100);
      expect(await unchecked(asked)).toMatch(/stopped/);
    } finally {
      await server.close();
    }
  });

  it("lets two checks at once work apart, leaving the kept root whole and no working folder", async () => {
    const { root, kept } = seeded();
    const before = readFileSync(kept);
    const server = await silent();
    await server.close();
    const trust = sigstoreTrust(root, { mirror: server.origin });
    const both = await Promise.allSettled([
      trust(new AbortController().signal, 30_000),
      trust(new AbortController().signal, 30_000),
    ]);
    for (const one of both) {
      expect(one.status).toBe("rejected");
      if (one.status === "rejected")
        expect(one.reason).toBeInstanceOf(ProofUnchecked);
    }
    expect(readFileSync(kept)).toEqual(before);
    expect(readdirSync(join(root, "sigstore"))).toEqual(["root.json"]);
  });

  it("makes its folder in the host's folder, readable only by the owner", async () => {
    const root = scratch();
    const server = await silent();
    await server.close();
    const trust = sigstoreTrust(root, { mirror: server.origin });
    await unchecked(trust(new AbortController().signal, 30_000));
    expect(existsSync(join(root, "sigstore"))).toBe(true);
    expect(statSync(join(root, "sigstore")).mode & 0o777).toBe(0o700);
  });
});
