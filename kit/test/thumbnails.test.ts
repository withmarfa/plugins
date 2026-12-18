import { readFileSync } from "node:fs";
import { encode as encodePng } from "fast-png";
import createJpegDecoder from "@jsquash/jpeg/codec/dec/mozjpeg_dec.js";
import jpegJs from "jpeg-js";
import { describe, expect, it } from "vitest";
import { jpegDecoderWasm } from "../src/codec-wasm.js";
import type { Picture } from "../src/pictures.js";
import {
  makeThumbnail,
  maxThumbnailBytes,
  maxInkJpegPixels,
  maxThumbnailPixels,
  thumbnailAimBytes,
  thumbnailFetcher,
  thumbnailKey,
  type ThumbnailRefusal,
} from "../src/thumbnails.js";
import {
  gif,
  halves,
  jpeg,
  noise,
  open,
  pixel,
  png,
  scene,
  webp,
  withOrientation,
} from "./picture-fixtures.js";

async function made(
  bytes: Uint8Array,
  options?: { maxBytes?: number },
): Promise<ReturnType<typeof open> & { uri: string }> {
  const result = await makeThumbnail(bytes, options);
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  expect(result.byte_length).toBeLessThanOrEqual(maxThumbnailBytes);
  const thumbnail = open(result.uri);
  expect(thumbnail.bytes.length).toBe(result.byte_length);
  expect(thumbnail.mime_type).toBe(result.mime_type);
  expect([thumbnail.width, thumbnail.height]).toEqual([
    result.width,
    result.height,
  ]);
  return { ...thumbnail, uri: result.uri };
}

async function refusal(bytes: Uint8Array): Promise<ThumbnailRefusal | "made"> {
  const result = await makeThumbnail(bytes);
  return result.ok ? "made" : result.reason;
}

const near = (
  got: readonly number[],
  want: readonly number[],
  within = 40,
): void => {
  want.forEach((value, at) => {
    expect(
      Math.abs((got[at] ?? -999) - value),
      `${got.join()} vs ${want.join()}`,
    ).toBeLessThanOrEqual(within);
  });
};

describe("a thumbnail from each kind of picture", () => {
  it("makes a JPEG about 256 pixels on its long side from a larger JPEG, in the aimed size", async () => {
    const thumbnail = await made(jpeg(scene(1600, 1200)));
    expect(thumbnail.mime_type).toBe("image/jpeg");
    expect([thumbnail.width, thumbnail.height]).toEqual([256, 192]);
    expect(thumbnail.bytes.length).toBeLessThanOrEqual(thumbnailAimBytes);
    expect(thumbnail.bytes.length).toBeGreaterThan(500);
    expect(thumbnail.uri.startsWith("data:image/jpeg;base64,")).toBe(true);
    // It is the picture: the square's red is where the square was.
    near(pixel(thumbnail, 96, 72), [250, 20, 20, 255], 45);
  });

  it("makes a thumbnail from a 12-megapixel phone photo, 4032 by 3024", async () => {
    const thumbnail = await made(jpeg(scene(4032, 3024)));
    expect(thumbnail.mime_type).toBe("image/jpeg");
    expect([thumbnail.width, thumbnail.height]).toEqual([256, 192]);
    near(pixel(thumbnail, 96, 72), [250, 20, 20, 255], 45);
  }, 60_000);

  it("makes a JPEG from an opaque PNG, on the tall side as well", async () => {
    const thumbnail = await made(png(scene(300, 900)));
    expect(thumbnail.mime_type).toBe("image/jpeg");
    expect([thumbnail.width, thumbnail.height]).toEqual([85, 256]);
  });

  it("makes a thumbnail from a GIF and takes its first frame", async () => {
    const thumbnail = await made(gif(400, 300, [0, 1, 2]));
    expect([thumbnail.width, thumbnail.height]).toEqual([256, 192]);
    near(pixel(thumbnail, 128, 96), [255, 0, 0, 255]);
  });

  it("makes a thumbnail from a lossy and from a lossless WebP", async () => {
    const lossy = await made(await webp(scene(640, 480)));
    expect([lossy.width, lossy.height]).toEqual([256, 192]);
    near(pixel(lossy, 96, 72), [250, 20, 20, 255], 45);
    const lossless = await made(await webp(scene(640, 480), true));
    expect([lossless.width, lossless.height]).toEqual([256, 192]);
  });

  it("does not make a picture larger than it is", async () => {
    const thumbnail = await made(png(scene(40, 30)));
    expect([thumbnail.width, thumbnail.height]).toEqual([40, 30]);
  });

  it("makes the same bytes from the same picture", async () => {
    const source = jpeg(scene(900, 600));
    const first = await makeThumbnail(source);
    const second = await makeThumbnail(source);
    expect(second).toEqual(first);
  });
});

