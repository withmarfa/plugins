import { createHash } from "node:crypto";
import decodeWebp, { init as initWebp } from "@jsquash/webp/decode.js";
import { decode as decodePng, encode as encodePng } from "fast-png";
import type { DecodedPng } from "fast-png";
import encodeJpeg, { init as initJpeg } from "@jsquash/jpeg/encode.js";
import createJpegDecoder from "@jsquash/jpeg/codec/dec/mozjpeg_dec.js";
import jpegJs from "jpeg-js";
import { GifReader } from "omggif";
import {
  fetchPicture,
  readPicture,
  type Picture,
  type PictureOptions,
  type PictureRefusal,
} from "./pictures.js";
import {
  jpegDecoderWasm,
  jpegEncoderWasm,
  webpDecoderWasm,
} from "./codec-wasm.js";

/** The most bytes a thumbnail may hold: what Marfa's `thumbnail` field takes. */
export const maxThumbnailBytes = 16 * 1024;

/** The size a thumbnail aims at. A picture that cannot reach it in a good
 *  size and quality takes the next step down, to the limit above at most. */
export const thumbnailAimBytes = 8 * 1024;

/** The long side, in pixels, of a thumbnail of a larger picture. */
export const thumbnailLongSide = 256;

/** The most pixels a picture may have: 25 million, which covers a 24-megapixel
 *  phone photo. Decoders allocate working memory far beyond the picture's own
 *  size; the kit's README gives the peak measured at this limit. */
export const maxThumbnailPixels = 25_000_000;

/** The most pixels a CMYK or YCCK JPEG may have. `jpeg-js` keeps such a
 *  picture's coefficients in the heap, and one not subsampled at 25 million
 *  pixels needs most of the connector's 512 MB, an error no run can catch. */
export const maxInkJpegPixels = 16_000_000;

/**
 * Why a thumbnail was not made. A code is stable: a connector may keep it.
 *
 * - `not_a_picture`, `svg`, `one_pixel` and `too_large_dimensions`: as for
 *   `fetchPicture`, with the limit above for the last.
 * - `unsupported_type`: HEIC or AVIF, which the kit does not decode.
 * - `undecodable`: the first bytes are a picture's, and the rest cannot be
 *   read: a damaged file, a format feature the decoder lacks, such as an
 *   animated WebP.
 * - `does_not_fit`: no step of quality or size got under the limit, which
 *   only a limit the caller lowered can cause.
 */
export type ThumbnailRefusal =
  | "not_a_picture"
  | "svg"
  | "one_pixel"
  | "too_large_dimensions"
  | "unsupported_type"
  | "undecodable"
  | "does_not_fit";

export interface ThumbnailOptions {
  /** Lowers the limit of 16 KiB; a higher value changes nothing. */
  readonly maxBytes?: number;
}

export interface MadeThumbnail {
  readonly ok: true;
  /** `data:image/jpeg;base64,...` or `data:image/png;base64,...`, as Marfa's
   *  `thumbnail` field takes it. */
  readonly uri: string;
  readonly mime_type: "image/jpeg" | "image/png";
  /** The bytes the data URI carries, at most 16 KiB. */
  readonly byte_length: number;
  readonly width: number;
  readonly height: number;
}

export type Thumbnail =
  MadeThumbnail | { readonly ok: false; readonly reason: ThumbnailRefusal };

class Undecodable extends Error {
  override name = "Undecodable";
}

class TooLarge extends Error {
  override name = "TooLarge";
}

/** A picture's pixels, a row at a time, as 8-bit RGBA with alpha not
 *  multiplied in. Reading by row keeps a decoder's own layout from being
 *  copied whole. */
interface Source {
  readonly width: number;
  readonly height: number;
  /** Row `y`, in `scratch` or in a view of the decoder's own memory. */
  row(y: number, scratch: Uint8Array): Uint8Array | Uint8ClampedArray;
}

function rgbaSource(
  width: number,
  height: number,
  data: Uint8Array | Uint8ClampedArray,
): Source {
  if (data.length < width * height * 4) throw new Undecodable("short data");
  return {
    width,
    height,
    row: (y) => data.subarray(y * width * 4, (y + 1) * width * 4),
  };
}

// ---- JPEG ----

/** What a picture codec hands back, 8-bit RGBA. The codecs' own types name
 *  the browser's `ImageData`, which this project's types do not have. */
interface Image {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** The picture exactly, as the buffer a codec copies into its own memory:
 *  the picture's own buffer when it is all of it. */
function exact(bytes: Uint8Array): ArrayBuffer {
  return (
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        )
  ) as ArrayBuffer;
}

/**
 * What the codecs build a picture's pixels into. Node has no `ImageData`, and
 * a codec that finds none defines its own inside its own scope, where a
 * global then holds that codec's first copy, WebAssembly memory and all,
 * for good. The class is defined here, outside every codec, before one
 * starts.
 */
function provideImageData(): void {
  const scope = globalThis as { ImageData?: unknown };
  scope.ImageData ??= class ImageData {
    constructor(
      readonly data: Uint8ClampedArray,
      readonly width: number,
      readonly height: number,
    ) {}
  };
}

interface JpegDecoder {
  decode(data: ArrayBuffer, preserveOrientation: boolean): Image | null;
}

type JpegDecoderFactory = (options: {
  noInitialRun: boolean;
  print: () => void;
  printErr: (message: string) => void;
  wasmBinary: ArrayBuffer;
}) => Promise<JpegDecoder>;

