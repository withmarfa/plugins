import type {
  CheckpointState,
  SettingsDeclaration,
  RunContext,
} from "@withmarfa/connector";
import {
  fetchPicture,
  type Picture,
  type PictureRefusal,
} from "@withmarfa/connector/pictures";
import {
  contentPlan,
  contentQueue,
  digest,
  type ContentJob,
  type Resource,
} from "./content.js";
import {
  commit,
  document,
  entry,
  fileEvidence,
  heldPictures,
  holds,
  isAccountedContent,
  listPictures,
  retryDelay,
  type Context,
  type PictureListing,
} from "./content-queue.js";
import { readerFileType, readerPictureFields } from "./content-types.js";
import { ReadwiseAuthorizationError, ReadwiseThrottleError } from "./http.js";
import { ProgressNotSaved } from "./held.js";
import { accountOf } from "./mapping.js";
import { mapReaderSource } from "./reader.js";
import type { ReaderReader } from "./reader-client.js";

export const maxPicturesPerRun = 100;
export const maxPictureBytesPerRun = 200 * 1024 * 1024;
// A fetch that has begun may take up to 30 seconds more.
export const maxPicturePassMs = 10 * 60 * 1000;
export const maxPictureAttempts = 3;
export const maxPictureJobs = 256;
export const maxPictureDocumentsPerRun = 25;
export const maxPictureRefusals = 1024;
export const maxPictureRepairs = 5;
const stateKey = "pictures";

// Its time starts at the first fetch, so a listing slowed by Reader's rate limit leaves pictures their time.
export class PictureBudget {
  fetched = 0;
  bytes = 0;
  limit: string | undefined;
  private started: number | undefined;
  constructor(
    private readonly now: () => number = Date.now,
    readonly limits = {
      pictures: maxPicturesPerRun,
      bytes: maxPictureBytesPerRun,
      ms: maxPicturePassMs,
    },
  ) {}
  reached(): string | undefined {
    if (this.limit !== undefined) return this.limit;
    if (this.fetched >= this.limits.pictures)
      this.limit = `${String(this.limits.pictures)} pictures`;
    else if (
      this.started !== undefined &&
      this.now() - this.started >= this.limits.ms
    )
      this.limit = `${String(this.limits.ms / 60_000)} minutes`;
    return this.limit;
  }
  take(): void {
    this.started ??= this.now();
    this.fetched++;
  }
}

// 408, 425, 429 and any 5xx ask a client to wait or retry; any other status is the host's answer about this picture.
export function pictureMayPass(
  reason: PictureRefusal | "upload_failed",
  status?: number,
): boolean {
  if (
    [
      "timed_out",
      "fetch_failed",
      "https_unavailable",
      "upload_failed",
    ].includes(reason)
  )
    return true;
  return (
    reason === "bad_status" &&
    status !== undefined &&
    (status === 408 || status === 425 || status === 429 || status >= 500)
  );
}

interface PictureJob {
  id: string;
  canonical: string;
  type: string;
  attempts?: Record<string, number>;
  // Listed as kept only once Marfa shows the pictures attached.
  saved?: true;
  failures?: number;
  due?: number;
}
interface PictureState {
  on: boolean;
  queue: PictureJob[];
  refused: Record<string, string>;
  // The last canonical key handed to the queue while documents kept before the kind was on, or left when the queue was full, are gone over again.
  backfill?: string;
}
const pictureKeyOf = (address: string): string => digest(address).slice(0, 24);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const emptyState = (): PictureState => ({
  on: false,
  queue: [],
  refused: {},
});

