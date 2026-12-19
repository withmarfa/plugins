import {
  BodyTooLarge,
  FetchRefused,
  FetchTimedOut,
  guardedFetch,
  SandboxRefused,
} from "./fetch.js";
import { RefusedAddress, type PrivateHosts } from "./network.js";
import { isTracker } from "./trackers.js";

export const maxPictureBytes = 25 * 1024 * 1024;

export const maxPictureRedirects = 4;

// A header can claim far more than its bytes hold; a later decoder is not
// handed that.
export const maxPicturePixels = 100_000_000;

export const pictureTimeoutMs = 30_000;

// A product token and where to read about it, as sites ask of a crawler. It
// carries no version: a version exists only as a git tag.
export const pictureUserAgent =
  "MarfaPictures (+https://github.com/withmarfa/plugins)";

export type PictureType =
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp"
  | "image/avif"
  | "image/heic";

/**
 * Why a picture was not fetched. A code is stable: a connector may keep it.
 *
 * - `invalid_address`: not a web address, or one that carries credentials.
 * - `not_https`: the address, or a redirect, is not `https`. An `http` address
 *   with no port is asked for over `https`; one that names a port is refused.
 * - `private_address`: the host is, or resolves to, this machine or a private
 *   network that the connector did not allow, or the operating system refused
 *   the connection to this machine.
 * - `tracker`: the address is a known tracker's counting pixel.
 * - `too_many_redirects`: more than four redirects.
 * - `bad_status`: the answer was not a 200. The refusal carries the answer's
 *   `status`, so that a connector can tell a 404 from a 429 or a 503.
 * - `too_large`: more than 25 MiB, by the declared or the streamed length.
 * - `timed_out`: not complete within 30 seconds.
 * - `fetch_failed`: the connection, the certificate or the transfer failed,
 *   except a refusal or a TLS failure on the first request of an `http`
 *   address asked for over `https`.
 * - `https_unavailable`: an `http` address was asked for over `https`, and that
 *   first request was refused or failed TLS or the certificate. The host may
 *   never serve `https`, so a connector may keep this refusal for longer than a
 *   failure.
 * - `not_a_picture`: the first bytes are none of the types above, or the
 *   picture's size cannot be read from them.
 * - `svg`: the first 2,048 bytes hold an `<svg` tag, so the bytes are an SVG
 *   document or a page with an SVG in it. Neither is fetched.
 * - `one_pixel`: the picture is one pixel wide or high.
 * - `too_large_dimensions`: the picture claims more than 100 million pixels,
 *   whatever its length in bytes.
 */
export type PictureRefusal =
  | "invalid_address"
  | "not_https"
  | "private_address"
  | "tracker"
  | "too_many_redirects"
  | "bad_status"
  | "too_large"
  | "timed_out"
  | "fetch_failed"
  | "https_unavailable"
  | "not_a_picture"
  | "svg"
  | "one_pixel"
  | "too_large_dimensions";

export type Picture =
  | {
      readonly ok: true;
      /** The whole picture, at most 25 MiB. */
      readonly bytes: Uint8Array;
      /** Decided by the first bytes, never by the server's header. */
      readonly mime_type: PictureType;
      readonly width: number;
      readonly height: number;
      readonly url: string;
    }
  | {
      readonly ok: false;
      readonly reason: PictureRefusal;
      /** Set only when `reason` is `bad_status`. */
      readonly status?: number;
    };

export interface PictureOptions {
  /**
   * Hosts the connector's owner allows to resolve to this machine or a private
   * network, from `privateHostSet`. A host named here is allowed for the
   * picture's own address and redirects that stay on it, never once a redirect
   * has left it.
   */
  readonly privateHosts?: PrivateHosts | undefined;
  readonly signal?: AbortSignal;
  /** Lowers the limit of 30 seconds; a higher value changes nothing. */
  readonly timeoutMs?: number;
  /** Lowers the limit of 25 MiB; a higher value changes nothing. */
  readonly maxBytes?: number;
  /**
   * Set when the picture is only made into a thumbnail: the host is not asked
   * for AVIF, whose decoder takes the most memory. A picture that is kept
   * leaves it unset, and a host may still send AVIF either way.
   */
  readonly forThumbnail?: boolean;
}