let jpegDecoderWasmBytes: ArrayBuffer | undefined;

/**
 * What libjpeg warns of that loses nothing of the picture: bytes between
 * segments, which it skips, and a header it does not know. Every other
 * warning means data was lost or filled in, grey where the decoder could not
 * read, and a thumbnail of that is worse than none.
 */
const harmlessJpegWarning =
  /^(?:Corrupt JPEG data: \d+ extraneous bytes before marker 0x[0-9a-f]{2}|Warning: unknown JFIF revision number \d+\.\d+|Corrupt JPEG data: bad ICC marker)$/;

/**
 * The picture as the JPEG decoder reads it. Each picture gets a decoder of
 * its own, so that what it holds, a large part of a gigabyte for a large
 * picture, goes with it and a failed read leaves nothing behind. The decoder
 * repairs a damaged file as it reads and tells so only in a warning, which
 * refuses the picture unless it is harmless.
 */
async function decodeJpeg(bytes: Uint8Array): Promise<Image> {
  provideImageData();
  jpegDecoderWasmBytes ??= jpegDecoderWasm();
  const messages: string[] = [];
  const decoder = await (createJpegDecoder as unknown as JpegDecoderFactory)({
    noInitialRun: true,
    print: () => undefined,
    printErr: (message) => messages.push(message),
    wasmBinary: jpegDecoderWasmBytes,
  });
  // The decoder can turn a picture upright itself; the thumbnail, far
  // smaller, is turned instead.
  const image = decoder.decode(exact(bytes), false);
  const harmful = messages.find(
    (message) => !harmlessJpegWarning.test(message),
  );
  if (image === null || harmful !== undefined) {
    throw new Undecodable(harmful ?? "no picture");
  }
  return image;
}

/** How many components the frame of a JPEG names, or 0 where none is found. */
function jpegComponents(bytes: Uint8Array): number {
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1] ?? 0;
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    const sof =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (sof) return bytes[at + 9] ?? 0;
    at += 2 + (((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0));
  }
  return 0;
}

/**
 * A CMYK or YCCK JPEG, which mozjpeg as built cannot turn into RGB, read by
 * `jpeg-js` instead: it turns the inks of an Adobe file into RGB and refuses
 * four components with no Adobe marker, whose meaning it cannot know. Its
 * strict mode refuses a damaged file rather than repair it.
 */
function inkJpegSource(bytes: Uint8Array): Source {
  const { width, height, data } = jpegJs.decode(bytes, {
    useTArray: true,
    formatAsRGBA: false,
    tolerantDecoding: false,
    maxResolutionInMP: maxThumbnailPixels / 1_000_000,
    maxMemoryUsageInMB: 768,
  });
  if (data.length < width * height * 3) throw new Undecodable("short data");
  return {
    width,
    height,
    row(y, scratch) {
      const from = y * width * 3;
      for (let x = 0; x < width; x += 1) {
        const at = from + x * 3;
        const out = x * 4;
        scratch[out] = data[at] ?? 0;
        scratch[out + 1] = data[at + 1] ?? 0;
        scratch[out + 2] = data[at + 2] ?? 0;
        scratch[out + 3] = 255;
      }
      return scratch;
    },
  };
}

async function jpegSource(bytes: Uint8Array): Promise<Source> {
  if (jpegComponents(bytes) === 4) {
    const found = readPicture(bytes);
    if (
      typeof found !== "string" &&
      found.width * found.height > maxInkJpegPixels
    ) {
      throw new TooLarge();
    }
    return inkJpegSource(bytes);
  }
  const { width, height, data } = await decodeJpeg(bytes);
  return rgbaSource(width, height, data);
}

/** The orientation (1 to 8) an Exif block in a JPEG names, or 1. */
function jpegOrientation(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1] ?? 0;
    // Stop at the entropy-coded data, and at markers that carry no length.
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    const length = view.getUint16(at + 2);
    if (length < 2) break;
    if (marker === 0xe1 && at + 10 <= bytes.length) {
      const exif = String.fromCharCode(...bytes.subarray(at + 4, at + 10));
      if (exif === "Exif\0\0") {
        return exifOrientation(
          new DataView(
            bytes.buffer,
            bytes.byteOffset + at + 10,
            Math.max(0, Math.min(length - 8, bytes.length - at - 10)),
          ),
        );
      }
    }
    at += 2 + length;
  }
  return 1;
}

