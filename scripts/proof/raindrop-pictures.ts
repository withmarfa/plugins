import type { Picture, PictureOptions } from "@withmarfa/connector/pictures";
import { readPicture } from "@withmarfa/connector/pictures";

/**
 * A picture fetcher that reads over plain http, for a cover on the stand-in:
 * the kit's own refuses an address that is not https, as it should. It
 * answers as that one does: refusals as values, and `timed_out` when the
 * host does not answer in `timeoutMs`.
 */
export function stubPictures(
  timeoutMs = 1500,
): (address: string, options?: PictureOptions) => Promise<Picture> {
  return async (address, options) => {
    if (!address.startsWith("http://127.0.0.1:")) {
      return {
        ok: false,
        reason: address.startsWith("http:") ? "not_https" : "fetch_failed",
      };
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetch(address, {
        signal:
          options?.signal === undefined
            ? timeout
            : AbortSignal.any([options.signal, timeout]),
      });
      if (response.status !== 200) {
        return { ok: false, reason: "bad_status", status: response.status };
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      const found = readPicture(bytes);
      if (typeof found === "string") return { ok: false, reason: found };
      if (found.width <= 1 || found.height <= 1) {
        return { ok: false, reason: "one_pixel" };
      }
      return {
        ok: true,
        bytes,
        mime_type: found.type,
        width: found.width,
        height: found.height,
        url: address,
      };
    } catch {
      if (options?.signal?.aborted === true) throw options.signal.reason;
      return {
        ok: false,
        reason: timeout.aborted ? "timed_out" : "fetch_failed",
      };
    }
  };
}
