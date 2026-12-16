import { createGzip } from "node:zlib";

/** Zeros, gzipped: a few hundred KiB on the wire for every 256 MiB inside. */
export async function gzipBomb(bytes: number): Promise<Buffer> {
  const gzip = createGzip({ level: 9 });
  const chunks: Buffer[] = [];
  gzip.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise((ended) => gzip.on("end", ended));
  const zeros = Buffer.alloc(16 * 1024 * 1024);
  for (let written = 0; written < bytes; written += zeros.byteLength) {
    if (!gzip.write(zeros)) {
      await new Promise((drained) => gzip.once("drain", drained));
    }
  }
  gzip.end();
  await done;
  return Buffer.concat(chunks);
}
