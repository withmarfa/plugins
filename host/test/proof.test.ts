import dns from "node:dns";
import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import { judgeProof, ProofRefused, shippedTrust } from "../src/proof.js";
import { fixture, released, releasedArchive } from "./proof-fixtures.js";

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

const trust = shippedTrust();

describe("the proof of a release", () => {
  it("holds for v0.0.41 and names its darwin-arm64 archive by name and SHA-256", () => {
    const vouched = judgeProof(
      fixture("v0.0.41.sigstore.json"),
      released,
      trust,
    );
    expect(vouched.names(releasedArchive.name, releasedArchive.sha256)).toBe(
      true,
    );
  });

  it("names no other digest, and not the same digest under another file's name", () => {
    const vouched = judgeProof(
      fixture("v0.0.41.sigstore.json"),
      released,
      trust,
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
        judgeProof(fixture("v0.0.40.sigstore.json"), released, trust),
      ),
    ).toMatch(/signing workflow|tag/);
    expect(
      refusal(() =>
        judgeProof(
          fixture("v0.0.41.sigstore.json"),
          { ...released, version: "0.0.40" },
          trust,
        ),
      ),
    ).toMatch(/signing workflow|tag/);
    // The witness: the same proof holds at its own tag.
    expect(
      judgeProof(
        fixture("v0.0.40.sigstore.json"),
        { ...released, version: "0.0.40" },
        trust,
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
          trust,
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
          trust,
        ),
      ),
    ).toBe("its repository number is not 1");
    expect(
      refusal(() =>
        judgeProof(
          proof,
          { ...released, publisher: { ...released.publisher, ownerId: "2" } },
          trust,
        ),
      ),
    ).toBe("its owner number is not 2");
  });

  it("is refused when an entry carries no proof of inclusion in the log", () => {
    const unproven = (bundle: Json): void => {
      for (const entry of entries(bundle)) delete entry["inclusionProof"];
    };
    expect(
      refusal(() => judgeProof(edited(unproven), released, trust)),
    ).toMatch(/not a Sigstore bundle/);
    // A v0.1 bundle may carry only the log's promise, which the library accepts.
    const promised = edited((bundle) => {
      unproven(bundle);
      bundle["mediaType"] =
        "application/vnd.dev.sigstore.bundle+json;version=0.1";
    });
    expect(refusal(() => judgeProof(promised, released, trust))).toBe(
      "it does not prove its entry in a transparency log",
    );
    const unlogged = edited((bundle) => {
      (bundle["verificationMaterial"] as Json)["tlogEntries"] = [];
    });
    expect(refusal(() => judgeProof(unlogged, released, trust))).toBe(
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
      expect(refusal(() => judgeProof(bytes, released, trust))).toMatch(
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
    refusal(() => judgeProof(changed, released, trust));
  });
});

describe("the trust root the host carries", () => {
  it("verifies v0.0.41's proof with no network at all", async () => {
    const blocked = new Error("the network is blocked in this test");
    const block = (): never => {
      throw blocked;
    };
    const connect = vi
      .spyOn(net.Socket.prototype, "connect")
      .mockImplementation(block);
    const lookup = vi.spyOn(dns, "lookup").mockImplementation(block);
    vi.stubGlobal("fetch", block);
    try {
      // The witness: the network is blocked.
      expect(() => net.connect(443, "127.0.0.1")).toThrow(blocked);
      const vouched = judgeProof(
        fixture("v0.0.41.sigstore.json"),
        released,
        shippedTrust(),
      );
      expect(vouched.names(releasedArchive.name, releasedArchive.sha256)).toBe(
        true,
      );
      expect(connect).toHaveBeenCalledTimes(1);
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});