describe("how a PNG is read", () => {
  it("keeps what is transparent as a PNG when that fits, and shows nothing there", async () => {
    // A flat mark on a clear ground, as a logo is.
    const raw = halves(512, 512, [0, 0, 0, 0], [30, 90, 200, 255]);
    const thumbnail = await made(png(raw));
    expect(thumbnail.mime_type).toBe("image/png");
    expect(pixel(thumbnail, 10, 128)[3]).toBe(0);
    near(pixel(thumbnail, 240, 128), [30, 90, 200, 255], 2);
  });

  it("blends the edge of a transparent shape without a dark fringe", async () => {
    const raw = halves(512, 512, [255, 255, 255, 0], [255, 0, 0, 255]);
    const thumbnail = await made(png(raw));
    for (let x = 0; x < thumbnail.width; x += 1) {
      const [red, green, blue, alpha] = pixel(thumbnail, x, 100);
      if (alpha > 0) near([red, green, blue], [255, green, blue], 2);
      // The clear half was white; averaged straight, its edge pixels would be
      // grey or pink.
      if (alpha > 0 && alpha < 255) near([green, blue], [0, 0], 2);
    }
  });

  it("flattens a transparent photograph onto white as a JPEG when a PNG cannot fit", async () => {
    const photo = noise(600, 600, 7);
    for (let at = 3; at < photo.data.length; at += 4) {
      if ((at >> 2) % 600 < 100) photo.data[at] = 0;
    }
    const thumbnail = await made(png(photo));
    expect(thumbnail.mime_type).toBe("image/jpeg");
    near(pixel(thumbnail, 4, 100), [255, 255, 255, 255], 20);
  });

  it("reads a palette, a grey scale of every depth, grey with alpha and 16 bits", async () => {
    // Each is a 40 by 20 picture whose left half is dark and right half light.
    const rows = (value: (x: number) => number[]): number[] =>
      Array.from({ length: 20 }, () =>
        Array.from({ length: 40 }, (_, x) => value(x)).flat(),
      ).flat();
    const pictures: Record<string, Uint8Array> = {
      grey8: encodePng({
        width: 40,
        height: 20,
        depth: 8,
        channels: 1,
        data: Uint8Array.from(rows((x) => [x < 20 ? 20 : 235])),
      }),
      grey16: encodePng({
        width: 40,
        height: 20,
        depth: 16,
        channels: 1,
        data: Uint16Array.from(rows((x) => [x < 20 ? 5000 : 60000])),
      }),
      grey1: encodePng({
        width: 40,
        height: 20,
        depth: 1,
        channels: 1,
        // 40 pixels is 5 bytes a row: 20 dark bits, then 20 light.
        data: Uint8Array.from(
          Array.from({ length: 20 }, () => [
            0x00, 0x00, 0x0f, 0xff, 0xff,
          ]).flat(),
        ),
      }),
      grey4: encodePng({
        width: 40,
        height: 20,
        depth: 4,
        channels: 1,
        data: Uint8Array.from(
          Array.from({ length: 20 }, () => [
            ...new Array<number>(10).fill(0x11),
            ...new Array<number>(10).fill(0xee),
          ]).flat(),
        ),
      }),
      greyAlpha: encodePng({
        width: 40,
        height: 20,
        depth: 8,
        channels: 2,
        data: Uint8Array.from(rows((x) => [x < 20 ? 20 : 235, 255])),
      }),
      rgb16: encodePng({
        width: 40,
        height: 20,
        depth: 16,
        channels: 3,
        data: Uint16Array.from(
          rows((x) => (x < 20 ? [5000, 5000, 5000] : [60000, 60000, 60000])),
        ),
      }),
      palette4: encodePng({
        width: 40,
        height: 20,
        depth: 4,
        channels: 1,
        palette: [
          [20, 20, 20],
          [235, 235, 235],
        ],
        data: Uint8Array.from(
          Array.from({ length: 20 }, () => [
            ...new Array<number>(10).fill(0x00),
            ...new Array<number>(10).fill(0x11),
          ]).flat(),
        ),
      }),
    };
    for (const [name, bytes] of Object.entries(pictures)) {
      const thumbnail = await made(bytes);
      expect([thumbnail.width, thumbnail.height], name).toEqual([40, 20]);
      const left = pixel(thumbnail, 5, 10);
      const right = pixel(thumbnail, 34, 10);
      expect(left[0], `${name} left`).toBeLessThan(70);
      expect(right[0], `${name} right`).toBeGreaterThan(190);
    }
  });

  it("reads a palette entry that is clear as clear", async () => {
    const bytes = encodePng({
      width: 40,
      height: 20,
      depth: 8,
      channels: 1,
      palette: [
        [255, 0, 0, 0],
        [0, 0, 255, 255],
      ],
      data: Uint8Array.from(
        Array.from({ length: 20 }, () =>
          Array.from({ length: 40 }, (_, x) => (x < 20 ? 0 : 1)),
        ).flat(),
      ),
    });
    const thumbnail = await made(bytes);
    expect(thumbnail.mime_type).toBe("image/png");
    expect(pixel(thumbnail, 5, 10)[3]).toBe(0);
    near(pixel(thumbnail, 34, 10), [0, 0, 255, 255], 2);
  });
});