class Refuse extends Error {
  override name = "Refuse";

  constructor(
    readonly reason: PictureRefusal,
    readonly status?: number,
  ) {
    super(reason);
  }
}

function lower(value: number | undefined, limit: number): number {
  if (value === undefined) return limit;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError("a picture limit is a positive whole number");
  }
  return Math.min(value, limit);
}

function checked(url: URL | null): URL {
  if (url === null) throw new Refuse("invalid_address");
  if (url.protocol !== "https:") throw new Refuse("not_https");
  if (url.username !== "" || url.password !== "") {
    throw new Refuse("invalid_address");
  }
  url.hash = "";
  return url;
}

const ascii = (bytes: Uint8Array, from: number, to: number): string =>
  Buffer.from(bytes.subarray(from, to)).toString("latin1");

const be32 = (bytes: Uint8Array, at: number): number =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).readUInt32BE(
    at,
  );

const avifBrands = new Set(["avif", "avis"]);
const heicBrands = new Set([
  "heic",
  "heix",
  "heim",
  "heis",
  "hevc",
  "hevx",
  "hevm",
  "hevs",
]);

interface Box {
  readonly type: string;
  readonly body: number;
  readonly end: number;
}

// A picture's header holds a few dozen boxes; a body of millions of tiny boxes
// is not one.
const maxBoxes = 4096;

const maxFtypBytes = 256;

function* boxes(bytes: Uint8Array, from: number, to: number): Generator<Box> {
  let at = from;
  for (let count = 0; count < maxBoxes && at + 8 <= to; count += 1) {
    let size = be32(bytes, at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > to) return;
      const high = be32(bytes, at + 8);
      if (high > 0xffff) return;
      size = high * 2 ** 32 + be32(bytes, at + 12);
      header = 16;
    } else if (size === 0) {
      size = to - at;
    }
    if (size < header || at + size > to) return;
    yield {
      type: ascii(bytes, at + 4, at + 8),
      body: at + header,
      end: at + size,
    };
    at += size;
  }
}

const firstBox = (
  bytes: Uint8Array,
  from: number,
  to: number,
  type: string,
): Box | undefined => {
  for (const box of boxes(bytes, from, to)) if (box.type === type) return box;
  return undefined;
};

// The properties sit in `meta`, `iprp`, `ipco`, each an `ispe` box; the largest
// stands for the picture, since a thumbnail or a tile of a grid is smaller.
function isobmffSize(
  bytes: Uint8Array,
): { width: number; height: number } | undefined {
  const meta = firstBox(bytes, 0, bytes.length, "meta");
  if (meta === undefined) return undefined;
  const iprp = firstBox(bytes, meta.body + 4, meta.end, "iprp");
  if (iprp === undefined) return undefined;
  const properties = firstBox(bytes, iprp.body, iprp.end, "ipco");
  if (properties === undefined) return undefined;
  let largest: { width: number; height: number } | undefined;
  for (const box of boxes(bytes, properties.body, properties.end)) {
    if (box.type !== "ispe" || box.end - box.body < 12) continue;
    const width = be32(bytes, box.body + 4);
    const height = be32(bytes, box.body + 8);
    if (
      largest === undefined ||
      width * height > largest.width * largest.height
    ) {
      largest = { width, height };
    }
  }
  return largest;
}

function jpegSize(
  bytes: Uint8Array,
): { width: number; height: number } | undefined {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1];
    if (marker === undefined) return undefined;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return undefined;
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      if (at + 9 > bytes.length) return undefined;
      return {
        height: view.readUInt16BE(at + 5),
        width: view.readUInt16BE(at + 7),
      };
    }
    at += 2 + view.readUInt16BE(at + 2);
  }
  return undefined;
}

