import { setFlagsFromString } from "node:v8";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  makeThumbnail,
  maxAvifPixels,
  type ThumbnailRefusal,
} from "../src/thumbnails.js";
import {
  assembled,
  avif,
  be,
  box,
  ispe,
  itemPayload,
  obuOf,
  paddingObu,
  payloadOf,
  propertyOf,
  rebuilt,
  sequenceHeaderObu,
  topBoxes,
  withMatrix,
  withoutProperty,
  type BuiltItem,
  type Transform,
} from "./avif-fixtures.js";
import { open, pixel } from "./picture-fixtures.js";

interface Decoder {
  decode(data: Uint8Array, bitDepth: number): unknown;
}

const events: string[] = [];
const decoders: WeakRef<Decoder>[] = [];
let lingering: number[] = [];
const given: Uint8Array[] = [];

// Each decoder the kit starts is recorded, with how many of the ones before it
// are still in memory, and so is each file it decodes.
vi.mock("@jsquash/avif/codec/dec/avif_dec.js", async (original) => {
  const real = (
    await original<{ default: (options: object) => Promise<Decoder> }>()
  ).default;
  return {
    default: async (options: object): Promise<Decoder> => {
      events.push("start");
      lingering.push(
        decoders.filter((one) => one.deref() !== undefined).length,
      );
      const decoder = await real(options);
      // A new WeakRef holds its target until the job ends, so it is made
      // before the wait, which ends the job.
      decoders.push(new WeakRef(decoder));
      // A turn of the event loop, so that a second picture started at the same
      // time would start its decoder here if nothing kept it waiting.
      await new Promise((done) => setTimeout(done, 5));
      const decode = decoder.decode.bind(decoder);
      decoder.decode = (data, bitDepth) => {
        events.push("decode");
        given.push(data.slice());
        return decode(data, bitDepth);
      };
      return decoder;
    },
  };
});

beforeEach(() => {
  events.length = 0;
  decoders.length = 0;
  lingering = [];
  given.length = 0;
});