class InvalidPictureState extends Error {
  constructor() {
    super("Reader picture progress is invalid");
  }
}
function pictureState(state: Pick<CheckpointState, "get">): PictureState {
  const value = state.get(stateKey);
  if (value === undefined) return emptyState();
  const invalid = () => new InvalidPictureState();
  if (!isRecord(value)) throw invalid();
  const { on, queue, refused, backfill } = value;
  if (
    typeof on !== "boolean" ||
    !Array.isArray(queue) ||
    queue.length > maxPictureJobs ||
    !isRecord(refused) ||
    (backfill !== undefined && typeof backfill !== "string") ||
    Object.values(refused).some((one) => typeof one !== "string") ||
    queue.some(
      (job: unknown) =>
        !isRecord(job) ||
        ["id", "canonical", "type"].some(
          (field) => typeof job[field] !== "string",
        ) ||
        ["failures", "due"].some(
          (field) =>
            job[field] !== undefined && !Number.isSafeInteger(job[field]),
        ) ||
        (job["saved"] !== undefined && job["saved"] !== true) ||
        (job["attempts"] !== undefined &&
          (!isRecord(job["attempts"]) ||
            Object.values(job["attempts"]).some(
              (one) => !Number.isSafeInteger(one),
            ))),
    )
  )
    throw invalid();
  return value as unknown as PictureState;
}
async function loadPictureState(
  state: CheckpointState,
  log: Pick<RunContext<SettingsDeclaration>["log"], "condition">,
): Promise<PictureState> {
  try {
    return pictureState(state);
  } catch (error) {
    if (!(error instanceof InvalidPictureState)) throw error;
    log.condition(
      "readwise:reader-pictures-invalid",
      "Reader picture progress could not be read; picture work starts again from an empty queue",
    );
    const fresh = emptyState();
    await savePictureState(state, fresh);
    return fresh;
  }
}
async function savePictureState(
  state: Pick<CheckpointState, "checkpoint">,
  value: PictureState,
): Promise<void> {
  value.refused = Object.fromEntries(
    Object.entries(value.refused).slice(-maxPictureRefusals),
  );
  const result = await state.checkpoint(stateKey, value);
  if (!result.committed)
    throw new ProgressNotSaved("Reader picture progress", result.reason);
}

export function pictureListing(
  state: Pick<CheckpointState, "get">,
): PictureListing {
  return {
    refused: (address) => {
      try {
        return pictureState(state).refused[pictureKeyOf(address)];
      } catch (error) {
        if (error instanceof InvalidPictureState) return undefined;
        throw error;
      }
    },
  };
}

export async function admitPictures(
  state: CheckpointState,
  jobs: readonly ContentJob[],
  log: Pick<RunContext<SettingsDeclaration>["log"], "condition">,
): Promise<void> {
  const saved = await loadPictureState(state, log);
  let changed = false;
  for (const job of jobs) {
    if (job.type !== "readwise.source") continue;
    if (saved.queue.some((one) => one.id === job.id)) continue;
    if (saved.queue.length >= maxPictureJobs) {
      saved.backfill = "";
      log.condition(
        "readwise:reader-pictures-backlog",
        "Reader picture work is full; documents kept in Marfa are gone over again for their pictures",
      );
      changed = true;
      break;
    }
    saved.queue.push({ id: job.id, canonical: job.canonical, type: job.type });
    changed = true;
  }
  if (changed) await savePictureState(state, saved);
}

// Records the kind as off, so turning it on again goes over the documents kept meanwhile.
export async function pausePictures(state: CheckpointState): Promise<void> {
  if (state.get(stateKey) === undefined) return;
  let saved: PictureState;
  try {
    saved = pictureState(state);
  } catch (error) {
    if (!(error instanceof InvalidPictureState)) throw error;
    await savePictureState(state, emptyState());
    return;
  }
  if (!saved.on) return;
  await savePictureState(state, { ...emptyState(), refused: saved.refused });
}

type PictureContext = Pick<
  Context,
  "inspect" | "known" | "linked" | "signal" | "log" | "forScope"
> &
  Pick<RunContext<SettingsDeclaration>, "held">;

