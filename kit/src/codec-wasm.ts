import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

/**
 * The WebAssembly of the picture codecs, as each codec takes it. From the
 * package on the disk here; a connector bundle carries the bytes instead,
 * because the host gives a connector no file to read
 * (`scripts/bundle-connectors.ts` swaps this module).
 */
function wasm(path: string): ArrayBuffer {
  const bytes = readFileSync(createRequire(import.meta.url).resolve(path));
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  );
}

export const webpDecoderWasm = (): ArrayBuffer =>
  wasm("@jsquash/webp/codec/dec/webp_dec.wasm");

export const jpegDecoderWasm = (): ArrayBuffer =>
  wasm("@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm");

export const jpegEncoderWasm = (): ArrayBuffer =>
  wasm("@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm");
