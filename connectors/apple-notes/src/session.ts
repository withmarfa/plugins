import {
  BridgeUnavailable,
  connectBridge,
  guardAccounts,
  type Bridge,
} from "@withmarfa/apple-bridge";
import type { SettingValues, State } from "@withmarfa/connector";
import { readLibrary, type Library } from "./library.js";
import { name, type Settings } from "./settings.js";

interface SessionContext {
  readonly env: SettingValues<Settings>;
  readonly signal: AbortSignal;
  readonly state: State;
  readonly waitUntil: (retryAt: string) => Promise<void>;
}

// The bridge answers `store_busy` with `retry` while it hashes the files of a
// large library, which the first read of one waits on.
const busyTries = 5;
const busyWaitMs = 20_000;

// One run's view of Notes: the bridge the run reads through, and the library
// as read, held to the accounts the owner last confirmed.
export class Session {
  readonly bridge: Bridge;

  constructor(private readonly context: SessionContext) {
    this.bridge = connectBridge({
      plugin: name,
      key: context.env.apple_bridge_key,
      port: context.env.apple_bridge_port,
      signal: context.signal,
    });
  }

  async read(): Promise<Library> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const library = await readLibrary(this.bridge);
        guardAccounts(
          this.context.state,
          library.accounts,
          this.context.env,
          name,
        );
        return library;
      } catch (error) {
        if (
          !(error instanceof BridgeUnavailable) ||
          !error.retry ||
          attempt >= busyTries
        )
          throw error;
        await this.context.waitUntil(
          new Date(Date.now() + busyWaitMs).toISOString(),
        );
      }
    }
  }
}