function webpSize(
  bytes: Uint8Array,
): { width: number; height: number } | undefined {
  if (bytes.length < 30) return undefined;
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (ascii(bytes, 12, 16)) {
    case "VP8 ":
      if (ascii(bytes, 23, 26) !== "\x9d\x01\x2a") return undefined;
      return {
        width: view.readUInt16LE(26) & 0x3fff,
        height: view.readUInt16LE(28) & 0x3fff,
      };
    case "VP8L": {
      if (bytes[20] !== 0x2f) return undefined;
      const bits = view.readUInt32LE(21);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
      };
    }
    case "VP8X":
      return {
        width: view.readUIntLE(24, 3) + 1,
        height: view.readUIntLE(27, 3) + 1,
      };
    default:
      return undefined;
  }
}

// No decoder runs, so a picture whose size cannot be read from the first bytes
// is refused as `not_a_picture`.
export function readPicture(
  bytes: Uint8Array,
):
  | { type: PictureType; width: number; height: number }
  | "svg"
  | "not_a_picture" {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const head = ascii(bytes, 0, 12);
  let type: PictureType | undefined;
  let size: { width: number; height: number } | undefined;
  if (
    bytes.length >= 24 &&
    head.startsWith("\x89PNG\r\n\x1a\n") &&
    ascii(bytes, 12, 16) === "IHDR"
  ) {
    type = "image/png";
    size = { width: view.readUInt32BE(16), height: view.readUInt32BE(20) };
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    type = "image/jpeg";
    size = jpegSize(bytes);
  } else if (bytes.length >= 10 && /^GIF8[79]a/.test(head)) {
    type = "image/gif";
    size = { width: view.readUInt16LE(6), height: view.readUInt16LE(8) };
  } else if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") {
    type = "image/webp";
    size = webpSize(bytes);
  } else if (head.slice(4, 8) === "ftyp") {
    const length = be32(bytes, 0);
    const brands: string[] = [];
    if (length >= 16 && length <= maxFtypBytes && length <= bytes.length) {
      brands.push(ascii(bytes, 8, 12));
      for (let at = 16; at + 4 <= length; at += 4) {
        brands.push(ascii(bytes, at, at + 4));
      }
    }
    const brand = brands.find(
      (one) => avifBrands.has(one) || heicBrands.has(one),
    );
    if (brand !== undefined) {
      type = avifBrands.has(brand) ? "image/avif" : "image/heic";
      size = isobmffSize(bytes);
    }
  }
  if (type === undefined) {
    // Linear in the bytes read. Both outcomes are refusals, so an HTML page
    // with an inline `<svg` that is labeled `svg` is harmless.
    return /<svg[\s>/]/i.test(ascii(bytes, 0, 2048)) ? "svg" : "not_a_picture";
  }
  if (size === undefined) return "not_a_picture";
  return { type, ...size };
}

// A refused connection, or a failed handshake or certificate check: the host
// is up and does not serve https (Node 26.15, probed against a closed port, a
// plain-text listener and a self-signed one). Anything else says nothing of it.
const certificateCodes = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
  "CERT_SIGNATURE_FAILURE",
  "CERT_CHAIN_TOO_LONG",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "HOSTNAME_MISMATCH",
  "INVALID_CA",
  "INVALID_PURPOSE",
  "PATH_LENGTH_EXCEEDED",
]);
function httpsRefused(code: string | undefined): boolean {
  return (
    code !== undefined &&
    (code === "ECONNREFUSED" ||
      code === "EPROTO" ||
      code.startsWith("ERR_TLS_") ||
      code.startsWith("ERR_SSL_") ||
      certificateCodes.has(code))
  );
}

// A host with both IPv6 and IPv4 addresses fails with an `AggregateError`
// whose own code is the first address's, so each attempt's code counts too.
function httpsRefusedBy(error: unknown): boolean {
  const attempts =
    error instanceof AggregateError ? (error.errors as unknown[]) : [];
  return [error, ...attempts].some((one) =>
    httpsRefused((one as NodeJS.ErrnoException).code),
  );
}

