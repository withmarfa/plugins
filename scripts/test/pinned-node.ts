import { realpath } from "node:fs/promises";
import { nodeFor, platformOf, readPin } from "../node-pin.js";

// The first run downloads the archive, about 50 MB.
export const pinnedNodeTimeout = 300_000;

let found: Promise<string> | undefined;

// The sandbox lets a connector read only the Node binary it names, so a Node
// that loads `libnode` from beside it, as Homebrew's does, cannot start in it.
export function pinnedNode(): Promise<string> {
  found ??= (async () => {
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
  })();
  return found;
}
