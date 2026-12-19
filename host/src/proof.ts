import { bundleFromJSON, type Bundle } from "@sigstore/bundle";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import seeds from "@sigstore/tuf/seeds.json" with { type: "json" };
import {
  PolicyError,
  toSignedEntity,
  toTrustMaterial,
  Verifier,
  type TrustMaterial,
} from "@sigstore/verify";

// Defined by the release build (`bundleHost`) from the release run; absent in a copy built outside a release.
declare const MARFA_PLUGINS_REPOSITORY_ID: string | undefined;
declare const MARFA_PLUGINS_OWNER_ID: string | undefined;

export const proofName = "attestation.sigstore.json";

export const maxProofBytes = 1024 * 1024;

const issuer = "https://token.actions.githubusercontent.com";
const workflow = ".github/workflows/release.yml";
const statementType = "https://in-toto.io/Statement/v1";
const predicateType = "https://slsa.dev/provenance/v1";
const mostReason = 400;

// GitHub's numbers for the repository and its owner, which a renamed or recreated repository does not keep.
export interface Publisher {
  repositoryId: string;
  ownerId: string;
}

export function releasePublisher(): Publisher | undefined {
  return typeof MARFA_PLUGINS_REPOSITORY_ID === "string" &&
    typeof MARFA_PLUGINS_OWNER_ID === "string"
    ? {
        repositoryId: MARFA_PLUGINS_REPOSITORY_ID,
        ownerId: MARFA_PLUGINS_OWNER_ID,
      }
    : undefined;
}

export interface Expected {
  repository: string;
  publisher: Publisher;
  version: string;
}

export interface Vouched {
  names(name: string, sha256: string): boolean;
}

export class ProofRefused extends Error {
  override name = "ProofRefused";
}

export interface ReleaseProof {
  vouch(bundle: Buffer, expected: Expected): Vouched;
}

function said(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > mostReason ? `${text.slice(0, mostReason)}...` : text;
}

// Fulcio's certificate extensions: https://github.com/sigstore/fulcio/blob/main/docs/oid-info.md
const fulcio = (last: number): number[] => [1, 3, 6, 1, 4, 1, 57264, 1, last];

function claims(
  expected: Expected,
): { what: string; oid: number[]; value: string }[] {
  const tag = `refs/tags/v${expected.version}`;
  const run = `https://github.com/${expected.repository}/${workflow}@${tag}`;
  return [
    { what: "identity provider", oid: fulcio(8), value: issuer },
    { what: "signing workflow", oid: fulcio(9), value: run },
    { what: "runner", oid: fulcio(11), value: "github-hosted" },
    {
      what: "repository",
      oid: fulcio(12),
      value: `https://github.com/${expected.repository}`,
    },
    { what: "tag", oid: fulcio(14), value: tag },
    {
      what: "repository number",
      oid: fulcio(15),
      value: expected.publisher.repositoryId,
    },
    {
      what: "owner number",
      oid: fulcio(17),
      value: expected.publisher.ownerId,
    },
    { what: "build workflow", oid: fulcio(18), value: run },
    { what: "event", oid: fulcio(20), value: "push" },
  ];
}

interface Statement {
  _type?: unknown;
  predicateType?: unknown;
  subject?: unknown;
}

function subjects(statement: Statement): { name: string; sha256: string }[] {
  if (!Array.isArray(statement.subject)) return [];
  return statement.subject.flatMap((subject: unknown) => {
    const { name, digest } = (subject ?? {}) as {
      name?: unknown;
      digest?: { sha256?: unknown };
    };
    return typeof name === "string" && typeof digest?.sha256 === "string"
      ? [{ name, sha256: digest.sha256 }]
      : [];
  });
}

// Every claim must be present and exact; the identity is compared here, since the library reads a policy's name as a pattern.
export function judgeProof(
  bytes: Buffer,
  expected: Expected,
  trust: TrustMaterial,
): Vouched {
  let bundle: Bundle;
  try {
    bundle = bundleFromJSON(JSON.parse(bytes.toString("utf8")));
  } catch (error) {
    throw new ProofRefused(`it is not a Sigstore bundle (${said(error)})`);
  }
  const logged = bundle.verificationMaterial.tlogEntries;
  // A bundle older than v0.2 needs only a promise of an entry, so the proof of one is asked for here.
  if (
    logged.length === 0 ||
    logged.some((entry) => entry.inclusionProof === undefined)
  )
    throw new ProofRefused("it does not prove its entry in a transparency log");
  if (bundle.content.$case !== "dsseEnvelope")
    throw new ProofRefused("it signs no statement");
  const wanted = claims(expected);
  let identity: string | undefined;
  try {
    const signer = new Verifier(trust).verify(toSignedEntity(bundle), {
      oids: wanted.map((claim) => ({
        oid: { id: claim.oid },
        value: Buffer.from(claim.value),
      })),
    });
    identity = signer.identity?.subjectAlternativeName;
  } catch (error) {
    if (error instanceof PolicyError) {
      const missing = /OID ([\d.]+)/.exec(error.message)?.[1];
      const claim = wanted.find((one) => one.oid.join(".") === missing);
      throw new ProofRefused(
        `its ${claim?.what ?? "certificate"} is not ${claim?.value ?? "the release's"}`,
      );
    }
    throw new ProofRefused(said(error));
  }
  const run = wanted.find((claim) => claim.what === "signing workflow")?.value;
  if (identity !== run)
    throw new ProofRefused(`it was signed as ${String(identity)}`);
  let statement: Statement;
  try {
    statement = JSON.parse(
      bundle.content.dsseEnvelope.payload.toString("utf8"),
    ) as Statement;
  } catch {
    throw new ProofRefused("its statement does not read");
  }
  if (
    statement._type !== statementType ||
    statement.predicateType !== predicateType
  )
    throw new ProofRefused("it is not a record of how a build was made");
  const named = subjects(statement);
  return {
    names: (name, sha256) =>
      named.some((one) => one.name === name && one.sha256 === sha256),
  };
}

const production = "https://tuf-repo-cdn.sigstore.dev";

// Sigstore's production trusted root as the pinned `@sigstore/tuf` ships it, so a check sends nothing anywhere.
export function shippedTrust(): TrustMaterial {
  const target = (
    seeds as Record<string, { targets?: Record<string, string> } | undefined>
  )[production]?.targets?.["trusted_root.json"];
  if (target === undefined)
    throw new ProofRefused("this host carries no Sigstore trusted root");
  try {
    return toTrustMaterial(
      TrustedRoot.fromJSON(
        JSON.parse(Buffer.from(target, "base64").toString("utf8")),
      ),
    );
  } catch (error) {
    throw new ProofRefused(
      `the Sigstore trusted root this host carries does not load (${said(error)})`,
    );
  }
}

export function sigstoreProof(trust: TrustMaterial): ReleaseProof {
  return {
    vouch: (bundle, expected) => judgeProof(bundle, expected, trust),
  };
}