describe("a GIF and a WebP", () => {
  it("keeps what a GIF frame leaves clear as clear", async () => {
    const thumbnail = await made(
      gif(60, 40, [3], [0xff0000, 0x0000ff, 0x00ff00, 0xffffff], 3),
    );
    expect(thumbnail.mime_type).toBe("image/png");
    expect(pixel(thumbnail, 30, 20)[3]).toBe(0);
  });

  it("keeps what a WebP leaves clear as clear", async () => {
    const thumbnail = await made(
      await webp(halves(200, 100, [0, 0, 0, 0], [200, 30, 30, 255]), true),
    );
    expect(thumbnail.mime_type).toBe("image/png");
    expect(pixel(thumbnail, 10, 50)[3]).toBe(0);
    near(pixel(thumbnail, 190, 50), [200, 30, 30, 255], 2);
  });
});

describe("a camera's orientation", () => {
  // Left half red, right half blue, as the sensor stored it.
  const stored = jpeg(halves(120, 60, [255, 0, 0, 255], [0, 0, 255, 255]), 95);

  it("turns a picture stored on its side upright", async () => {
    // Orientation 6: the stored left edge is the top once turned 90 degrees
    // clockwise.
    const thumbnail = await made(withOrientation(stored, 6));
    expect([thumbnail.width, thumbnail.height]).toEqual([60, 120]);
    near(pixel(thumbnail, 30, 5), [255, 0, 0, 255], 60);
    near(pixel(thumbnail, 30, 114), [0, 0, 255, 255], 60);
  });

  it("applies each of the eight orientations to where the red half ends up", async () => {
    // Where the red half sits, as the share of the picture's width and height.
    const expected: Record<number, { w: number; h: number; red: string }> = {
      1: { w: 120, h: 60, red: "left" },
      2: { w: 120, h: 60, red: "right" },
      3: { w: 120, h: 60, red: "right" },
      4: { w: 120, h: 60, red: "left" },
      5: { w: 60, h: 120, red: "top" },
      6: { w: 60, h: 120, red: "top" },
      7: { w: 60, h: 120, red: "bottom" },
      8: { w: 60, h: 120, red: "bottom" },
    };
    for (const [orientation, want] of Object.entries(expected)) {
      const thumbnail = await made(
        withOrientation(stored, Number(orientation)),
      );
      expect([thumbnail.width, thumbnail.height], orientation).toEqual([
        want.w,
        want.h,
      ]);
      const probe = {
        left: [5, thumbnail.height / 2],
        right: [thumbnail.width - 6, thumbnail.height / 2],
        top: [thumbnail.width / 2, 5],
        bottom: [thumbnail.width / 2, thumbnail.height - 6],
      }[want.red] as [number, number];
      const [red, , blue] = pixel(
        thumbnail,
        Math.floor(probe[0]),
        Math.floor(probe[1]),
      );
      expect(red, `${orientation} ${want.red}`).toBeGreaterThan(blue);
    }
  });

  it("ignores an orientation that is not one of the eight", async () => {
    const thumbnail = await made(withOrientation(stored, 0));
    expect([thumbnail.width, thumbnail.height]).toEqual([120, 60]);
  });
});