async function made(bytes: Uint8Array): Promise<ReturnType<typeof open>> {
  const result = await makeThumbnail(bytes);
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return open(result.uri);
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

const red = [255, 0, 0, 255];
const lime = [0, 255, 0, 255];
const blue = [0, 0, 255, 255];
const white = [255, 255, 255, 255];

// The color at the middle of each quarter, from the top left, clockwise.
function quarters(
  thumbnail: ReturnType<typeof open>,
): [number[], number[], number[], number[]] {
  const { width, height } = thumbnail;
  const x = [Math.floor(width / 4), Math.floor((width * 3) / 4)] as const;
  const y = [Math.floor(height / 4), Math.floor((height * 3) / 4)] as const;
  return [
    pixel(thumbnail, x[0], y[0]),
    pixel(thumbnail, x[1], y[0]),
    pixel(thumbnail, x[1], y[1]),
    pixel(thumbnail, x[0], y[1]),
  ];
}

function expectQuarters(
  thumbnail: ReturnType<typeof open>,
  want: readonly (readonly number[])[],
): void {
  quarters(thumbnail).forEach((got, at) => {
    near(got, want[at] ?? []);
  });
}

describe("a thumbnail from an AVIF", () => {
  it.each(["8bit", "10bit", "12bit"])(
    "is a JPEG of the picture at %s",
    async (depth) => {
      const thumbnail = await made(avif(`quadrants-${depth}`));
      expect(thumbnail.mime_type).toBe("image/jpeg");
      expect([thumbnail.width, thumbnail.height]).toEqual([64, 48]);
      expectQuarters(thumbnail, [red, lime, white, blue]);
    },
  );

  it("is a PNG that keeps what is clear as clear", async () => {
    const thumbnail = await made(avif("half-clear"));
    expect(thumbnail.mime_type).toBe("image/png");
    near(pixel(thumbnail, 10, 24), red);
    expect(pixel(thumbnail, 50, 24)[3]).toBe(0);
  });

  it("is the first frame of an animated one", async () => {
    const thumbnail = await made(avif("animated"));
    expect([thumbnail.width, thumbnail.height]).toEqual([64, 48]);
    near(pixel(thumbnail, 32, 24), red);
  });

  it("is made by a decoder of its own for each picture, and the one before is gone", async () => {
    // V8 (Node 26.15.1) keeps a function, and so its decoder, in memory while it
    // compiles it in the background, and a collection doesn't wait for that.
    setFlagsFromString("--no-maglev");
    setFlagsFromString("--no-turbofan");
    onTestFinished(() => {
      setFlagsFromString("--maglev");
      setFlagsFromString("--turbofan");
    });
    await made(avif("quadrants-8bit"));
    await made(avif("quadrants-10bit"));
    expect(events).toEqual(["start", "decode", "start", "decode"]);
    expect(lingering).toEqual([0, 0]);
  });

  it("is made one at a time when several are asked for at once", async () => {
    const shapes = await Promise.all(
      ["quadrants-8bit", "half-clear", "quadrants-12bit"].map(async (name) => {
        const result = await makeThumbnail(avif(name));
        return result.ok ? result.mime_type : result.reason;
      }),
    );
    expect(shapes).toEqual(["image/jpeg", "image/png", "image/jpeg"]);
    // The witness is the mock's wait: without a turn each, the second and
    // third decoders would start before the first had decoded.
    expect(events).toEqual([
      "start",
      "decode",
      "start",
      "decode",
      "start",
      "decode",
    ]);
  });
});

describe("the file an AVIF's decoder is given", () => {
  it("is a new one of the picture's AV1 data alone", async () => {
    const file = avif("exif-orientation-6");
    await made(file);
    const [decoded] = given;
    if (decoded === undefined) throw new Error("nothing decoded");
    const top = topBoxes(decoded);
    expect(top.map((one) => one.type)).toEqual(["ftyp", "meta", "mdat"]);
    expect(Buffer.from(top[2]?.body ?? []).equals(itemPayload(file, 1))).toBe(
      true,
    );
    // The witness: the file given holds an Exif item and an irot.
    const text = (bytes: Uint8Array): string =>
      Buffer.from(bytes).toString("latin1");
    expect(text(file)).toContain("Exif");
    expect(text(file)).toContain("irot");
    expect(text(decoded)).not.toContain("Exif");
    expect(text(decoded)).not.toContain("irot");
  });

  it("has no sequence header from av1C, so a larger one there is not decoded", async () => {
    const small = avif("quadrants-8bit");
    const lies = rebuilt(small, {
      configObus: sequenceHeaderObu(payloadOf(avif("flat-10000"))),
    });
    expect(Buffer.from(lies).equals(Buffer.from(rebuilt(small)))).toBe(false);
    await made(rebuilt(small));
    await made(lies);
    expect(given[1]).toEqual(given[0]);
  });

  it("has no crop, which is not applied, though its decoder refuses this one", async () => {
    // A crop whose center falls between two pixels.
    const clap = box(
      "clap",
      ...[33, 1, 24, 1, 0, 1, 0, 1].map((n) => be(n, 4)),
    );
    const thumbnail = await made(
      rebuilt(avif("quadrants-8bit"), { more: [clap] }),
    );
    expect([thumbnail.width, thumbnail.height]).toEqual([64, 48]);
    expectQuarters(thumbnail, [red, lime, white, blue]);
    // The witness: a property the kit does not know, marked essential, is
    // refused.
    events.length = 0;
    const unknown = box("xxxx", be(0, 4));
    expect(
      await refusal(rebuilt(avif("quadrants-8bit"), { more: [unknown] })),
    ).toBe("undecodable");
    expect(events).toEqual([]);
  });

  it("has one ipma, though the file given lists each item's properties in one of its own", async () => {
    const file = avif("half-clear");
    const properties = ["ispe", "pixi", "av1C", "colr", "auxC"].map((type) =>
      propertyOf(file, type),
    );
    const color = itemPayload(file, 1);
    const alpha = itemPayload(file, 2);
    const split = assembled({
      primary: 1,
      items: [
        {
          id: 1,
          type: "av01",
          extents: [[0, color.length]],
          properties: [1, 2, 3, 4],
        },
        {
          id: 2,
          type: "av01",
          extents: [[color.length, alpha.length]],
          properties: [1, 2, 3, 5],
        },
      ],
      properties,
      references: [{ type: "auxl", from: 2, to: [1] }],
      mdat: Buffer.concat([color, alpha]),
      ipmaEach: true,
    });
    const thumbnail = await made(split);
    expect(thumbnail.mime_type).toBe("image/png");
    near(pixel(thumbnail, 10, 24), red);
    expect(pixel(thumbnail, 50, 24)[3]).toBe(0);
  });
});

describe("the AV1 data an AVIF's decoder is given", () => {
  const small = avif("quadrants-8bit");
  const payload = payloadOf(small);
  const delimiter = obuOf(payload, 2);
  const sequence = obuOf(payload, 1);
  const frame = obuOf(payload, 6);
  const decodedPayload = (): Buffer => {
    const [decoded] = given;
    if (decoded === undefined) throw new Error("nothing decoded");
    return Buffer.from(topBoxes(decoded)[2]?.body ?? []);
  };
  // ITU-T T.35 metadata (type 5) and an empty tile list (type 8).
  const metadata = Uint8Array.of(0x2a, 0x03, 0x04, 0xb5, 0x80);
  const tileList = Uint8Array.of(0x42, 0x01, 0x00);

  it("holds only the temporal delimiter, the sequence header and the frame", async () => {
    const cluttered = Buffer.concat([
      delimiter,
      sequence,
      metadata,
      sequence,
      paddingObu(40),
      frame,
      tileList,
      metadata,
      paddingObu(3),
    ]);
    // The witness: the file given holds the metadata, padding and tile list.
    expect(cluttered.equals(Buffer.from(payload))).toBe(false);
    expect(await refusal(rebuilt(small, { payload: cluttered }))).toBe("made");
    expect(decodedPayload().equals(Buffer.from(payload))).toBe(true);
  });

  it("keeps a frame written as a frame header and its tile groups", async () => {
    const file = avif("tile-groups");
    const thumbnail = await made(file);
    expect([thumbnail.width, thumbnail.height]).toEqual([128, 96]);
    expectQuarters(thumbnail, [red, lime, white, blue]);
    expect(decodedPayload().equals(Buffer.from(payloadOf(file)))).toBe(true);
  });

  it("holds a temporal delimiter with nothing in it, whatever the file's carries", async () => {
    // A megabyte of payload, and an extension byte of 0xff.
    const carrying = Buffer.concat([
      Uint8Array.of(0x12, 0x80, 0x80, 0x40),
      Buffer.alloc(2 ** 20, 0xab),
      sequence,
      frame,
    ]);
    const extended = Buffer.concat([
      Uint8Array.of(0x16, 0xff, 0x00),
      sequence,
      frame,
    ]);
    for (const data of [carrying, extended]) {
      given.length = 0;
      expect(data.equals(Buffer.from(payload))).toBe(false);
      const file = rebuilt(small, { size: [64, 48], payload: data });
      expect(await refusal(file)).toBe("made");
      expect(decodedPayload().equals(Buffer.from(payload))).toBe(true);
    }
  });

  it("is refused when a tile group follows a frame OBU, or more than 4,096 follow a frame header", async () => {
    const withGroups = payloadOf(avif("tile-groups"));
    // Empty tile groups, two bytes each; the file holds two of its own.
    const emptyGroups = (count: number): Uint8Array => {
      const groups = new Uint8Array(count * 2);
      for (let at = 0; at < groups.length; at += 2) groups[at] = 0x22;
      return groups;
    };
    for (const data of [
      [payload, emptyGroups(1)],
      [payload, emptyGroups(2 ** 19)],
      [withGroups, emptyGroups(4095)],
      [withGroups, emptyGroups(2 ** 19)],
    ]) {
      const file = rebuilt(small, { payload: Buffer.concat(data) });
      expect(await refusal(file)).toBe("undecodable");
    }
    expect(events).toEqual([]);
    // The witness: 4,096 tile groups after a frame header reach the decoder.
    await refusal(
      rebuilt(small, {
        payload: Buffer.concat([withGroups, emptyGroups(4094)]),
      }),
    );
    expect(events).toEqual(["start", "decode"]);
  });

  it("is refused when an OBU carries no size, such as a zero byte after the frame", async () => {
    const hidden = payloadOf(avif("flat-10000"));
    const zero = Uint8Array.of(0);
    for (const tail of [
      [zero],
      [zero, payload, payload, payload],
      [zero, hidden],
    ]) {
      const file = rebuilt(small, {
        payload: Buffer.concat([payload, ...tail]),
      });
      expect(await refusal(file)).toBe("undecodable");
    }
    expect(events).toEqual([]);
    // The witness: the same AV1 data without the zero byte is made.
    expect(await refusal(rebuilt(small, { payload }))).toBe("made");
  });

  it("is refused when it holds a second sequence header that differs, or a temporal delimiter after the first OBU", async () => {
    const other = sequenceHeaderObu(payloadOf(avif("quadrants-10bit")));
    const two = Buffer.concat([delimiter, sequence, other, frame]);
    const late = Buffer.concat([delimiter, sequence, frame, delimiter]);
    for (const data of [two, late]) {
      expect(await refusal(rebuilt(small, { payload: data }))).toBe(
        "undecodable",
      );
    }
    expect(events).toEqual([]);
    // The witness: the same sequence header twice is made.
    const same = Buffer.concat([delimiter, sequence, sequence, frame]);
    expect(await refusal(rebuilt(small, { payload: same }))).toBe("made");
  });
});

describe("an AVIF whose colors its decoder cannot turn into RGB", () => {
  const small = avif("quadrants-8bit");

  it.each([
    [0, true],
    [3, true],
    [8, false],
    [10, true],
    [11, true],
    [13, true],
    [14, true],
    [15, true],
    [255, true],
  ])(
    "is refused for matrix coefficients %i at 4:2:0, full range %s",
    async (matrix, fullRange) => {
      expect(await refusal(withMatrix(small, matrix, fullRange))).toBe(
        "undecodable",
      );
      expect(events).toEqual([]);
    },
  );

  // The witnesses: what libavif 1.0.1 converts is made, as an opaque JPEG.
  it.each([
    [1, false],
    [2, false],
    [4, false],
    [5, false],
    [6, false],
    [7, false],
    [8, true],
    [9, false],
    [12, false],
  ])(
    "is made for matrix coefficients %i, full range %s",
    async (matrix, fullRange) => {
      const thumbnail = await made(withMatrix(small, matrix, fullRange));
      expect(thumbnail.mime_type).toBe("image/jpeg");
    },
  );

  it("is made for matrix coefficients 0 at 4:4:4", async () => {
    const thumbnail = await made(withMatrix(avif("quadrants-12bit"), 0, true));
    expect(thumbnail.mime_type).toBe("image/jpeg");
  });

  it("is made for matrix coefficients 0 in a grey picture, as its grey", async () => {
    const thumbnail = await made(withMatrix(avif("quadrants-grey"), 0, true));
    expect(thumbnail.mime_type).toBe("image/jpeg");
    // Red, lime, white and blue as grey at BT.601, which avifenc converted by.
    expectQuarters(thumbnail, [
      [76, 76, 76, 255],
      [150, 150, 150, 255],
      white,
      [29, 29, 29, 255],
    ]);
  });

  it("is refused by the sequence header's matrix coefficients when the file has no colr", async () => {
    const file = withoutProperty(avif("ictcp-sequence"), "colr");
    expect(await refusal(file)).toBe("undecodable");
    expect(events).toEqual([]);
    // The witness: a sequence header of matrix coefficients 6 is made.
    expect(await refusal(withoutProperty(small, "colr"))).toBe("made");
  });
});

describe("an AVIF with a gain map", () => {
  it("is made from its base picture alone", async () => {
    const file = avif("gain-map");
    const thumbnail = await made(file);
    expect(thumbnail.mime_type).toBe("image/jpeg");
    expectQuarters(thumbnail, [red, lime, white, blue]);
    const [decoded] = given;
    if (decoded === undefined) throw new Error("nothing decoded");
    const text = Buffer.from(decoded).toString("latin1");
    // The witness: the file given holds the gain map, its tmap and grpl.
    for (const type of ["tmap", "grpl", "dimg"]) {
      expect(Buffer.from(file).toString("latin1")).toContain(type);
      expect(text).not.toContain(type);
    }
    expect(
      Buffer.from(topBoxes(decoded)[2]?.body ?? []).equals(
        itemPayload(file, 1),
      ),
    ).toBe(true);
  });

  it("is made with its transparency", async () => {
    const thumbnail = await made(avif("half-clear-gain-map"));
    expect(thumbnail.mime_type).toBe("image/png");
    near(pixel(thumbnail, 10, 24), red);
    expect(pixel(thumbnail, 50, 24)[3]).toBe(0);
  });
});

describe("how an AVIF is turned", () => {
  const plain = avif("quadrants-8bit");
  const turned = (
    transforms: readonly Transform[],
  ): Promise<ReturnType<typeof open>> => made(rebuilt(plain, { transforms }));

  it("is upright when it is stored as it shows", async () => {
    const thumbnail = await turned([]);
    expect([thumbnail.width, thumbnail.height]).toEqual([64, 48]);
    expectQuarters(thumbnail, [red, lime, white, blue]);
  });

  it.each([
    [1, [lime, white, blue, red]],
    [2, [white, blue, red, lime]],
    [3, [blue, red, lime, white]],
  ])(
    "turns irot %i a quarter turn anticlockwise for each step",
    async (irot, want) => {
      const thumbnail = await turned([{ irot }]);
      expect([thumbnail.width, thumbnail.height]).toEqual(
        irot === 2 ? [64, 48] : [48, 64],
      );
      expectQuarters(thumbnail, want);
    },
  );

  it("exchanges the top and bottom for imir 0 and the left and right for imir 1", async () => {
    expectQuarters(await turned([{ imir: 0 }]), [blue, white, lime, red]);
    expectQuarters(await turned([{ imir: 1 }]), [lime, red, blue, white]);
  });

  it("applies irot and imir in the order the item lists them", async () => {
    const turnThenMirror = await turned([{ irot: 1 }, { imir: 0 }]);
    const mirrorThenTurn = await turned([{ imir: 0 }, { irot: 1 }]);
    expectQuarters(turnThenMirror, [red, blue, white, lime]);
    expectQuarters(mirrorThenTurn, [white, lime, red, blue]);
  });

  it("does not apply the Exif orientation", async () => {
    const file = avif("exif-orientation-6");
    // The witness: avifenc wrote irot from the Exif orientation, and it turns.
    const withIrot = await made(file);
    expect([withIrot.width, withIrot.height]).toEqual([48, 64]);
    const exifOnly = await made(withoutProperty(file, "irot"));
    expect([exifOnly.width, exifOnly.height]).toEqual([64, 48]);
    expectQuarters(exifOnly, [red, lime, white, blue]);
  });
});

describe("an AVIF that is refused before it is decoded", () => {
  const flat = avif("flat-10000");
  const small = avif("quadrants-8bit");

  it("is one whose container claims more than 12.5 million pixels", async () => {
    expect(await refusal(flat)).toBe("too_large_dimensions");
    expect(await refusal(rebuilt(small, { size: [5000, 2501] }))).toBe(
      "too_large_dimensions",
    );
    expect(events).toEqual([]);
    // The witness: claiming exactly the limit reaches the decoder, which then
    // refuses a picture smaller than its boxes say.
    expect(maxAvifPixels).toBe(5000 * 2500);
    expect(await refusal(rebuilt(small, { size: [5000, 2500] }))).toBe(
      "undecodable",
    );
    expect(events).toEqual(["start", "decode"]);
  });

  it("is one that claims 300 by 300 and holds 10,000 by 10,000 in its AV1 data", async () => {
    const hidden = rebuilt(flat, { size: [300, 300] });
    expect(await refusal(hidden)).toBe("too_large_dimensions");
    const claimsSmallInAv1c = rebuilt(flat, {
      size: [300, 300],
      configObus: sequenceHeaderObu(payloadOf(small)),
    });
    expect(await refusal(claimsSmallInAv1c)).toBe("too_large_dimensions");
    expect(events).toEqual([]);
  });

  it("is one whose AV1 data is a little larger than its container, as undecodable", async () => {
    expect(await refusal(rebuilt(small, { size: [32, 24] }))).toBe(
      "undecodable",
    );
    expect(events).toEqual([]);
  });

  it("is one cut short anywhere", async () => {
    for (let length = 0; length < small.length; length += 1) {
      const reason = await refusal(small.slice(0, length));
      expect(["not_a_picture", "undecodable"], String(length)).toContain(
        reason,
      );
    }
    expect(events).toEqual([]);
  });

  it("is HEIC, which the kit does not decode", async () => {
    const heic = small.slice();
    heic.set(Buffer.from("heic"), 8);
    expect(await refusal(heic)).toBe("unsupported_type");
  });
});

describe("an AVIF its decoder cannot read", () => {
  it("is refused, and the pictures beside it are made", async () => {
    const small = avif("quadrants-8bit");
    const larger = rebuilt(small, { size: [128, 96] });
    const results = await Promise.all(
      [rebuilt(small), larger, small].map(refusal),
    );
    expect(results).toEqual(["made", "undecodable", "made"]);
    expect(events.filter((event) => event === "decode")).toHaveLength(3);
  });
});

describe("an AVIF in any shape but the one the kit reads", () => {
  const small = avif("quadrants-8bit");
  const payload = payloadOf(small);
  // libavif 1.0.1 refuses an item without pixi.
  const properties = [
    ispe(64, 48),
    propertyOf(small, "av1C"),
    propertyOf(small, "pixi"),
  ];
  const padded = Buffer.concat([payload, paddingObu(1000)]);
  const picture: BuiltItem = {
    id: 1,
    type: "av01",
    extents: [[0, payload.length]],
    properties: [1, 2, 3],
  };
  const still = (
    items: readonly BuiltItem[],
    mdat: Uint8Array,
    more: Partial<Parameters<typeof assembled>[0]> = {},
  ): Uint8Array => assembled({ primary: 1, items, properties, mdat, ...more });

  it("is refused when it is a grid of tiles or layered", async () => {
    expect(await refusal(avif("grid-2x2"))).toBe("undecodable");
    expect(await refusal(avif("layered-progressive"))).toBe("undecodable");
    expect(events).toEqual([]);
  });

  it("is refused when its picture is stored in several extents", async () => {
    const split = 10;
    const twoExtents = still(
      [
        {
          ...picture,
          extents: [
            [0, split],
            [split, payload.length - split],
          ],
        },
      ],
      payload,
    );
    const emptyExtent = still(
      [
        {
          ...picture,
          extents: [
            [0, payload.length],
            [0, 0],
          ],
        },
      ],
      payload,
    );
    // The witness: the same bytes in one extent.
    expect(await refusal(still([picture], payload))).toBe("made");
    events.length = 0;
    expect(await refusal(twoExtents)).toBe("undecodable");
    expect(await refusal(emptyExtent)).toBe("undecodable");
    expect(events).toEqual([]);
  });

  it("is refused when iloc lists more extents than it holds, before it lists them", async () => {
    const ilocOf = (sizes: number, items: number, extents: number): Buffer =>
      box(
        "iloc",
        be(1, 1),
        be(0, 3),
        Uint8Array.of(sizes, 0),
        be(items, 2),
        ...Array.from({ length: items }, (_, at) =>
          Buffer.concat([be(at + 1, 2), be(0, 2), be(0, 2), be(extents, 2)]),
        ),
      );
    const file = (iloc: Buffer): Uint8Array =>
      still([picture], payload, { iloc });
    expect(await refusal(file(ilocOf(0x00, 4000, 0xffff)))).toBe("undecodable");
    expect(await refusal(file(ilocOf(0x44, 1, 0xffff)))).toBe("undecodable");
    expect(events).toEqual([]);
  });

  it("is refused when it holds more than eight items", async () => {
    const junk = new Uint8Array(64).fill(0xff);
    const items = (count: number): Uint8Array =>
      still(
        [
          picture,
          ...Array.from({ length: count - 1 }, (_, at) => ({
            id: at + 2,
            type: "Exif",
            extents: [[payload.length, junk.length]] as const,
          })),
        ],
        Buffer.concat([payload, junk]),
      );
    expect(await refusal(items(8))).toBe("made");
    events.length = 0;
    expect(await refusal(items(9))).toBe("undecodable");
    expect(await refusal(items(4000))).toBe("undecodable");
    expect(events).toEqual([]);
  });

  it("is refused when iloc is version 2, or version 1 with an index or a base offset", async () => {
    // Each iloc of one item in one extent, given where `mdat`'s body starts.
    const ilocs = {
      plain: (at: number) => [
        1,
        0x4400,
        [be(1, 2), be(0, 4), be(1, 2), be(at, 4)],
      ],
      index: (at: number) => [
        1,
        0x4404,
        [be(1, 2), be(0, 4), be(1, 2), be(0, 4), be(at, 4)],
      ],
      base: (at: number) => [
        1,
        0x4440,
        [be(1, 2), be(0, 4), be(at, 4), be(1, 2), be(0, 4)],
      ],
      version2: (at: number) => [
        2,
        0x4400,
        [be(1, 4), be(0, 4), be(1, 2), be(at, 4)],
      ],
    } satisfies Record<string, (at: number) => [number, number, Buffer[]]>;
    const file = (
      iloc: (at: number) => [number, number, Buffer[]],
    ): Uint8Array => {
      const made = (at: number): Uint8Array => {
        const [version, sizes, fields] = iloc(at);
        return still([picture], payload, {
          iloc: box(
            "iloc",
            Uint8Array.of(version, 0, 0, 0, sizes >> 8, sizes & 0xff),
            be(1, 2),
            ...fields,
            be(payload.length, 4),
          ),
        });
      };
      return made(made(0).length - payload.length);
    };
    expect(await refusal(file(ilocs.plain))).toBe("made");
    events.length = 0;
    for (const iloc of [ilocs.index, ilocs.base, ilocs.version2]) {
      expect(await refusal(file(iloc))).toBe("undecodable");
    }
    expect(events).toEqual([]);
  });

  it("is refused when a reference names more than eight items, or it holds more than eight", async () => {
    const two: BuiltItem = { ...picture, id: 2 };
    const file = (iref: Uint8Array): Uint8Array =>
      still([picture, two], payload, { iref });
    const reference = (to: readonly number[]): Buffer =>
      box("cdsc", be(2, 2), be(to.length, 2), ...to.map((id) => be(id, 2)));
    const iref = (...references: readonly Uint8Array[]): Buffer =>
      box("iref", be(0, 4), ...references);
    expect(await refusal(file(iref(reference([1]))))).toBe("made");
    expect(
      await refusal(file(iref(reference(Array.from({ length: 8 }, () => 1))))),
    ).toBe("made");
    events.length = 0;
    expect(
      await refusal(file(iref(reference(Array.from({ length: 9 }, () => 1))))),
    ).toBe("undecodable");
    const nine = Array.from({ length: 9 }, () => reference([1]));
    expect(await refusal(file(iref(...nine)))).toBe("undecodable");
    // 4,000 lists of 2,000 tiles each.
    const tiles = box(
      "dimg",
      be(2, 2),
      be(2000, 2),
      ...Array.from({ length: 2000 }, () => be(1, 2)),
    );
    const many = Array.from({ length: 4000 }, () => tiles);
    expect(await refusal(file(iref(...many)))).toBe("undecodable");
    expect(events).toEqual([]);
  });

  describe("with a transparency", () => {
    const auxC = propertyOf(avif("half-clear"), "auxC");
    const withAlpha = (options: {
      readonly auxC?: Uint8Array;
      readonly alpha?: readonly (readonly [number, number])[];
      readonly mdat?: Uint8Array;
      readonly sizes?: readonly Uint8Array[];
      readonly references?: Parameters<typeof assembled>[0]["references"];
    }): Uint8Array =>
      assembled({
        primary: 1,
        items: [
          {
            id: 1,
            type: "av01",
            extents: [[0, padded.length]],
            properties: [1, 2, 3],
          },
          {
            id: 2,
            type: "av01",
            extents: options.alpha ?? [[padded.length, padded.length]],
            properties: [options.sizes === undefined ? 1 : 5, 2, 3, 4],
          },
          {
            id: 3,
            type: "av01",
            extents: [[padded.length, padded.length]],
            properties: [1, 2, 3, 4],
          },
        ],
        properties: [
          ...properties,
          options.auxC ?? auxC,
          ...(options.sizes ?? []),
        ],
        references: options.references ?? [{ type: "auxl", from: 2, to: [1] }],
        mdat: options.mdat ?? Buffer.concat([padded, padded]),
      });

    it("is made when the transparency has bytes of its own", async () => {
      expect(await refusal(withAlpha({}))).toBe("made");
    });

    it("is refused when its auxC is longer than an alpha URN, and the URN is not read", async () => {
      const long = box(
        "auxC",
        be(0, 4),
        Buffer.alloc(200_000, "a"),
        Uint8Array.of(0),
      );
      expect(await refusal(withAlpha({ auxC: long }))).toBe("undecodable");
      expect(events).toEqual([]);
    });

    it("is refused when the transparency reads the picture's bytes again", async () => {
      const again = withAlpha({ alpha: [[0, padded.length]], mdat: padded });
      expect(await refusal(again)).toBe("undecodable");
      expect(events).toEqual([]);
    });

    it("is refused when it has two, or one of another size or of another item", async () => {
      const two = withAlpha({
        references: [
          { type: "auxl", from: 2, to: [1] },
          { type: "auxl", from: 3, to: [1] },
        ],
      });
      const ofAnother = withAlpha({
        references: [{ type: "auxl", from: 2, to: [3] }],
      });
      const larger = withAlpha({ sizes: [ispe(128, 96)] });
      const ofTwo = withAlpha({
        references: [{ type: "auxl", from: 2, to: [1, 3] }],
      });
      for (const file of [two, ofAnother, larger, ofTwo]) {
        expect(await refusal(file)).toBe("undecodable");
      }
      expect(events).toEqual([]);
    });

    it("is refused as too large when its transparency claims more than 12.5 million pixels", async () => {
      expect(await refusal(withAlpha({ sizes: [ispe(5000, 2501)] }))).toBe(
        "too_large_dimensions",
      );
      expect(events).toEqual([]);
    });
  });

  it("is refused when its extent reads past the end of the file", async () => {
    const past = still(
      [{ ...picture, extents: [[0, padded.length + 1000]] }],
      padded,
    );
    // The witness: the padding is no harm to the decoder.
    expect(
      await refusal(
        still([{ ...picture, extents: [[0, padded.length]] }], padded),
      ),
    ).toBe("made");
    events.length = 0;
    expect(await refusal(past)).toBe("undecodable");
    expect(events).toEqual([]);
  });

  it("is refused when its item holds more than one frame", async () => {
    const frame = obuOf(payload, 6);
    const frames = (count: number): Uint8Array =>
      rebuilt(small, {
        payload: Buffer.concat([
          payload,
          ...Array.from({ length: count - 1 }, () => frame),
        ]),
      });
    expect(await refusal(frames(2))).toBe("undecodable");
    expect(await refusal(frames(3000))).toBe("undecodable");
    expect(events).toEqual([]);
    // The witness: one frame reaches the decoder.
    await refusal(frames(1));
    expect(events).toEqual(["start", "decode"]);
  });

  it("is refused when its AV1 data is many OBUs of padding and no frame", async () => {
    const paddings = (count: number): Uint8Array[] =>
      Array.from({ length: count }, () => paddingObu(3));
    // The witness: padding beside a frame is no harm to the decoder.
    expect(
      await refusal(
        rebuilt(small, { payload: Buffer.concat([payload, ...paddings(200)]) }),
      ),
    ).toBe("made");
    events.length = 0;
    const noFrame = rebuilt(small, {
      payload: Buffer.concat([
        sequenceHeaderObu(payload),
        ...paddings(100_000),
      ]),
    });
    expect(await refusal(noFrame)).toBe("undecodable");
    expect(events).toEqual([]);
  });
});
