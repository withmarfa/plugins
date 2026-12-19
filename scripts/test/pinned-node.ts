import { realpath } from "node:fs/promises";
import { nodeFor, platformOf, readPin } from "../node-pin.js";

// The first run downloads the pinned archive, about 60 MB.
export const pinnedNodeTimeout = 300_000;

// The sandbox lets a connector read only the Node binary it names, by its real
// path, so a Node that loads `libnode` from beside it, as Homebrew's does,
// cannot start in it.
export async function pinnedNode(): Promise<string> {
  const pin = await readPin();
  const platform = platformOf(`${process.platform}-${process.arch}`);
  try {
    return await realpath((await nodeFor(platform, pin)).node);
  } catch (cause) {
    throw new Error(
      `The sandbox tests run the Node the connector host carries, v${pin.version} for ${platform}, and it could not be fetched from nodejs.org and checked against host/node.json: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}