/** Tag 0x0112 of the first image directory of a TIFF structure. */
function exifOrientation(tiff: DataView): number {
  if (tiff.byteLength < 14) return 1;
  const little = tiff.getUint16(0) === 0x4949;
  if (!little && tiff.getUint16(0) !== 0x4d4d) return 1;
  if (tiff.getUint16(2, little) !== 42) return 1;
  const directory = tiff.getUint32(4, little);
  if (directory + 2 > tiff.byteLength) return 1;
  const entries = tiff.getUint16(directory, little);
  for (let entry = 0; entry < entries; entry += 1) {
    const at = directory + 2 + entry * 12;
    if (at + 12 > tiff.byteLength) break;
    if (tiff.getUint16(at, little) === 0x0112) {
      const value = tiff.getUint16(at + 8, little);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

// ---- PNG ----

const bitScale = (depth: number): Uint8Array => {
  const top = (1 << depth) - 1;
  return Uint8Array.from({ length: top + 1 }, (_, value) =>
    Math.round((value * 255) / top),
  );
};

function pngSource(bytes: Uint8Array): Source {
  const png: DecodedPng = decodePng(bytes);
  const { width, height, depth, channels, data, palette } = png;
  const trns = png.transparency;
  const perRow = Math.ceil((width * channels * depth) / 8);
  const scale = depth < 8 ? bitScale(depth) : undefined;
  const colors = new Uint8Array(256 * 4);
  if (palette !== undefined) {
    palette.forEach((entry, index) => {
      if (index > 255) return;
      colors.set(
        [entry[0] ?? 0, entry[1] ?? 0, entry[2] ?? 0, entry[3] ?? 255],
        index * 4,
      );
    });
  }
  if (palette !== undefined && channels !== 1) throw new Undecodable("palette");
  const expected = depth < 8 ? perRow * height : width * height * channels;
  if (data.length < expected) throw new Undecodable("short data");
  if (channels === 4 && depth === 8) {
    return rgbaSource(width, height, data as Uint8Array);
  }
  /** The sample `i` of row `y`, as the file holds it. */
  const raw =
    depth === 8 || depth === 16
      ? (y: number, i: number): number => data[y * width * channels + i] ?? 0
      : (y: number, i: number): number => {
          const bit = i * depth;
          const byte = data[y * perRow + (bit >> 3)] ?? 0;
          return (byte >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
        };
  /** The 8-bit value of a raw sample of a picture that is not indexed. */
  const eight = (value: number): number =>
    depth === 16 ? value >> 8 : (scale?.[value] ?? value);
  return {
    width,
    height,
    row(y, scratch) {
      for (let x = 0; x < width; x += 1) {
        const out = x * 4;
        if (palette !== undefined) {
          const at = raw(y, x) * 4;
          scratch[out] = colors[at] ?? 0;
          scratch[out + 1] = colors[at + 1] ?? 0;
          scratch[out + 2] = colors[at + 2] ?? 0;
          scratch[out + 3] = colors[at + 3] ?? 255;
        } else if (channels <= 2) {
          const grey = raw(y, x * channels);
          const shade = eight(grey);
          scratch[out] = shade;
          scratch[out + 1] = shade;
          scratch[out + 2] = shade;
          scratch[out + 3] =
            channels === 2
              ? eight(raw(y, x * 2 + 1))
              : trns?.[0] === grey
                ? 0
                : 255;
        } else {
          const red = raw(y, x * channels);
          const green = raw(y, x * channels + 1);
          const blue = raw(y, x * channels + 2);
          scratch[out] = eight(red);
          scratch[out + 1] = eight(green);
          scratch[out + 2] = eight(blue);
          scratch[out + 3] =
            channels === 4
              ? eight(raw(y, x * 4 + 3))
              : trns?.[0] === red && trns[1] === green && trns[2] === blue
                ? 0
                : 255;
        }
      }
      return scratch;
    },
  };
}

// ---- GIF ----

function gifSource(bytes: Uint8Array): Source {
  const reader = new GifReader(bytes);
  if (reader.numFrames() < 1) throw new Undecodable("no frame");
  const { width, height } = reader;
  // The first frame on a clear screen: what it leaves clear stays clear.
  const pixels = new Uint8Array(width * height * 4);
  reader.decodeAndBlitFrameRGBA(0, pixels);
  return rgbaSource(width, height, pixels);
}

// ---- WebP ----

let webpReady: Promise<void> | undefined;

/** Starts the decoder's WebAssembly once; a connector that never meets a WebP
 *  never pays for it. */
function startWebp(): Promise<void> {
  provideImageData();
  webpReady ??= initWebp({ wasmBinary: webpDecoderWasm() });
  return webpReady;
}

const decodeWebpImage = decodeWebp as unknown as (
  buffer: ArrayBuffer,
) => Promise<Image>;

async function webpSource(bytes: Uint8Array): Promise<Source> {
  const image = await decodeWebpImage(exact(bytes));
  return rgbaSource(image.width, image.height, image.data);
}

// ---- Resizing ----

interface Spans {
  /** The first destination cell each source pixel falls in. */
  readonly first: Int32Array;
  /** The share of the source pixel in that cell, and in the next. */
  readonly weight: Float64Array;
  readonly rest: Float64Array;
}

/** Where each of `from` source pixels lands among `to` cells, `to` at most
 *  `from`: a cell's weights over the pixels that meet it add up to 1. */
function spans(from: number, to: number): Spans {
  const first = new Int32Array(from);
  const weight = new Float64Array(from);
  const rest = new Float64Array(from);
  const length = to / from;
  for (let at = 0; at < from; at += 1) {
    const start = at * length;
    const end = start + length;
    const cell = Math.min(Math.floor(start + 1e-9), to - 1);
    first[at] = cell;
    const inFirst = Math.min(end, cell + 1) - start;
    const share = cell === to - 1 ? length : Math.min(inFirst, length);
    weight[at] = share;
    rest[at] = cell === to - 1 ? 0 : length - share;
  }
  return { first, weight, rest };
}

interface Pixels {
  readonly width: number;
  readonly height: number;
  /** 8-bit RGBA, alpha not multiplied in. */
  readonly data: Uint8Array;
}

/** The picture's thumbnail size: its long side `longSide` or less, never
 *  larger than the picture. */
function fit(
  width: number,
  height: number,
  longSide: number,
): [number, number] {
  const scale = Math.min(1, longSide / Math.max(width, height));
  return [
    Math.max(1, Math.round(width * scale)),
    Math.max(1, Math.round(height * scale)),
  ];
}

/**
 * The picture at `toWidth` by `toHeight`, no larger than itself, each new
 * pixel the average of the area it covers, weighted by alpha so that what is
 * clear does not tint what is not.
 */
function resize(source: Source, toWidth: number, toHeight: number): Pixels {
  const { width, height } = source;
  const columns = spans(width, toWidth);
  const lines = spans(height, toHeight);
  const total = new Float64Array(toWidth * toHeight * 4);
  const across = new Float64Array(toWidth * 4);
  const scratch = new Uint8Array(width * 4);
  for (let y = 0; y < height; y += 1) {
    const row = source.row(y, scratch);
    across.fill(0);
    for (let x = 0; x < width; x += 1) {
      const at = x * 4;
      const alpha = row[at + 3] ?? 255;
      const red = (row[at] ?? 0) * alpha;
      const green = (row[at + 1] ?? 0) * alpha;
      const blue = (row[at + 2] ?? 0) * alpha;
      const cell = (columns.first[x] ?? 0) * 4;
      const weight = columns.weight[x] ?? 0;
      across[cell] = (across[cell] ?? 0) + red * weight;
      across[cell + 1] = (across[cell + 1] ?? 0) + green * weight;
      across[cell + 2] = (across[cell + 2] ?? 0) + blue * weight;
      across[cell + 3] = (across[cell + 3] ?? 0) + alpha * weight;
      const rest = columns.rest[x] ?? 0;
      if (rest > 0) {
        across[cell + 4] = (across[cell + 4] ?? 0) + red * rest;
        across[cell + 5] = (across[cell + 5] ?? 0) + green * rest;
        across[cell + 6] = (across[cell + 6] ?? 0) + blue * rest;
        across[cell + 7] = (across[cell + 7] ?? 0) + alpha * rest;
      }
    }
    const line = (lines.first[y] ?? 0) * toWidth * 4;
    const lineWeight = lines.weight[y] ?? 0;
    const lineRest = lines.rest[y] ?? 0;
    for (let at = 0; at < across.length; at += 1) {
      const value = across[at] ?? 0;
      total[line + at] = (total[line + at] ?? 0) + value * lineWeight;
      if (lineRest > 0) {
        const next = line + toWidth * 4 + at;
        total[next] = (total[next] ?? 0) + value * lineRest;
      }
    }
  }
  const data = new Uint8Array(toWidth * toHeight * 4);
  for (let at = 0; at < total.length; at += 4) {
    const alpha = total[at + 3] ?? 0;
    if (alpha <= 0) continue;
    data[at] = Math.round((total[at] ?? 0) / alpha);
    data[at + 1] = Math.round((total[at + 1] ?? 0) / alpha);
    data[at + 2] = Math.round((total[at + 2] ?? 0) / alpha);
    data[at + 3] = Math.round(alpha);
  }
  return { width: toWidth, height: toHeight, data };
}

/** The picture turned upright, from the orientation a camera recorded. */
function upright(pixels: Pixels, orientation: number): Pixels {
  if (orientation === 1) return pixels;
  const { width, height, data } = pixels;
  const swaps = orientation >= 5;
  const [toWidth, toHeight] = swaps ? [height, width] : [width, height];
  const out = new Uint8Array(data.length);
  for (let y = 0; y < toHeight; y += 1) {
    for (let x = 0; x < toWidth; x += 1) {
      const [fromX, fromY] = {
        2: [width - 1 - x, y],
        3: [width - 1 - x, height - 1 - y],
        4: [x, height - 1 - y],
        5: [y, x],
        6: [y, height - 1 - x],
        7: [width - 1 - y, height - 1 - x],
        8: [width - 1 - y, x],
      }[orientation] as [number, number];
      out.set(
        data.subarray(
          (fromY * width + fromX) * 4,
          (fromY * width + fromX) * 4 + 4,
        ),
        (y * toWidth + x) * 4,
      );
    }
  }
  return { width: toWidth, height: toHeight, data: out };
}

// ---- Encoding ----

const jpegQualities = [80, 65, 50, 35];
const jpegSizes = [256, 192, 128, 96, 64];

/** The pixels as JPEG sees them, with what is clear laid on white. */
function flattened(pixels: Pixels): Pixels {
  const data = new Uint8Array(pixels.data.length);
  for (let at = 0; at < data.length; at += 4) {
    const alpha = pixels.data[at + 3] ?? 255;
    for (let channel = 0; channel < 3; channel += 1) {
      data[at + channel] = Math.round(
        ((pixels.data[at + channel] ?? 0) * alpha + 255 * (255 - alpha)) / 255,
      );
    }
    data[at + 3] = 255;
  }
  return { ...pixels, data };
}

let jpegEncoderReady: Promise<void> | undefined;

/** The pixels as a JPEG of `quality`, from the encoder that ships beside the
 *  decoder. It starts its WebAssembly once, and only for a picture that
 *  needs a JPEG. */
async function encodeJpegImage(
  pixels: Pixels,
  quality: number,
): Promise<Uint8Array> {
  jpegEncoderReady ??= initJpeg({ wasmBinary: jpegEncoderWasm() });
  await jpegEncoderReady;
  const image = {
    width: pixels.width,
    height: pixels.height,
    data: new Uint8ClampedArray(
      pixels.data.buffer,
      pixels.data.byteOffset,
      pixels.data.byteLength,
    ),
  };
  return new Uint8Array(
    await (
      encodeJpeg as unknown as (
        image: Image,
        options: { quality: number },
      ) => Promise<ArrayBuffer>
    )(image, { quality }),
  );
}

function made(
  mime_type: MadeThumbnail["mime_type"],
  bytes: Uint8Array,
  pixels: Pixels,
): MadeThumbnail {
  return {
    ok: true,
    uri: `data:${mime_type};base64,${Buffer.from(bytes).toString("base64")}`,
    mime_type,
    byte_length: bytes.length,
    width: pixels.width,
    height: pixels.height,
  };
}

/** The thumbnail of an upright 256-pixel picture: a PNG when something is
 *  clear and the PNG fits, otherwise a JPEG, stepping quality and then size
 *  down until it is under `aim`, or under `cap` when nothing gets to `aim`. */
async function encode(base: Pixels, cap: number): Promise<Thumbnail> {
  const translucent = base.data.some(
    (value, at) => at % 4 === 3 && value < 255,
  );
  if (translucent) {
    const bytes = encodePng(
      { ...base, depth: 8, channels: 4 },
      { zlib: { level: 9 } },
    );
    if (bytes.length <= cap) return made("image/png", bytes, base);
  }
  const opaque = translucent ? flattened(base) : base;
  const aim = Math.min(thumbnailAimBytes, cap);
  const long = Math.max(base.width, base.height);
  let fallback: MadeThumbnail | undefined;
  for (const side of [long, ...jpegSizes.filter((size) => size < long)]) {
    const [width, height] = fit(base.width, base.height, side);
    const step =
      side === long
        ? opaque
        : resize(
            rgbaSource(opaque.width, opaque.height, opaque.data),
            width,
            height,
          );
    for (const quality of jpegQualities) {
      const bytes = await encodeJpegImage(step, quality);
      if (bytes.length <= aim) return made("image/jpeg", bytes, step);
      if (bytes.length <= cap) fallback ??= made("image/jpeg", bytes, step);
    }
  }
  return fallback ?? { ok: false, reason: "does_not_fit" };
}

function lowered(limit: number | undefined): number {
  if (limit === undefined) return maxThumbnailBytes;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError("a thumbnail limit is a positive whole number");
  }
  return Math.min(limit, maxThumbnailBytes);
}

const signatures: Record<string, (bytes: Uint8Array) => boolean> = {
  "image/png": (bytes) =>
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every(
      (byte, at) => bytes[at] === byte,
    ),
  "image/jpeg": (bytes) =>
    bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  "image/webp": (bytes) =>
    new TextDecoder().decode(bytes.subarray(0, 4)) === "RIFF" &&
    new TextDecoder().decode(bytes.subarray(8, 12)) === "WEBP",
};

/** Whether a thumbnail a row holds is one Marfa's `thumbnail` field takes
 *  and the caller's limit allows: a PNG, JPEG or WebP data URI of canonical
 *  base64, with that format's first bytes, of at most `cap` bytes decoded. */
function holdsThumbnail(uri: string, cap: number): boolean {
  const found =
    /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]*={0,2})$/.exec(uri);
  const mime = found?.[1];
  const text = found?.[2];
  if (mime === undefined || text === undefined || text.length === 0)
    return false;
  // Four characters hold at most three bytes: refuse before decoding.
  if ((text.length / 4) * 3 > cap + 2) return false;
  const bytes = Buffer.from(text, "base64");
  return (
    bytes.length <= cap &&
    bytes.toString("base64") === text &&
    signatures[mime]?.(bytes) === true
  );
}

/**
 * Makes a small picture from a bigger one: a data URI that Marfa's
 * `thumbnail` field takes, of at most 16 KiB. It reads JPEG, PNG, GIF (the
 * first frame) and WebP, turns a JPEG upright from its Exif orientation,
 * scales the picture to about 256 pixels on its long side by averaging, and
 * encodes a PNG for a picture with something clear in it when that fits,
 * otherwise a JPEG, aiming at 8 KiB and stepping quality, then size, down
 * until it fits.
 *
 * It returns why it made nothing, and throws only for a limit that is not a
 * positive whole number. It reads no file and starts no process or worker.
 * A picture at the pixel limit takes several hundred megabytes of resident
 * memory to decode; the kit's README gives the peaks.
 */
export async function makeThumbnail(
  bytes: Uint8Array,
  options: ThumbnailOptions = {},
): Promise<Thumbnail> {
  const cap = lowered(options.maxBytes);
  const found = readPicture(bytes);
  if (typeof found === "string") {
    return { ok: false, reason: found };
  }
  if (found.type === "image/avif" || found.type === "image/heic") {
    return { ok: false, reason: "unsupported_type" };
  }
  if (found.width <= 1 || found.height <= 1) {
    return { ok: false, reason: "one_pixel" };
  }
  if (found.width * found.height > maxThumbnailPixels) {
    return { ok: false, reason: "too_large_dimensions" };
  }
  const pixels = await reduced(bytes, found.type);
  if (typeof pixels === "string") return { ok: false, reason: pixels };
  return await encode(pixels, cap);
}

/**
 * The upright picture at thumbnail size, or why it could not be read. The
 * decoded picture, many times larger, lives only inside this function, so
 * it is free to go before anything is encoded.
 */
async function reduced(
  bytes: Uint8Array,
  type: "image/jpeg" | "image/png" | "image/gif" | "image/webp",
): Promise<Pixels | "undecodable" | "too_large_dimensions"> {
  if (type === "image/webp") await startWebp();
  let source: Source;
  try {
    source = await {
      "image/jpeg": jpegSource,
      "image/png": pngSource,
      "image/gif": gifSource,
      "image/webp": webpSource,
    }[type](bytes);
  } catch (error) {
    return error instanceof TooLarge ? "too_large_dimensions" : "undecodable";
  }
  if (source.width * source.height > maxThumbnailPixels) {
    return "too_large_dimensions";
  }
  const [width, height] = fit(source.width, source.height, thumbnailLongSide);
  const orientation = type === "image/jpeg" ? jpegOrientation(bytes) : 1;
  return upright(resize(source, width, height), orientation);
}

// ---- A thumbnail that is made again only when the address changes ----

/** Changes when a key made by `thumbnailKey` must be made again, because how
 *  thumbnails are made has. */
const thumbnailVersion = 1;

/**
 * The key a connector keeps for a row's thumbnail: the same for the same
 * address, and different for another. A vendor changes a picture's address,
 * or its query, when the picture changes, so a connector that keeps the key
 * makes a new thumbnail only then.
 */
export function thumbnailKey(address: string): string {
  return `thumb${String(thumbnailVersion)}:${createHash("sha256")
    .update(address)
    .digest("hex")
    .slice(0, 16)}`;
}

// A thumbnail carries the key of the address it was made from, so whether a
// row's thumbnail is the picture at the row's address is read from the
// thumbnail itself: in a JPEG a comment right after the start, and in a PNG a
// text chunk right after the header. Pictures show the same with them.

const stampWord = "marfa";
const stampPattern = /^thumb\d+:[0-9a-f]{16}$/;
/** The bytes a stamp adds at most: a PNG's text chunk of a key. */
const stampBytes = 12 + stampWord.length + 1 + thumbnailKey("").length;
const pngHeaderEnd = 8 + 25;

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = (crcTable[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function stamped(
  mime: MadeThumbnail["mime_type"],
  bytes: Uint8Array,
  key: string,
): Uint8Array {
  const text = new TextEncoder().encode(key);
  if (mime === "image/jpeg") {
    const segment = new Uint8Array(4 + text.length);
    segment.set([0xff, 0xfe, 0, 2 + text.length]);
    segment.set(text, 4);
    return Buffer.concat([bytes.subarray(0, 2), segment, bytes.subarray(2)]);
  }
  const data = Buffer.concat([
    new TextEncoder().encode(`tEXt${stampWord}\0`),
    text,
  ]);
  const chunk = Buffer.alloc(8 + data.length);
  chunk.writeUInt32BE(data.length - 4, 0);
  data.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(data), 4 + data.length);
  return Buffer.concat([
    bytes.subarray(0, pngHeaderEnd),
    chunk,
    bytes.subarray(pngHeaderEnd),
  ]);
}

/**
 * The key of the address a thumbnail was made from, as `thumbnailKey` gives
 * it, when `thumbnailFromAddress` made it; otherwise nothing.
 */
export function thumbnailMadeFrom(uri: string): string | undefined {
  const found = /^data:image\/(png|jpeg);base64,/.exec(uri);
  if (found === null) return undefined;
  // Only the first bytes are read: the stamp sits at a fixed place.
  const lead = Buffer.from(
    uri.slice(
      found[0].length,
      found[0].length + 4 * Math.ceil((pngHeaderEnd + stampBytes) / 3),
    ),
    "base64",
  );
  let text: string | undefined;
  if (found[1] === "jpeg") {
    if (lead[2] === 0xff && lead[3] === 0xfe && lead.length >= 6) {
      const length = lead.readUInt16BE(4) - 2;
      text = lead.subarray(6, 6 + length).toString("latin1");
    }
  } else if (lead.length >= pngHeaderEnd + 8) {
    const length = lead.readUInt32BE(pngHeaderEnd);
    const body = lead.subarray(pngHeaderEnd + 4, pngHeaderEnd + 8 + length);
    const head = `tEXt${stampWord}\0`;
    if (body.subarray(0, head.length).toString("latin1") === head)
      text = body.subarray(head.length).toString("latin1");
  }
  return text !== undefined && stampPattern.test(text) ? text : undefined;
}

export interface ThumbnailFromAddressOptions extends ThumbnailOptions {
  /** Limits of the picture's fetch: the signal, the time and the size. */
  readonly picture?: PictureOptions;
  /** The thumbnail the row holds now. When it was made from this address
   *  and Marfa takes it within `maxBytes`, nothing is fetched and it is the
   *  result; anything else is made again. */
  readonly since?: string | undefined;
}

export type ThumbnailFromAddress =
  | {
      readonly ok: true;
      /** The address has not changed: `uri` is the one kept. */
      readonly changed: false;
      readonly key: string;
      readonly uri: string;
    }
  | (MadeThumbnail & {
      readonly changed: true;
      /** To keep with the thumbnail, from the address asked for. */
      readonly key: string;
      /** Where the picture was, after redirects. */
      readonly url: string;
    })
  | {
      readonly ok: false;
      readonly reason: PictureRefusal | ThumbnailRefusal;
      /** The HTTP status of the answer, as for `fetchPicture`. */
      readonly status?: number;
    };

/** A step that fetches with `fetch` and makes the thumbnail; exported for
 *  tests, which supply their own `fetch`. A connector uses
 *  `thumbnailFromAddress`. */
export function thumbnailFetcher(
  fetch: (address: string, options?: PictureOptions) => Promise<Picture>,
): (
  address: string,
  options?: ThumbnailFromAddressOptions,
) => Promise<ThumbnailFromAddress> {
  return async (address, options = {}) => {
    const key = thumbnailKey(address);
    const kept = options.since;
    const cap = lowered(options.maxBytes);
    if (
      kept !== undefined &&
      thumbnailMadeFrom(kept) === key &&
      holdsThumbnail(kept, cap)
    ) {
      return { ok: true, changed: false, key, uri: kept };
    }
    const picture = await fetch(address, options.picture);
    if (!picture.ok) {
      return {
        ok: false,
        reason: picture.reason,
        ...(picture.status !== undefined && { status: picture.status }),
      };
    }
    if (cap <= stampBytes) return { ok: false, reason: "does_not_fit" };
    const thumbnail = await makeThumbnail(picture.bytes, {
      maxBytes: cap - stampBytes,
    });
    if (!thumbnail.ok) return thumbnail;
    const bytes = stamped(
      thumbnail.mime_type,
      Buffer.from(
        thumbnail.uri.slice(thumbnail.uri.indexOf(",") + 1),
        "base64",
      ),
      key,
    );
    return {
      ...thumbnail,
      uri: `data:${thumbnail.mime_type};base64,${Buffer.from(bytes).toString("base64")}`,
      byte_length: bytes.length,
      changed: true,
      key,
      url: picture.url,
    };
  };
}

/**
 * Fetches a picture from a web address, as `fetchPicture` does, and makes its
 * thumbnail in one step, carrying the key of the address. It gives
 * `fetchPicture`'s refusals and `makeThumbnail`'s, and throws as they do.
 * With `since` set to the thumbnail the row holds, it fetches nothing when
 * that thumbnail was made from this address and fits the limit.
 */
export const thumbnailFromAddress = thumbnailFetcher(fetchPicture);

/** How long a refusal for the host's answer about a picture is kept. */
export const thumbnailRetryAfterMs = 7 * 24 * 60 * 60 * 1000;

/** How long a row whose picture failed in a way that may pass waits before
 *  it is asked again, so a few rows that keep failing do not use up each
 *  run's turns and hold back the rows behind them. */
export const thumbnailFailureRetryMs = 30 * 60 * 1000;

/** The most refusals a connector keeps, the oldest going first. */
export const maxThumbnailRefusals = 1024;

/** A refusal a connector keeps for a row, by the row's key. */
export interface ThumbnailRefusalKept {
  /** The key of the address that was refused: another address is tried. */
  readonly key: string;
  /** When the refusal ends, as an ISO date; without it, when the address
   *  changes. */
  readonly until?: string;
  /** When the refusal was kept, as an ISO date, which orders the oldest to
   *  go first at the cap. One without it goes first. */
  readonly at?: string;
}

/** The refusals a connector keeps in its state, by its key for each row. */
export type ThumbnailRefusals = Record<string, ThumbnailRefusalKept>;

const sameAddress = new Set([
  "invalid_address",
  "not_https",
  "tracker",
  "svg",
  "unsupported_type",
  "too_large_dimensions",
  "undecodable",
  "not_a_picture",
  "one_pixel",
  "does_not_fit",
]);

const sameForAWhile = new Set([
  "private_address",
  "too_many_redirects",
  "too_large",
]);

/**
 * How long a refusal holds for the same address: `"address"` until it
 * changes, `"later"` for `thumbnailRetryAfterMs`, and `"soon"` for a failure
 * that may pass, such as a timeout, 408, 425, 429 or any 5xx, which is asked
 * again after `thumbnailFailureRetryMs`.
 */
export function thumbnailRefusalHolds(
  reason: PictureRefusal | ThumbnailRefusal,
  status?: number,
): "address" | "later" | "soon" {
  if (sameAddress.has(reason)) return "address";
  if (sameForAWhile.has(reason)) return "later";
  if (
    reason === "bad_status" &&
    status !== undefined &&
    status !== 408 &&
    status !== 425 &&
    status !== 429 &&
    status < 500
  )
    return "later";
  return "soon";
}

/** Whether the refusals hold one for this row and address now. */
export function thumbnailRefused(
  id: string,
  address: string,
  refusals: ThumbnailRefusals,
  now: () => number = Date.now,
): boolean {
  const kept = refusals[id];
  return (
    kept?.key === thumbnailKey(address) &&
    (kept.until === undefined || Date.parse(kept.until) > now())
  );
}

/**
 * The thumbnail a row holds, when it was made from `address` and Marfa takes
 * it: the thumbnail to put in an entry of the row, since a write that leaves
 * `thumbnail` out clears it. Nothing when it was made from another address,
 * carries none, or the row holds none.
 */
export function heldThumbnail(
  address: string,
  thumbnail: string | undefined,
): string | undefined {
  return thumbnail !== undefined &&
    thumbnailMadeFrom(thumbnail) === thumbnailKey(address) &&
    holdsThumbnail(thumbnail, maxThumbnailBytes)
    ? thumbnail
    : undefined;
}

/**
 * The entry with the thumbnail its row holds, only while the entry's
 * `image_url` is the address it was made from. Any other entry is as it was,
 * and the write clears the thumbnail for the next pass to make anew.
 */
export function withHeldThumbnail<
  T extends { properties: Record<string, unknown> },
>(entry: T, thumbnail: string | undefined): T {
  const address = entry.properties["image_url"];
  const uri =
    typeof address === "string" ? heldThumbnail(address, thumbnail) : undefined;
  return uri === undefined
    ? entry
    : { ...entry, properties: { ...entry.properties, thumbnail: uri } };
}

export interface RowThumbnailOptions {
  /** The thumbnail the row holds now. */
  readonly thumbnail?: string | undefined;
  /** What the connector kept: read, and changed by what this call learns of
   *  the row. */
  readonly refusals: ThumbnailRefusals;
  /** The fetch's limits and signal. */
  readonly picture?: PictureOptions;
  /** The clock a refusal's end is read by; for tests. */
  readonly now?: () => number;
  /** The thumbnail step; for tests. */
  readonly make?: typeof thumbnailFromAddress;
}

export type RowThumbnail =
  /** `uri` is what the row holds, or what was made of the address. */
  | { readonly state: "held" | "made"; readonly uri: string }
  /** A refusal is kept for the address, from before or made now. */
  | { readonly state: "refused" }
  /** The picture could not be had, and may be later: the row waits
   *  `thumbnailFailureRetryMs`, and then it is asked again. */
  | {
      readonly state: "failed";
      readonly reason: PictureRefusal | ThumbnailRefusal;
      readonly status?: number;
    };

/**
 * The thumbnail of one row's image, as the kit asks a connector to keep it: a
 * thumbnail is made only when the row's was made from another address, and a
 * refusal that will come again is remembered, so it is not fetched every run.
 * A failure that may pass is remembered for a short while too, so rows that
 * keep failing do not use up every run. What is kept stays within
 * `maxThumbnailRefusals`, the oldest going first.
 *
 * `id` is the connector's key for the row. The result is `held` when the row's
 * own thumbnail stands, `made` for a new one, `refused` when `refusals` keeps
 * the address's refusal or wait, or one is kept now
 * (`thumbnailRefusalHolds`), and `failed` for a failure that may pass, which
 * is kept for `thumbnailFailureRetryMs`. The `refusals` object is changed in
 * place; a made thumbnail clears the row's refusal.
 *
 * Throws only when the `picture` signal aborts.
 */
export async function rowThumbnail(
  id: string,
  address: string,
  options: RowThumbnailOptions,
): Promise<RowThumbnail> {
  const now = options.now ?? Date.now;
  const { thumbnail, refusals } = options;
  if (thumbnailRefused(id, address, refusals, now)) return { state: "refused" };
  const make = options.make ?? thumbnailFromAddress;
  const got = await make(address, {
    ...(options.picture !== undefined && { picture: options.picture }),
    ...(thumbnail !== undefined && { since: thumbnail }),
  });
  if (got.ok) {
    Reflect.deleteProperty(refusals, id);
    return { state: got.changed ? "made" : "held", uri: got.uri };
  }
  const holds = thumbnailRefusalHolds(got.reason, got.status);
  const wait =
    holds === "later"
      ? thumbnailRetryAfterMs
      : holds === "soon"
        ? thumbnailFailureRetryMs
        : undefined;
  Reflect.deleteProperty(refusals, id);
  refusals[id] = {
    key: thumbnailKey(address),
    ...(wait !== undefined && {
      until: new Date(now() + wait).toISOString(),
    }),
    at: new Date(now()).toISOString(),
  };
  capRefusals(refusals, id);
  if (holds === "soon")
    return {
      state: "failed",
      reason: got.reason,
      ...(got.status !== undefined && { status: got.status }),
    };
  return { state: "refused" };
}

/**
 * The order a connector gives its rows their turns in: every key once, in the
 * order of the keys, from the first one after `cursor` round to the last one
 * up to it. A connector with more rows to try than it has turns for keeps the
 * last key it tried as `cursor` and passes it back the next run, so each run
 * carries on where the last stopped and every row has its turn within a few
 * runs, however many rows come before it and whatever the record of refusals
 * has dropped. `cursor` is a key of a row that may have gone, and anything
 * else is no cursor: the turns start at the first key.
 */
export function thumbnailTurns(
  ids: Iterable<string>,
  cursor?: unknown,
): string[] {
  const sorted = [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (typeof cursor !== "string") return sorted;
  let low = 0;
  let high = sorted.length;
  // The first key after the cursor, by bisection.
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((sorted[middle] ?? "") <= cursor) low = middle + 1;
    else high = middle;
  }
  return [...sorted.slice(low), ...sorted.slice(0, low)];
}

/** Drops the oldest refusals past `maxThumbnailRefusals`, never `spare`. */
function capRefusals(refusals: ThumbnailRefusals, spare?: string): void {
  const ids = Object.keys(refusals);
  if (ids.length <= maxThumbnailRefusals) return;
  const age = (id: string): number => Date.parse(refusals[id]?.at ?? "") || 0;
  const oldest = ids
    .filter((id) => id !== spare)
    .sort((a, b) => age(a) - age(b))
    .slice(0, ids.length - maxThumbnailRefusals);
  for (const id of oldest) Reflect.deleteProperty(refusals, id);
}

/** Drops the refusals of rows not in `keep`, so what a connector keeps
 *  follows the rows it holds, and those past `maxThumbnailRefusals`, the
 *  oldest first. */
export function forgetRefusals(
  refusals: ThumbnailRefusals,
  keep: ReadonlySet<string>,
): void {
  for (const id of Object.keys(refusals))
    if (!keep.has(id)) Reflect.deleteProperty(refusals, id);
  capRefusals(refusals);
}
