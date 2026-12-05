import { SettingsRefused } from "@withmarfa/connector";

export const keySetting = "apple_bridge_key";
export const portSetting = "apple_bridge_port";

// A bridge's message is shown to the owner as it is, within the 500 characters
// the kit keeps of a condition.
const longest = 500;

export function brief(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= longest ? one : `${one.slice(0, longest - 1)}…`;
}

/**
 * The bridge could not read the app. Nothing was read, so a run that throws it
 * archives nothing. Any message is the bridge's own, or this package's, and
 * holds no key.
 */
export class BridgeUnavailable extends Error {
  override name = "BridgeUnavailable";

  constructor(
    message: string,
    /** The bridge's `reason`. */
    readonly reason: string,
    /** Whether the same request may succeed soon. */
    readonly retry = false,
  ) {
    super(brief(message));
  }
}

/**
 * The Apple accounts on this Mac are not the ones this connector read from
 * before. Only the owner can confirm the change, so the process exits 4 and
 * waits for the settings to change. Nothing was read, so a run that throws it
 * archives nothing.
 */
export class AccountsChanged extends SettingsRefused {
  override name = "AccountsChanged";
  readonly reason = "account_changed";

  constructor(message: string) {
    super(brief(message));
  }
}

/**
 * Something answered on the port that is not the Apple bridge, or answered
 * without a signature the key makes.
 */
export class NotTheBridge extends Error {
  override name = "NotTheBridge";

  constructor(port: number, why: string) {
    super(
      `${why} The program on port ${String(port)} may not be the Apple bridge, so its answer was ignored.`,
    );
  }
}

/**
 * The bridge or whatever holds its port refuses this plugin's key. Only the
 * owner can mend it, so the process exits 4 and waits for the settings to
 * change.
 */
export class BridgeRefused extends SettingsRefused {
  override name = "BridgeRefused";
}

/** The bridge is not listening, or did not answer in time. */
export class BridgeUnreachable extends Error {
  override name = "BridgeUnreachable";

  constructor(port: number, options?: { cause: unknown }) {
    super(
      `The Apple bridge isn't running on this Mac, or isn't listening on port ${String(port)}.`,
      options,
    );
  }
}

export function approveMessage(plugin: string, port: number): string {
  return `The Apple bridge refused this plugin's key, or whatever answers on port ${String(port)} is not the bridge. Run \`apple-bridge approve ${plugin} | marfa plugins secret ${plugin} ${keySetting}\` to give ${plugin} a new key, and check that the bridge is the program on that port.`;
}
