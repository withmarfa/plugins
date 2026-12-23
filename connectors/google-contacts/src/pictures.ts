import type { Entry, RunContext } from "@withmarfa/connector";
import {
  forgetRefusals,
  heldThumbnail,
  rowThumbnail,
  thumbnailRefused,
  thumbnailTurns,
  withHeldThumbnail,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";
import { personType, type Settings } from "./config.js";
import { isJson, text } from "./json.js";
import { textOf, type Session } from "./session.js";

type Context = RunContext<Settings>;

const picturesKey = "pictures";
const atOnce = 4;
// So a first read of a full address book shares its time with the rest.
const picturesPerRun = 500;
// Failures that may pass, in one run, before the rest wait for another.
const mostFailures = 3;

/** Makes a thumbnail of each contact's photo, some each run. */
export class Pictures {
  private readonly waiting = new Map<
    string,
    { readonly address: string; readonly thumbnail: string | undefined }
  >();
  private readonly refusals: ThumbnailRefusals;
  private cursor: string | undefined;
  private readonly left: boolean;

  constructor(
    private readonly context: Context,
    private readonly session: Session,
  ) {
    const kept = context.state.get(picturesKey);
    const from = isJson(kept) ? kept : {};
    this.refusals = {
      ...(isJson(from["refusals"]) && (from["refusals"] as ThumbnailRefusals)),
    };
    this.cursor = text(from, "cursor");
    this.left = from["left"] === true;
  }

  /** The entry with the thumbnail its row holds, where that shows the same photo. */
  add(id: string, entry: Entry, thumbnail: string | undefined): Entry {
    this.waits(id, text(entry.properties, "image_url"), thumbnail);
    return withHeldThumbnail(entry, thumbnail);
  }

  private waits(
    id: string,
    address: string | undefined,
    thumbnail: string | undefined,
  ): void {
    if (
      address === undefined ||
      heldThumbnail(address, thumbnail) !== undefined
    )
      return;
    this.waiting.set(id, { address, thumbnail });
  }

  /** Forgets why a photo got no thumbnail once its contact is gone. */
  keepOnly(ids: ReadonlySet<string>): void {
    forgetRefusals(this.refusals, ids);
  }

  /** A photo with no thumbnail leaves the contact without one, and fails nothing. */
  async make(): Promise<void> {
    try {
      await this.pass();
    } catch (error) {
      if (this.context.signal.aborted) throw error;
      this.context.log.info(
        `thumbnails: not made this run: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async pass(): Promise<void> {
    const { context, refusals, session, waiting } = this;
    if (this.left)
      for (const row of (await context.held(personType)).rows) {
        const id = textOf(row, "contact_id");
        if (id !== undefined && !waiting.has(id))
          this.waits(id, textOf(row, "image_url"), textOf(row, "thumbnail"));
      }
    if (waiting.size === 0 && !this.left) return;
    const turns = thumbnailTurns(waiting.keys(), this.cursor).filter(
      (id) =>
        !thumbnailRefused(
          id,
          waiting.get(id)?.address ?? "",
          refusals,
          session.now,
        ),
    );
    let next = 0;
    let failures = 0;
    let stopped = false;
    const worker = async (): Promise<void> => {
      try {
        while (!stopped && next < picturesPerRun && failures < mostFailures) {
          context.signal.throwIfAborted();
          const id = turns[next];
          const one = waiting.get(id ?? "");
          if (id === undefined || one === undefined) return;
          next += 1;
          this.cursor = id;
          const got = await rowThumbnail(id, one.address, {
            thumbnail: one.thumbnail,
            refusals,
            now: session.now,
            make: session.memory.picture,
            picture: { signal: context.signal },
          });
          if (got.state === "failed") failures += 1;
          else if (got.state !== "refused")
            await context.derive(
              personType,
              [id],
              { thumbnail: got.uri },
              { when: { image_url: one.address } },
            );
        }
      } catch (error) {
        stopped = true;
        throw error;
      }
    };
    // The read ends once the pass returns, and the kit fails a run whose write is still in flight then.
    const workers = await Promise.allSettled(
      Array.from({ length: atOnce }, worker),
    );
    const thrown = workers.find((one) => one.status === "rejected");
    if (thrown !== undefined) throw thrown.reason;
    context.state.setFromRead(picturesKey, {
      refusals,
      ...(this.cursor !== undefined && { cursor: this.cursor }),
      ...(next < turns.length && { left: true }),
    });
  }
}