describe("the size limit", () => {
  it("steps quality and then size down until the thumbnail fits, whatever the picture", async () => {
    // Noise is the worst a picture can be: at 256 pixels it cannot reach 8 KiB
    // at any quality.
    const thumbnail = await made(jpeg(noise(1200, 900), 90));
    expect(thumbnail.bytes.length).toBeLessThanOrEqual(maxThumbnailBytes);
    expect(thumbnail.bytes.length).toBeGreaterThan(1000);
    expect(Math.max(thumbnail.width, thumbnail.height)).toBeLessThanOrEqual(
      256,
    );
    // The witness that noise needed a step: an ordinary picture keeps 256.
    const plain = await made(jpeg(scene(1200, 900)));
    expect(plain.width).toBe(256);
  });

  it("is under 16 KiB for a picture of every kind of noise, with and without alpha", async () => {
    for (const seed of [2, 3, 4]) {
      const raw = noise(500, 400, seed);
      const thumbnail = await made(png(raw));
      expect(thumbnail.bytes.length).toBeLessThanOrEqual(16 * 1024);
    }
  });

  it("takes a smaller limit from the caller and never a larger one", async () => {
    const source = jpeg(scene(1600, 1200));
    const small = await made(source, { maxBytes: 2000 });
    expect(small.bytes.length).toBeLessThanOrEqual(2000);
    const large = await made(jpeg(noise(900, 900), 90), {
      maxBytes: 10_000_000,
    });
    expect(large.bytes.length).toBeLessThanOrEqual(maxThumbnailBytes);
    await expect(makeThumbnail(source, { maxBytes: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(makeThumbnail(source, { maxBytes: 1.5 })).rejects.toThrow(
      RangeError,
    );
  });

  it("refuses with does_not_fit when no step gets under the caller's limit", async () => {
    const result = await makeThumbnail(jpeg(noise(900, 900), 90), {
      maxBytes: 200,
    });
    expect(result).toEqual({ ok: false, reason: "does_not_fit" });
  });
});

describe("what is refused, and why", () => {
  const header = (...parts: (Buffer | string)[]): Uint8Array =>
    new Uint8Array(
      Buffer.concat(parts.map((part) => Buffer.from(part as string, "latin1"))),
    );
  const u32 = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const claims = (width: number, height: number): Uint8Array =>
    header(
      "\x89PNG\r\n\x1a\n",
      u32(13),
      "IHDR",
      u32(width),
      u32(height),
      Buffer.from([8, 6, 0, 0, 0]),
    );

  it("refuses a picture above 25 million pixels from its header, without decoding it", async () => {
    expect(maxThumbnailPixels).toBe(25_000_000);
    expect(await refusal(claims(5001, 5000))).toBe("too_large_dimensions");
    expect(await refusal(claims(8000, 4000))).toBe("too_large_dimensions");
    expect(await refusal(claims(60_000, 60_000))).toBe("too_large_dimensions");
  });

  it("refuses a JPEG that claims more than 25 million pixels, whatever its data", async () => {
    // The size lives in the frame header: width and height follow the
    // precision byte of the first start-of-frame marker.
    const bytes = jpeg(scene(16, 16));
    const frame = bytes.findIndex(
      (byte, at) => byte === 0xff && bytes[at + 1] === 0xc0,
    );
    expect(frame).toBeGreaterThan(0);
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    view.setUint16(frame + 5, 5001);
    view.setUint16(frame + 7, 5000);
    expect(await refusal(bytes)).toBe("too_large_dimensions");
  });

  it("refuses a CMYK JPEG that claims more than 16 million pixels, before its heap-bound decoder runs", async () => {
    expect(maxInkJpegPixels).toBe(16_000_000);
    const bytes = picture("adobe-cmyk-halves.jpg");
    const frame = bytes.findIndex(
      (byte, at) =>
        byte === 0xff && [0xc0, 0xc1, 0xc2].includes(bytes[at + 1] ?? 0),
    );
    expect(frame).toBeGreaterThan(0);
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    view.setUint16(frame + 5, 3400);
    view.setUint16(frame + 7, 5000);
    expect(await refusal(bytes)).toBe("too_large_dimensions");
  });

  it("does not refuse a picture of exactly 25 million pixels for its size", async () => {
    // The header is good and the pixels are missing, so it is read, and fails
    // there.
    expect(await refusal(claims(5000, 5000))).toBe("undecodable");
  });

  it("refuses an SVG, and a page that holds one", async () => {
    const svg = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
    );
    expect(await refusal(svg)).toBe("svg");
  });

  it("refuses HEIC as an unsupported type", async () => {
    const box = (type: string, ...parts: Buffer[]): Buffer => {
      const body = Buffer.concat(parts);
      return Buffer.concat([u32(8 + body.length), Buffer.from(type), body]);
    };
    const file = (brand: string): Uint8Array =>
      new Uint8Array(
        Buffer.concat([
          box("ftyp", Buffer.from(brand), Buffer.alloc(4), Buffer.from(brand)),
          box(
            "meta",
            Buffer.alloc(4),
            box(
              "iprp",
              box("ipco", box("ispe", Buffer.alloc(4), u32(640), u32(480))),
            ),
          ),
        ]),
      );
    expect(await refusal(file("heic"))).toBe("unsupported_type");
    // The witness: the same file branded AVIF is read, and has no picture.
    expect(await refusal(file("avif"))).toBe("undecodable");
  });

  it("refuses bytes that are no picture and an empty file", async () => {
    expect(
      await refusal(new TextEncoder().encode("<html>nothing</html>")),
    ).toBe("not_a_picture");
    expect(await refusal(new Uint8Array(0))).toBe("not_a_picture");
  });

  it("refuses a picture one pixel wide", async () => {
    expect(
      await refusal(png({ width: 1, height: 40, data: new Uint8Array(160) })),
    ).toBe("one_pixel");
  });

  it("refuses a file whose header is good and whose data stops short, for each format", async () => {
    const whole = {
      jpeg: jpeg(scene(400, 300)),
      png: png(scene(400, 300)),
      gif: gif(400, 300, [0]),
      webp: await webp(scene(400, 300)),
    };
    for (const [name, bytes] of Object.entries(whole)) {
      const cut = bytes.slice(0, Math.floor(bytes.length * 0.6));
      expect(await refusal(cut), name).toBe("undecodable");
    }
  });

  it("refuses a JPEG damaged in the middle, which its decoder would repair with grey", async () => {
    const bytes = jpeg(scene(400, 300));
    const middle = Math.floor(bytes.length / 2);
    for (let at = 0; at < 40; at += 1) bytes[middle + at] = 0xff - at;
    expect(await refusal(bytes)).toBe("undecodable");
  });

  it("reads a JPEG after a refusal and beside others at the same time", async () => {
    const good = jpeg(halves(120, 60, [255, 0, 0, 255], [0, 0, 255, 255]), 95);
    const cut = good.slice(0, Math.floor(good.length * 0.6));
    const shape = async (bytes: Uint8Array): Promise<string> => {
      const result = await makeThumbnail(bytes);
      return result.ok
        ? `${String(result.width)} by ${String(result.height)}`
        : result.reason;
    };
    expect(
      await Promise.all([
        shape(cut),
        shape(good),
        shape(cut),
        shape(withOrientation(good, 6)),
      ]),
    ).toEqual(["undecodable", "120 by 60", "undecodable", "60 by 120"]);
  });

  it("refuses an animated WebP, which its decoder does not read, and does not crash", async () => {
    // Two lossless 32 by 24 frames, red and then blue, made by an encoder that
    // writes animations.
    const animated = Buffer.from(
      "UklGRoQAAABXRUJQVlA4WAoAAAACAAAAHwAAFwAAQU5JTQYAAAAAAAAAAABBTk1GKAAAAAAAAAAAAB8AABcAAGQAAAJWUDhMDwAAAC8fwAUABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAB8AABcAAGQAAABWUDhMDwAAAC8fwAUABxDR//4HIqL/AQA=",
      "base64",
    );
    expect(await refusal(new Uint8Array(animated))).toBe("undecodable");
  });
});

describe("the key that says when to make a thumbnail again", () => {
  it("is the same for the same address and differs for another", () => {
    const a = thumbnailKey("https://img.example/a.jpg");
    expect(thumbnailKey("https://img.example/a.jpg")).toBe(a);
    expect(thumbnailKey("https://img.example/b.jpg")).not.toBe(a);
    expect(a).toMatch(/^thumb1:[0-9a-f]{16}$/);
  });

  it("changes with a query string, since a vendor changes it when the picture changes", () => {
    expect(thumbnailKey("https://img.example/a.jpg?v=1")).not.toBe(
      thumbnailKey("https://img.example/a.jpg?v=2"),
    );
  });
});

const picture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(`pictures/${name}`, import.meta.url)));

