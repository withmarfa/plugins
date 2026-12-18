import { setFlagsFromString } from "node:v8";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { makeThumbnail as MakeThumbnail } from "../src/thumbnails.js";
import { avif } from "./avif-fixtures.js";

const gc = vi.hoisted(() => ({ refused: false }));
const decoding = vi.hoisted(() => ({
  throws: undefined as Error | undefined,
  grows: undefined as number | undefined,
  // Decodes on after a refused growth, as a decoder that ignores it might.
  ignoresRefusal: false,
}));

// The kit exposes V8's collector through this flag; refusing it makes every
// collection after an AVIF throw.
vi.mock("node:v8", async (original) => {
  const real = await original<typeof import("node:v8")>();
  return {
    ...real,
    setFlagsFromString(flags: string): void {
      if (gc.refused && flags === "--expose-gc") throw new Error("refused");
      real.setFlagsFromString(flags);
    },
  };
});

interface Decoder {
  decode(data: Uint8Array, bitDepth: number): unknown;
}

interface Options {
  instantiateWasm(imports: object, done: (instance: unknown) => void): unknown;
}

type Functions = Record<string, unknown>;

// With `decoding.grows` set, the decoder first asks for that much heap through
// the growth the kit hands it, and fails as libavif 1.0.1 does when refused.
vi.mock("@jsquash/avif/codec/dec/avif_dec.js", async (original) => {
  const real = (
    await original<{ default: (options: Options) => Promise<Decoder> }>()
  ).default;
  return {
    default: async (options: Options): Promise<Decoder> => {
      let grow: (size: number) => unknown = () => true;
      const instantiate = options.instantiateWasm.bind(options);
      options.instantiateWasm = (imports, done) => {
        // Found by name before the kit puts its watch, which has none, in place.
        const found = Object.values(imports as Record<string, Functions>)
          .flatMap((functions) =>
            Object.entries(functions).map(([name, one]) => ({
              functions,
              name,
              one,
            })),
          )
          .find(
            ({ one }) =>
              typeof one === "function" &&
              one.name === "_emscripten_resize_heap",
          );
        const exports = instantiate(imports, done);
        if (found !== undefined) {
          grow = found.functions[found.name] as (size: number) => unknown;
        }
        return exports;
      };
      const decoder = await real(options);
      const decode = decoder.decode.bind(decoder);
      decoder.decode = (data, bitDepth) => {
        if (decoding.throws !== undefined) throw decoding.throws;
        if (
          decoding.grows !== undefined &&
          grow(decoding.grows) !== true &&
          !decoding.ignoresRefusal
        ) {
          return null;
        }
        return decode(data, bitDepth);
      };
      return decoder;
    },
  };
});

// `@types/node` 22 declares no `WebAssembly`.
const { WebAssembly: wasm } = globalThis as unknown as {
  WebAssembly: { compile(bytes: ArrayBuffer): Promise<object> };
};

let makeThumbnail: typeof MakeThumbnail;

// The kit keeps its compiled decoder and its collector for the process, so
// each test starts from a fresh copy of the module.
beforeEach(async () => {
  vi.resetModules();
  ({ makeThumbnail } = await import("../src/thumbnails.js"));
});

afterEach(() => {
  gc.refused = false;
  decoding.throws = undefined;
  decoding.grows = undefined;
  decoding.ignoresRefusal = false;
  vi.restoreAllMocks();
  // The most a 32-bit WebAssembly memory can hold, 4 GiB, which no test here
  // reaches; the flag is the process's, shared with the other test files.
  setFlagsFromString("--wasm-max-mem-pages=65536");
});

async function result(name: string): Promise<string> {
  const made = await makeThumbnail(avif(name));
  return made.ok ? "made" : made.reason;
}

describe("AVIF after a failure", () => {
  it("is made when collecting the decoder before it failed", async () => {
    gc.refused = true;
    expect(await result("quadrants-8bit")).toBe("made");
    expect(await result("quadrants-8bit")).toBe("made");
  });

  it("is made when compiling the decoder failed the time before", async () => {
    vi.spyOn(wasm, "compile").mockRejectedValueOnce(
      new RangeError("WebAssembly.compile(): Out of memory"),
    );
    expect(await result("quadrants-8bit")).toBe("out_of_memory");
    expect(await result("quadrants-8bit")).toBe("made");
  });

  it("is out_of_memory when the process has no memory for a decoder, and made once it has", async () => {
    // Fewer pages than the decoder starts with.
    setFlagsFromString("--wasm-max-mem-pages=100");
    expect(await result("quadrants-8bit")).toBe("out_of_memory");
    setFlagsFromString("--wasm-max-mem-pages=65536");
    expect(await result("quadrants-8bit")).toBe("made");
  });

  it("is out_of_memory when JavaScript cannot hold what the decoder copies out, and made once it can", async () => {
    // What V8 throws when it cannot allocate the picture's RGBA.
    decoding.throws = new RangeError("Array buffer allocation failed");
    expect(await result("quadrants-8bit")).toBe("out_of_memory");
    // The witness: any other failure of the decoder is undecodable.
    decoding.throws = new Error("unreachable");
    expect(await result("quadrants-8bit")).toBe("undecodable");
    decoding.throws = undefined;
    expect(await result("quadrants-8bit")).toBe("made");
  });

  it("is too_large_dimensions when the decoder asks for more than 1,280 MiB, and made when it asks for that", async () => {
    const cap = 1280 * 2 ** 20;
    decoding.grows = cap + 2 ** 16;
    expect(await result("quadrants-8bit")).toBe("too_large_dimensions");
    decoding.grows = cap;
    expect(await result("quadrants-8bit")).toBe("made");
  });

  it("is refused when a growth was refused, though the decoder gives a picture", async () => {
    decoding.ignoresRefusal = true;
    decoding.grows = 1280 * 2 ** 20 + 2 ** 16;
    expect(await result("quadrants-8bit")).toBe("too_large_dimensions");
    // About 19 MiB, so the 200 MiB asked for below the cap cannot be had.
    setFlagsFromString("--wasm-max-mem-pages=300");
    decoding.grows = 200 * 2 ** 20;
    expect(await result("quadrants-8bit")).toBe("out_of_memory");
    // The witness: a growth that is given leaves the picture made.
    setFlagsFromString("--wasm-max-mem-pages=65536");
    expect(await result("quadrants-8bit")).toBe("made");
  });

  it("is out_of_memory when the decoder cannot grow to the picture, and made once it can", async () => {
    // About 19 MiB: enough for 64 by 48, not for 3,000 by 3,000.
    setFlagsFromString("--wasm-max-mem-pages=300");
    expect(await result("quadrants-8bit")).toBe("made");
    expect(await result("flat-3000")).toBe("out_of_memory");
    setFlagsFromString("--wasm-max-mem-pages=65536");
    expect(await result("flat-3000")).toBe("made");
  });
});
