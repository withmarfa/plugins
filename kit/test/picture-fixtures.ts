/**
 * Pictures made in memory for the thumbnail tests, with the same codecs the
 * kit decodes with and, for WebP, the encoder that ships beside its decoder.
 * Nothing here is read from the disk but that encoder's WebAssembly.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { GifWriter } from "omggif";
import jpegJs from "jpeg-js";
import { decode as decodePng, encode as encodePng } from "fast-png";
import { thumbnailFetcher } from "../src/thumbnails.js";

export interface Raw {
  readonly width: number;
  readonly height: number;
  /** 8-bit RGBA, row by row. */
  readonly data: Uint8Array;
}

/** A smooth picture with structure: a diagonal gradient, a square and stripes. */
export function scene(width: number, height: number): Raw {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      const inSquare =
        x > width / 4 && x < width / 2 && y > height / 4 && y < height / 2;
      const stripe = Math.floor((x + y) / Math.max(4, width / 32)) % 2 === 0;
      data[at] = inSquare
        ? 250
        : Math.round((x / width) * 200) + (stripe ? 30 : 0);
      data[at + 1] = inSquare ? 20 : Math.round((y / height) * 200);
      data[at + 2] = inSquare ? 20 : 120;
      data[at + 3] = 255;
    }
  }
  return { width, height, data };
}

/** Random noise, which compresses as badly as a picture can. */
export function noise(width: number, height: number, seed = 1): Raw {
  const data = new Uint8Array(width * height * 4);
  let state = seed >>> 0 || 1;
  for (let at = 0; at < data.length; at += 1) {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    data[at] = at % 4 === 3 ? 255 : state & 255;
  }
  return { width, height, data };
}

/** A picture of one colour, left and right halves of two. */
export function halves(
  width: number,
  height: number,
  left: readonly [number, number, number, number],
  right: readonly [number, number, number, number],
): Raw {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      data.set(x < width / 2 ? left : right, (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

export function jpeg(raw: Raw, quality = 85): Uint8Array {
  return new Uint8Array(jpegJs.encode(raw, quality).data);
}

export function png(raw: Raw): Uint8Array {
  return encodePng({ ...raw, depth: 8, channels: 4 });
}

/**
 * A GIF whose frames are each one palette entry over the whole screen, with
 * `transparent` the entry that shows nothing, if any.
 */
export function gif(
  width: number,
  height: number,
  frames: readonly number[],
  palette: readonly number[] = [0xff0000, 0x0000ff, 0x00ff00, 0xffffff],
  transparent?: number,
): Uint8Array {
  const buffer = Buffer.alloc(width * height * frames.length + 4096);
  const writer = new GifWriter(buffer, width, height, {
    palette: [...palette],
    loop: 0,
  });
  for (const entry of frames) {
    writer.addFrame(
      0,
      0,
      width,
      height,
      new Array<number>(width * height).fill(entry),
      {
        delay: 10,
        ...(transparent !== undefined && { transparent }),
      },
    );
  }
  return new Uint8Array(buffer.subarray(0, writer.end()));
}

const require = createRequire(import.meta.url);
let encoder:
  Promise<(raw: Raw, lossless: boolean) => Promise<Uint8Array>> | undefined;

/** A WebP, lossy at quality 80 or lossless. */
export function webp(raw: Raw, lossless = false): Promise<Uint8Array> {
  encoder ??= (async () => {
    const module = (await import(
      require.resolve("@jsquash/webp/encode.js")
    )) as {
      init: (options: { wasmBinary: ArrayBuffer }) => Promise<void>;
      default: (
        image: { data: Uint8ClampedArray; width: number; height: number },
        options: { quality: number; lossless: number },
      ) => Promise<ArrayBuffer>;
    };
    const wasm = readFileSync(
      require.resolve("@jsquash/webp/codec/enc/webp_enc.wasm"),
    );
    await module.init({
      wasmBinary: wasm.buffer.slice(
        wasm.byteOffset,
        wasm.byteOffset + wasm.byteLength,
      ),
    });
    return async (image: Raw, exact: boolean) =>
      new Uint8Array(
        await module.default(
          {
            data: new Uint8ClampedArray(image.data),
            width: image.width,
            height: image.height,
          },
          { quality: 80, lossless: exact ? 1 : 0 },
        ),
      );
  })();
  return encoder.then((encode) => encode(raw, lossless));
}

/** A JPEG with an Exif block that carries `orientation`, as a camera writes it. */
export function withOrientation(
  bytes: Uint8Array,
  orientation: number,
): Uint8Array {
  // "Exif\0\0", a little-endian TIFF header, one entry: tag 0x0112, SHORT, 1.
  const tiff = Buffer.from([
    0x49,
    0x49,
    0x2a,
    0x00,
    0x08,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x12,
    0x01,
    0x03,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    orientation,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
  ]);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(body.length + 2);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
      length,
      body,
      Buffer.from(bytes.subarray(2)),
    ]),
  );
}

export interface Made {
  readonly mime_type: string;
  /** The bytes the data URI carries. */
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** What a thumbnail's data URI holds, decoded, and a check that it is one
 *  Marfa takes: its prefix, canonical base64 and the format's signature. */
export function open(uri: string): Made {
  const prefix = /^data:(image\/(?:png|jpeg|webp));base64,/.exec(uri);
  if (prefix?.[1] === undefined)
    throw new Error(`not a thumbnail: ${uri.slice(0, 40)}`);
  const text = uri.slice(prefix[0].length);
  const bytes = new Uint8Array(Buffer.from(text, "base64"));
  if (Buffer.from(bytes).toString("base64") !== text)
    throw new Error("the base64 is not canonical");
  if (prefix[1] === "image/jpeg") {
    const decoded = jpegJs.decode(bytes, {
      useTArray: true,
      formatAsRGBA: true,
    });
    return {
      mime_type: prefix[1],
      bytes,
      width: decoded.width,
      height: decoded.height,
      data: decoded.data,
    };
  }
  const decoded = decodePng(bytes);
  const rgba = new Uint8Array(decoded.width * decoded.height * 4);
  if (decoded.channels !== 4 || decoded.depth !== 8)
    throw new Error("the PNG is not 8-bit RGBA");
  rgba.set(decoded.data);
  return {
    mime_type: prefix[1],
    bytes,
    width: decoded.width,
    height: decoded.height,
    data: rgba,
  };
}

/** The pixel at (x, y) of a made thumbnail. */
export function pixel(
  made: Made,
  x: number,
  y: number,
): [number, number, number, number] {
  const at = (y * made.width + x) * 4;
  return [
    made.data[at] ?? -1,
    made.data[at + 1] ?? -1,
    made.data[at + 2] ?? -1,
    made.data[at + 3] ?? -1,
  ];
}

/** A thumbnail made from `address`, as a connector's thumbnail pass makes it,
 *  so it carries that address. */
export async function thumbnailFrom(address: string): Promise<string> {
  const made = await thumbnailFetcher(() =>
    Promise.resolve({
      ok: true as const,
      bytes: jpeg(scene(64, 48)),
      mime_type: "image/jpeg",
      width: 64,
      height: 48,
      url: address,
    }),
  )(address);
  if (!made.ok || !made.changed) throw new Error("no thumbnail");
  return made.uri;
}