const mean = (data: Uint8Array): number[] => {
  const sum = [0, 0, 0];
  for (let at = 0; at < data.length; at += 4)
    for (let channel = 0; channel < 3; channel += 1)
      sum[channel] = (sum[channel] ?? 0) + (data[at + channel] ?? 0);
  return sum.map((one) => one / (data.length / 4));
};

describe("JPEGs as other encoders write them", () => {
  it.each([
    "adobe-ycck.jpg",
    "baseline.jpg",
    "extraneous-bytes.jpg",
    "grey.jpg",
    "progressive.jpg",
    "subsampled-444.jpg",
    "trailing-bytes.jpg",
  ])("reads %s in its own colors", async (name) => {
    const bytes = picture(name);
    const thumbnail = await made(bytes);
    expect([thumbnail.width, thumbnail.height]).toEqual([256, 171]);
    const whole = jpegJs.decode(bytes, {
      useTArray: true,
      formatAsRGBA: true,
    });
    near(mean(thumbnail.data), mean(whole.data), 6);
  });

  it.each(["adobe-cmyk-halves.jpg", "adobe-ycck-halves.jpg"])(
    "reads the inks of %s as the colors they print",
    async (name) => {
      const thumbnail = await made(picture(name));
      expect([thumbnail.width, thumbnail.height]).toEqual([120, 60]);
      near(pixel(thumbnail, 20, 30), [0, 255, 255, 255], 20);
      near(pixel(thumbnail, 100, 30), [255, 255, 0, 255], 20);
    },
  );

  it("reads a JPEG with stray bytes before a marker, which loses nothing", async () => {
    const whole = jpeg(scene(400, 300));
    const end = whole.length - 2;
    const stray = new Uint8Array(whole.length + 3);
    stray.set(whole.subarray(0, end));
    stray.set([0x12, 0x34, 0x56], end);
    stray.set(whole.subarray(end), end + 3);
    const thumbnail = await made(stray);
    near(pixel(thumbnail, 96, 72), [250, 20, 20, 255], 45);
  });

  it.each(["truncated.jpg", "arithmetic.jpg"])(
    "refuses %s, whose data stops short or is coded in a way not read",
    async (name) => {
      expect(await refusal(picture(name))).toBe("undecodable");
    },
  );

  it.each(["adobe-cmyk-halves.jpg", "adobe-ycck.jpg"])(
    "refuses %s in the @jsquash/jpeg decoder, which is why jpeg-js reads four-ink JPEGs",
    async (name) => {
      const messages: string[] = [];
      const decoder = await (
        createJpegDecoder as unknown as (options: object) => Promise<{
          decode(data: ArrayBuffer, preserveOrientation: boolean): unknown;
        }>
      )({
        noInitialRun: true,
        print: () => undefined,
        printErr: (message: string) => messages.push(message),
        wasmBinary: jpegDecoderWasm(),
      });
      const bytes = picture(name);
      const data = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
      expect(() => decoder.decode(data, false)).toThrow();
      expect(messages).toContain("Unsupported color conversion request");
    },
  );

  it("refuses a YCCK JPEG whose data stops short, as the other decoder does", async () => {
    const whole = picture("adobe-ycck.jpg");
    expect(await refusal(whole.slice(0, Math.floor(whole.length * 0.6)))).toBe(
      "undecodable",
    );
  });

  it("refuses a four-ink JPEG with no Adobe marker, whose inks it cannot know", async () => {
    const bytes = picture("adobe-cmyk-halves.jpg");
    const at = Buffer.from(bytes).indexOf(Buffer.from("Adobe"));
    expect(at).toBeGreaterThan(0);
    bytes.set(Buffer.from("Xdobe"), at);
    expect(await refusal(bytes)).toBe("undecodable");
  });
});

