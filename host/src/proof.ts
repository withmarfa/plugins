import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { bundleFromJSON, type Bundle } from "@sigstore/bundle";
import { getTrustedRoot } from "@sigstore/tuf";
import {
  PolicyError,
  toSignedEntity,
  toTrustMaterial,
  Verifier,
  type TrustMaterial,
} from "@sigstore/verify";
import { readIfThere, writeWhole } from "./files.js";
import { alive } from "./lock.js";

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

// The proof was read, and it does not hold.
export class ProofRefused extends Error {
  override name = "ProofRefused";
}

// The proof could not be checked now, so it is neither held nor refused.
export class ProofUnchecked extends Error {
  override name = "ProofUnchecked";
}

export type Trust = (
  signal: AbortSignal,
  deadlineMs: number,
) => Promise<TrustMaterial>;

export interface ReleaseProof {
  vouch(
    bundle: Buffer,
    expected: Expected,
    signal: AbortSignal,
    deadlineMs: number,
  ): Promise<Vouched>;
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

export function sigstoreProof(trust: Trust): ReleaseProof {
  return {
    async vouch(bundle, expected, signal, deadlineMs) {
      return judgeProof(bundle, expected, await trust(signal, deadlineMs));
    },
  };
}

function within<T>(
  work: Promise<T>,
  signal: AbortSignal,
  deadlineMs: number,
): Promise<T> {
  // The library takes no signal, so its fetches end on their own deadlines after this stops waiting.
  work.catch(() => undefined);
  return new Promise((done, fail) => {
    const timer = setTimeout(() => {
      finish();
      fail(
        new ProofUnchecked(
          `Sigstore's trust root did not arrive within ${String(deadlineMs / 1000)} seconds`,
        ),
      );
    }, deadlineMs);
    const stop = (): void => {
      finish();
      fail(new ProofUnchecked("the check was stopped"));
    };
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    };
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener("abort", stop);
    work.then(
      (value) => {
        finish();
        done(value);
      },
      (error: unknown) => {
        finish();
        fail(
          new ProofUnchecked(
            `Sigstore's trust root could not be fetched (${said(error)})`,
          ),
        );
      },
    );
  });
}

const checkName = /^\.check-(\d+)-/;

function remove(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // A later check removes it.
  }
}

function readsAsJson(text: string | undefined): boolean {
  if (text === undefined) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// Each check works in a folder of its own and keeps only TUF's root, written whole, so two checks at once or one stopped part way never leave a root that cannot be read.
export function sigstoreTrust(
  root: string,
  options: { mirror?: string } = {},
): Trust {
  return async (signal, deadlineMs) => {
    const cache = join(root, "sigstore");
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    chmodSync(cache, 0o700);
    for (const name of readdirSync(cache)) {
      const pid = Number(checkName.exec(name)?.[1]);
      if (pid > 0 && (pid === process.pid || !alive(pid)))
        remove(join(cache, name));
    }
    const kept = join(cache, "root.json");
    const work = mkdtempSync(join(cache, `.check-${String(process.pid)}-`));
    try {
      const trusted = await within(
        getTrustedRoot({
          cachePath: work,
          ...(options.mirror === undefined
            ? {}
            : { mirrorURL: options.mirror }),
          ...(readsAsJson(readIfThere(kept)) ? { rootPath: kept } : {}),
        }),
        signal,
        deadlineMs,
      );
      for (const name of readdirSync(work)) {
        const fresh = readIfThere(join(work, name, "root.json"));
        if (readsAsJson(fresh) && fresh !== undefined)
          writeWhole(kept, fresh, 0o600);
      }
      try {
        return toTrustMaterial(trusted);
      } catch (error) {
        throw new ProofUnchecked(
          `Sigstore's trust root does not load (${said(error)})`,
        );
      }
    } finally {
      remove(work);
    }
  };
}