export async function drainPictures(
  context: PictureContext,
  client: ReaderReader,
  state: CheckpointState,
  options: {
    account: string;
    contentState: Pick<CheckpointState, "get">;
    now?: () => number;
    fetch?: typeof fetchPicture;
    budget?: PictureBudget;
  },
): Promise<void> {
  const now = options.now ?? Date.now;
  const budget = options.budget ?? new PictureBudget(now);
  const saved = await loadPictureState(state, context.log);
  if (!saved.on) {
    saved.on = true;
    saved.backfill = "";
    await savePictureState(state, saved);
  }
  if (saved.backfill !== undefined && saved.queue.length < maxPictureJobs / 2) {
    const prefix = `${options.account}:reader-document:`;
    const after = saved.backfill;
    const { rows } = await context.held("readwise.source", { state: "active" });
    const kept = rows
      .map((row) => ({ row, key: row.properties["canonical_key"] }))
      .filter(
        (one): one is { row: typeof one.row; key: string } =>
          typeof one.key === "string" &&
          one.key.startsWith(prefix) &&
          one.key > after,
      )
      .sort((x, y) => (x.key < y.key ? -1 : 1));
    const room = maxPictureJobs / 2 - saved.queue.length;
    for (const { key } of kept.slice(0, room))
      if (!saved.queue.some((one) => one.canonical === key))
        saved.queue.push({
          id: key.slice(prefix.length),
          canonical: key,
          type: "readwise.source",
        });
    if (kept.length > room) saved.backfill = kept[room - 1]?.key ?? after;
    else delete saved.backfill;
    await savePictureState(state, saved);
  }
  const waiting = new Set(contentQueue(options.contentState).map((j) => j.id));
  let read = 0;
  let left = 0;
  for (const job of [...saved.queue]) {
    if (budget.reached() !== undefined) break;
    if (read >= maxPictureDocumentsPerRun) break;
    if (waiting.has(job.id)) continue;
    if (job.due !== undefined && job.due > now()) continue;
    context.signal.throwIfAborted();
    let next: PictureJob | undefined;
    try {
      const outcome = await picturesOf(context, client, job, saved, budget, {
        account: options.account,
        fetch: options.fetch ?? fetchPicture,
        now,
      });
      if (outcome.read) read++;
      left += outcome.left;
      next = outcome.job;
    } catch (error) {
      if (
        error instanceof ReadwiseThrottleError ||
        error instanceof ReadwiseAuthorizationError
      )
        throw error;
      context.signal.throwIfAborted();
      read++;
      context.log.condition(
        `readwise:pictures:${digest(job.canonical)}`,
        "Reader picture work for a document failed; it is tried again in a later run",
      );
      next = backedOff(job, now);
    }
    saved.queue = saved.queue.filter((one) => one.id !== job.id);
    if (next !== undefined) saved.queue.push(next);
    await savePictureState(state, saved);
  }
  if (budget.limit !== undefined)
    context.log.condition(
      "readwise:reader-pictures-limit",
      `This run reached its limit of ${budget.limit}; ${String(left || saved.queue.length)} Reader pictures or documents are left for the next run`,
    );
}

function backedOff(job: PictureJob, now: () => number): PictureJob {
  const failures = (job.failures ?? 0) + 1;
  return { ...job, failures, due: now() + retryDelay(failures) };
}