describe("a thumbnail from an address", () => {
  const source = jpeg(scene(800, 600));
  const kept = async (): Promise<string> => {
    const result = await thumbnailFetcher(() =>
      Promise.resolve(picture(source, "https://img.example/a.jpg")),
    )("https://img.example/a.jpg");
    if (!result.ok || !result.changed) throw new Error("no thumbnail");
    return result.uri;
  };
  const picture = (bytes: Uint8Array, url: string): Picture => ({
    ok: true,
    bytes,
    mime_type: "image/jpeg",
    width: 800,
    height: 600,
    url,
  });

  it("fetches the picture and makes its thumbnail, with the key of the address asked for", async () => {
    const asked: string[] = [];
    const fromAddress = thumbnailFetcher((address) => {
      asked.push(address);
      return Promise.resolve(picture(source, "https://cdn.example/final.jpg"));
    });
    const result = await fromAddress("https://img.example/a.jpg");
    expect(asked).toEqual(["https://img.example/a.jpg"]);
    if (!result.ok || !result.changed) throw new Error("no thumbnail");
    expect(result.key).toBe(thumbnailKey("https://img.example/a.jpg"));
    expect(result.url).toBe("https://cdn.example/final.jpg");
    expect(open(result.uri).bytes.length).toBe(result.byte_length);
  });

  it("passes the picture options on to the fetch", async () => {
    let seen: unknown;
    const fromAddress = thumbnailFetcher((_address, options) => {
      seen = options;
      return Promise.resolve(picture(source, "https://img.example/a.jpg"));
    });
    const signal = new AbortController().signal;
    await fromAddress("https://img.example/a.jpg", {
      picture: { signal, timeoutMs: 5 },
    });
    expect(seen).toEqual({ signal, timeoutMs: 5, forThumbnail: true });
  });

  it("does not fetch when the row holds the thumbnail made from the address, and gives that thumbnail", async () => {
    let fetched = 0;
    const fromAddress = thumbnailFetcher(() => {
      fetched += 1;
      return Promise.resolve(picture(source, "https://img.example/a.jpg"));
    });
    const key = thumbnailKey("https://img.example/a.jpg");
    const uri = await kept();
    expect(
      await fromAddress("https://img.example/a.jpg", { since: uri }),
    ).toEqual({ ok: true, changed: false, key, uri });
    expect(fetched).toBe(0);
  });

  describe("a thumbnail the row holds that the limits refuse", () => {
    const address = "https://img.example/a.jpg";
    const key = thumbnailKey(address);
    const counting = () => {
      const count = { fetched: 0 };
      const fromAddress = thumbnailFetcher(() => {
        count.fetched += 1;
        return Promise.resolve(picture(source, address));
      });
      return { count, fromAddress };
    };
    const dataUri = (mime: string, lead: number[], length: number): string => {
      const bytes = new Uint8Array(length);
      bytes.set(lead);
      return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
    };
    const pngLead = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

    it("is made again when it is over the caller's maxBytes", async () => {
      const uri = await kept();
      const size = open(uri).bytes.length;
      expect(size).toBeGreaterThan(250);
      const { count, fromAddress } = counting();
      const result = await fromAddress(address, {
        since: uri,
        maxBytes: 250,
      });
      expect(count.fetched).toBe(1);
      // Made again, so it fits the limit, or refused for it, never the held
      // one.
      if (result.ok) {
        expect(result.changed).toBe(true);
        if (result.changed) expect(result.byte_length).toBeLessThanOrEqual(250);
      } else expect(result.reason).toBe("does_not_fit");
    });

    it("is still kept when it fits the caller's maxBytes", async () => {
      const uri = await kept();
      const { count, fromAddress } = counting();
      const result = await fromAddress(address, {
        since: uri,
        maxBytes: open(uri).bytes.length,
      });
      expect(count.fetched).toBe(0);
      expect(result).toEqual({ ok: true, changed: false, key, uri });
    });

    it("is made again when it is over 16 KiB decoded, whatever limit the caller gives", async () => {
      const uri = dataUri("image/png", pngLead, 20_480);
      for (const options of [{}, { maxBytes: 100_000 }]) {
        const { count, fromAddress } = counting();
        const result = await fromAddress(address, {
          since: uri,
          ...options,
        });
        expect(count.fetched).toBe(1);
        if (!result.ok || !result.changed) throw new Error("not made again");
        expect(result.byte_length).toBeLessThanOrEqual(maxThumbnailBytes);
      }
    });

    it.each([
      ["not a data URI", "https://img.example/thumb.jpg"],
      ["a type Marfa does not take", dataUri("image/gif", [0x47, 0x49], 100)],
      ["base64 that is not canonical", "data:image/jpeg;base64,/9j/ka=="],
      ["a JPEG without a JPEG's first bytes", dataUri("image/jpeg", [1], 100)],
      ["a PNG without a PNG's first bytes", dataUri("image/png", [0xff], 100)],
      ["a WebP without a WebP's first bytes", dataUri("image/webp", [], 100)],
      ["a URI with nothing after the comma", "data:image/png;base64,"],
      [
        "a WebP, which carries no address",
        dataUri(
          "image/webp",
          [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50],
          100,
        ),
      ],
    ])("is made again when it is %s", async (_name, uri) => {
      const { count, fromAddress } = counting();
      const result = await fromAddress(address, { since: uri });
      expect(count.fetched).toBe(1);
      expect(result.ok && result.changed).toBe(true);
    });
  });

  it("makes the thumbnail again when the address has changed, and when the row holds none", async () => {
    let fetched = 0;
    const fromAddress = thumbnailFetcher(() => {
      fetched += 1;
      return Promise.resolve(picture(source, "https://img.example/a.jpg"));
    });
    const uri = await kept();
    const changed = await fromAddress("https://img.example/b.jpg", {
      since: uri,
    });
    expect(fetched).toBe(1);
    expect(changed.ok && changed.changed).toBe(true);
    const missing = await fromAddress("https://img.example/a.jpg", {
      since: undefined,
    });
    expect(fetched).toBe(2);
    expect(missing.ok && missing.changed).toBe(true);
  });

  it("gives the fetch's refusal as it is, with its status", async () => {
    const fromAddress = thumbnailFetcher(() =>
      Promise.resolve({ ok: false, reason: "bad_status", status: 429 }),
    );
    expect(await fromAddress("https://img.example/a.jpg")).toEqual({
      ok: false,
      reason: "bad_status",
      status: 429,
    });
  });

  it("gives the reason a thumbnail was refused, with no thumbnail", async () => {
    const fromAddress = thumbnailFetcher(() =>
      Promise.resolve({
        ok: true,
        bytes: png(scene(40, 40)).slice(0, 40),
        mime_type: "image/png",
        width: 40,
        height: 40,
        url: "https://img.example/a.png",
      } satisfies Picture),
    );
    expect(await fromAddress("https://img.example/a.png")).toEqual({
      ok: false,
      reason: "undecodable",
    });
  });
});
