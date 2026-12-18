import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  makeThumbnail,
  maxAvifPixels,
  type ThumbnailRefusal,
} from "../src/thumbnails.js";
import {
  avif,
  payloadOf,
  rebuilt,
  sequenceHeaderObu,
  withoutProperty,
  type Transform,
} from "./avif-fixtures.js";
import { open, pixel } from "./picture-fixtures.js";

interface Decoder {
  decode(data: Uint8Array, bitDepth: number): unknown;
}

const events: string[] = [];
const decoders: WeakRef<Decoder>[] = [];
let lingering: number[] = [];

// Each decoder the kit starts is recorded, with how many of the ones before it
// are still in memory, and so is each picture it decodes.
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

  it("is one whose av1C holds a sequence header larger than its container", async () => {
    const lies = rebuilt(small, {
      configObus: sequenceHeaderObu(payloadOf(flat)),
    });
    expect(await refusal(lies)).toBe("too_large_dimensions");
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
    const noFrame = rebuilt(small, {
      payload: sequenceHeaderObu(payloadOf(small)),
    });
    const results = await Promise.all(
      [rebuilt(small), noFrame, small].map(refusal),
    );
    expect(results).toEqual(["made", "undecodable", "made"]);
    expect(events.filter((event) => event === "decode")).toHaveLength(3);
  });
});