async function picturesOf(
  context: PictureContext,
  client: ReaderReader,
  job: PictureJob,
  saved: PictureState,
  budget: PictureBudget,
  options: {
    account: string;
    fetch: typeof fetchPicture;
    now: () => number;
  },
): Promise<{ job: PictureJob | undefined; read: boolean; left: number }> {
  const manifestKey = `${job.canonical}:content:manifest`;
  const existing = await context.inspect(readerFileType.id, {
    links: [manifestKey],
  });
  if (existing.tombstones.length)
    return { job: undefined, read: false, left: 0 };
  const manifest = existing.items[0];
  const revision = manifest?.properties["reader_revision"];
  // Content is preserved first, by either connector.
  if (
    typeof revision !== "string" ||
    !isAccountedContent(manifest, { canonical: job.canonical, revision })
  )
    return { job: backedOff(job, options.now), read: false, left: 0 };
  const target = await context.inspect(job.type, { links: [job.canonical] });
  const parent = target.items[0];
  if (target.tombstones.length || parent?.state === "trashed")
    return { job: undefined, read: false, left: 0 };
  if (target.items.length !== 1 || parent === undefined)
    return { job: backedOff(job, options.now), read: false, left: 0 };
  const row = await document(client, job.id);
  if (row === undefined || ["highlight", "note"].includes(row.category))
    return { job: undefined, read: true, left: 0 };
  const mapped = mapReaderSource(String(accountOf(parent)), row, {
    notes: [],
    sourceId: parent.source_id ?? job.canonical,
    properties: { ...parent.properties },
  });
  const plan = contentPlan(job.canonical, row, mapped.textFiles, {
    pictures: true,
  });
  const evidence = await fileEvidence(context, plan.files, {
    agreements: false,
    pictures: true,
  });
  // The manifest is written again only while every other file it lists is
  // as Marfa holds it now.
  let faithful = true;
  for (const file of plan.files) {
    if (file.kind === "picture") continue;
    const resource = plan.resources.find((one) => one.id === file.id);
    if (resource === undefined) continue;
    if (evidence.purged.has(file.sourceId)) {
      resource.status = "unavailable";
      resource.reason = "file-purged-in-marfa";
      delete resource.fileKey;
    } else if (holds(evidence.rows.get(file.sourceId), file))
      resource.status = "kept";
    else faithful = false;
  }
  const held = await heldPictures(context, job, plan, evidence);
  const refused = (address: string) => saved.refused[pictureKeyOf(address)];
  const open = listPictures(plan, held, { fetching: true, refused });
  let next: PictureJob = {
    id: job.id,
    canonical: job.canonical,
    type: job.type,
  };
  const attempts: Record<string, number> = {};
  let left = 0;
  const repairing =
    held.unattached.size > 0 && (job.failures ?? 0) < maxPictureRepairs;
  if (held.unattached.size > 0 && !repairing)
    context.log.condition(
      `readwise:pictures-repair:${digest(job.canonical)}`,
      `A saved Reader picture still lacks its connection to its document after ${String(maxPictureRepairs)} repairs; it is listed as not kept`,
    );
  if (repairing)
    next = backedOff({ ...next, failures: job.failures ?? 0 }, options.now);
  for (const [key, row] of repairing ? held.unattached : []) {
    const repair = entry(job, key, "picture", revision);
    repair.properties = Object.fromEntries(
      readerPictureFields
        .filter((field) => row.properties[field] !== undefined)
        .map((field) => [field, row.properties[field]]),
    );
    repair.keep = readerPictureFields.filter(
      (field) => row.properties[field] === undefined,
    );
    await commit(context, repair, row.type);
    next.saved = true;
  }
  for (const file of open) {
    const address = file.url ?? "";
    const key = pictureKeyOf(address);
    const resource = plan.resources.find((one) => one.id === file.id);
    if (!resource) throw new Error("Reader picture resource was not planned");
    const tried = job.attempts?.[key];
    if (budget.reached() !== undefined) {
      if (tried !== undefined) attempts[key] = tried;
      left++;
      continue;
    }
    context.signal.throwIfAborted();
    budget.take();
    let got: Picture;
    try {
      got = await options.fetch(address, { signal: context.signal });
    } catch {
      context.signal.throwIfAborted();
      got = { ok: false, reason: "fetch_failed" };
    }
    let failure: PictureRefusal | "upload_failed";
    let status: number | undefined;
    if (!got.ok) {
      failure = got.reason;
      status = got.status;
    } else if (budget.bytes + got.bytes.length > budget.limits.bytes) {
      budget.limit = `${String(budget.limits.bytes / 1024 / 1024)} MiB`;
      if (tried !== undefined) attempts[key] = tried;
      left++;
      continue;
    } else {
      const value = entry(job, file.sourceId, "picture", revision, {
        content_key: file.key,
        source_url: address,
      });
      const { bytes, mime_type } = got;
      value.file = {
        key: file.key,
        load: () => Promise.resolve({ bytes, mime_type }),
      };
      try {
        await commit(context, value);
        budget.bytes += bytes.length;
        next.saved = true;
        continue;
      } catch (error) {
        if (
          error instanceof ReadwiseThrottleError ||
          error instanceof ReadwiseAuthorizationError
        )
          throw error;
        context.signal.throwIfAborted();
        failure = "upload_failed";
      }
    }
    const tries = (tried ?? 0) + 1;
    if (pictureMayPass(failure, status) && tries < maxPictureAttempts) {
      attempts[key] = tries;
      left++;
      continue;
    }
    saved.refused[key] =
      status === undefined ? failure : `${failure}:${String(status)}`;
    resource.status = "unavailable";
    resource.reason = failure;
    if (status !== undefined) resource.httpStatus = status;
  }
  if (Object.keys(attempts).length > 0) next.attempts = attempts;
  if (left > 0 || next.saved) return { job: next, read: true, left };
  if (faithful) await rewrite(context, job, revision, plan.resources);
  return { job: undefined, read: true, left: 0 };
}

// Only while it is still the accounted manifest of that revision, and only when its bytes change.
async function rewrite(
  context: PictureContext,
  job: PictureJob,
  revision: string,
  resources: Resource[],
): Promise<void> {
  const manifestKey = `${job.canonical}:content:manifest`;
  const text = JSON.stringify({ document: job.canonical, revision, resources });
  const current = (
    await context.inspect(readerFileType.id, { links: [manifestKey] })
  ).items[0];
  if (!isAccountedContent(current, { canonical: job.canonical, revision }))
    return;
  if (current?.properties["blob_ref"] === `sha256:${digest(text)}`) return;
  const value = entry(job, manifestKey, "manifest", revision, {
    preservation: "accounted",
  });
  value.file = {
    key: digest(text),
    load: () =>
      Promise.resolve({
        bytes: new TextEncoder().encode(text),
        mime_type: "application/json",
      }),
  };
  await commit(context, value);
}