// Exported for tests, which supply a guarded fetch whose transport trusts their
// own server's certificate; a connector uses `fetchPicture`.
export function pictureFetcher(
  fetcher: typeof guardedFetch,
): (address: string, options?: PictureOptions) => Promise<Picture> {
  return async (address, options = {}) => {
    const maxBytes = lower(options.maxBytes, maxPictureBytes);
    const timeoutMs = lower(options.timeoutMs, pictureTimeoutMs);
    const accept = `${options.forThumbnail === true ? "" : "image/avif,"}image/webp,image/png,image/jpeg,image/gif,*/*;q=0.1`;
    let hops = 0;
    try {
      const given = URL.parse(address);
      // Only the address a source gave may be `http`, and only without a port;
      // the parser drops a default `:80`.
      const upgraded = given?.protocol === "http:" && given.port === "";
      if (upgraded) given.protocol = "https:";
      const url = checked(given);
      if (isTracker(url.href)) throw new Refuse("tracker");
      const response = await fetcher(url, {
        // No cookie, authorization or referrer, ever.
        headers: {
          Accept: accept,
          "Accept-Encoding": "identity",
          "User-Agent": pictureUserAgent,
        },
        signal: options.signal,
        privateHosts: options.privateHosts,
        maxBytes,
        timeoutMs,
        maxRedirects: maxPictureRedirects,
        onRedirect: (to) => {
          hops += 1;
          if (isTracker(to.href)) throw new Refuse("tracker");
        },
      }).catch((error: unknown) => {
        if (
          upgraded &&
          hops === 0 &&
          options.signal?.aborted !== true &&
          error instanceof TypeError &&
          httpsRefusedBy(error.cause)
        ) {
          throw new Refuse("https_unavailable");
        }
        throw error;
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Refuse("bad_status", response.status);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      const found = readPicture(bytes);
      if (typeof found === "string") throw new Refuse(found);
      if (found.width <= 1 || found.height <= 1) throw new Refuse("one_pixel");
      if (found.width * found.height > maxPicturePixels) {
        throw new Refuse("too_large_dimensions");
      }
      return {
        ok: true,
        bytes,
        mime_type: found.type,
        width: found.width,
        height: found.height,
        url: response.url,
      };
    } catch (error) {
      if (error instanceof Refuse) {
        return {
          ok: false,
          reason: error.reason,
          ...(error.status !== undefined && { status: error.status }),
        };
      }
      if (options.signal?.aborted === true) throw options.signal.reason;
      return { ok: false, reason: refusalOf(error) };
    }
  };
}

function refusalOf(error: unknown): PictureRefusal {
  if (error instanceof FetchTimedOut) return "timed_out";
  if (error instanceof RefusedAddress || error instanceof SandboxRefused) {
    return "private_address";
  }
  if (error instanceof BodyTooLarge) return "too_large";
  if (error instanceof FetchRefused) {
    if (error.reason === "credentials") return "invalid_address";
    if (error.reason === "too_many_redirects") return "too_many_redirects";
    return "not_https";
  }
  return "fetch_failed";
}

/**
 * Fetches one picture from a web address and returns its bytes and type, or
 * why it was refused; it throws only when `options.signal` aborts, and for a
 * limit that is not a positive whole number.
 *
 * It makes `GET` requests over `https` only, with a fixed `User-Agent` and no
 * credentials, cookies or referrer. Each address it asks, the first and every
 * redirect's, is checked before a connection: a private or local address, a
 * name that resolves to one, and a known tracker's counting pixel are refused.
 *
 * A first address that is `http` with no port is asked for over `https`;
 * `http` with a port, and a redirect to `http`, are refused as `not_https`.
 */
export const fetchPicture = pictureFetcher(guardedFetch);
