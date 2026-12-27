import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { png, scene } from "../../../kit/test/picture-fixtures.js";
import { lastPart, quietRun } from "../../../kit/test/quiet-run.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { stubKey } from "../../../scripts/proof/apple-bridge-stub.js";
import { connector } from "../src/definition.js";
import {
  MusicStub,
  type StubAlbum,
  type StubSong,
} from "../../../scripts/proof/apple-music-stub.js";
import { coreTypes, edges, types } from "./world.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

quietRun({
  sizes: [20, 420],
  async hold(size) {
    const marfa = await new ScriptedServer("apple-music", {
      types,
      edges,
    }).start();
    coreTypes(marfa);
    marfa.install(connector());
    const bridge = await new MusicStub().start();
    const artwork = png(scene(32, 32));
    const albums: StubAlbum[] = [];
    for (let at = 0; at < Math.max(1, size / 10); at += 1)
      albums.push(bridge.album(`Album ${String(at)}`, { artwork }));
    const songs: StubSong[] = [];
    for (let at = 0; at < size; at += 1)
      songs.push(
        bridge.song(`Song ${String(at)}`, albums[at % albums.length] ?? null, {
          trackNumber: Math.floor(at / albums.length) + 1,
          favorite: at % 7 === 0,
          rating: at % 5 === 0 ? 80 : null,
        }),
      );
    const folder = bridge.folder("Mixes");
    bridge.playlist("Morning", songs.slice(0, size / 2), {
      folder: folder.id,
    });
    bridge.playlist("Evening", songs.slice(size / 4));
    bridge.playlist("Smart", songs.slice(0, 5), {
      kind: "smart",
    });
    return {
      marfa,
      remove(_kind, id) {
        const named = lastPart(id);
        bridge.songs.delete(named);
        bridge.albums.delete(named);
        bridge.playlists.delete(named);
        bridge.folders.delete(named);
        const other = [...bridge.albums.keys()][0];
        for (const song of bridge.songs.values())
          if (song.album === named && other !== undefined) song.album = other;
        for (const list of bridge.playlists.values()) {
          if (list.folder === named) list.folder = null;
          list.entries = list.entries.filter((one) => one !== named);
        }
      },
      async run() {
        await run("node", [built, "--once"], {
          env: marfa.processEnv({
            PATH: process.env["PATH"],
            MARFA_API_URL: marfa.url,
            MARFA_API_KEY: marfa.key,
            apple_bridge_key: stubKey,
            MARFA_APPLE_BRIDGE_PORT: bridge.port,
          }),
        });
      },
      async stop() {
        await marfa.stop();
        await bridge.close();
      },
    };
  },
});
