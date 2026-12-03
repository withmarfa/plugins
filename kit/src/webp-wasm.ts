import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

/**
 * The WebAssembly of the WebP decoder, as the decoder takes it. From the
 * package on the disk here; a connector bundle carries the bytes instead,
 * because the host gives a connector no file to read
 * (`scripts/bundle-connectors.ts` swaps this module).
 */
export function webpDecoderWasm(): ArrayBuffer {
  const bytes = readFileSync(
    createRequire(import.meta.url).resolve(
      "@jsquash/webp/codec/dec/webp_dec.wasm",
    ),
  );
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  );
}
