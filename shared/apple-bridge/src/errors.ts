import { SettingsRefused } from "@withmarfa/connector";
import { keySetting } from "./port.js";

// A bridge's message is shown to the owner as it is, within the 500 characters
// the kit keeps of a condition.
const longest = 500;

export function brief(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= longest ? one : `${one.slice(0, longest - 1)}…`;
}

/**
 * The bridge could not read the app, or signed a refusal of a write. Nothing
 * was read or written, so a run that throws it archives nothing. Any message
 * is the bridge's own, or this package's, and holds no key.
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
 * The bridge has nothing at the target: a reminder or list that is gone, or a
 * route it does not serve. Nothing was written.
 */
export class BridgeNotFound extends BridgeUnavailable {
  override name = "BridgeNotFound";
}

/**
 * The bridge no longer holds the snapshot a page of a read belongs to, so the
 * read starts again from its first page.
 */
export class BridgeSnapshotExpired extends BridgeUnavailable {
  override name = "BridgeSnapshotExpired";

  constructor(message: string) {
    super(message, "snapshot_expired", true);
  }
}

/**
 * The reminder or list changed since the connector read it, so the bridge
 * wrote nothing. It carries the one the bridge holds now.
 */
export class BridgeConflict extends Error {
  override name = "BridgeConflict";

  constructor(
    message: string,
    readonly reminder: unknown,
    readonly list: unknown,
  ) {
    super(brief(message));
  }
}

/**
 * The bridge will not make this write, and wrote nothing: `code` is the
 * bridge's, such as `shared_list`, or `too_large` for a body this package
 * refused before it sent anything.
 */
export class BridgeRejected extends Error {
  override name = "BridgeRejected";

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(brief(message));
  }
}

/**
 * No signed answer says whether the write was made: it may be in the app or
 * not. Never agree it as not made; ask again with the same `request`.
 */
export class BridgeOutcomeUnknown extends Error {
  override name = "BridgeOutcomeUnknown";
  /**
   * The identifier the app holds for what a create made, where the bridge's
   * signed `504 outcome_unknown` names one.
   */
  readonly id: string | undefined;

  constructor(message?: string, options?: { cause?: unknown; id?: string }) {
    super(
      brief(
        message ??
          "The Apple bridge did not say whether it made the change, so it may or may not be in the app.",
      ),
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.id = options?.id;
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

/**
 * The bridge is not listening, or did not answer a read in time. Thrown for a
 * write only where nothing was sent.
 */
export class BridgeUnreachable extends Error {
  override name = "BridgeUnreachable";

  constructor(
    port: number,
    options: {
      readonly cause: unknown;
      /** Its connector host did not tell it the port. */
      readonly untold: boolean;
    },
  ) {
    super(
      `The Apple bridge isn't running on this Mac, or isn't listening on port ${String(port)}.${
        options.untold
          ? " If you set the bridge to another port, update the connector host on this Mac with `marfa-connector-host update`, so that it tells this plugin the port."
          : ""
      }`,
      { cause: options.cause },
    );
  }
}

/** Whether an error of a write proves that the bridge wrote nothing. */
export const wroteNothing = (error: unknown): boolean =>
  error instanceof BridgeUnavailable ||
  error instanceof BridgeConflict ||
  error instanceof BridgeRejected ||
  error instanceof BridgeUnreachable;

export function approveMessage(plugin: string, port: number): string {
  return `The Apple bridge refused this plugin's key, or whatever answers on port ${String(port)} is not the bridge. Run \`apple-bridge approve ${plugin} | marfa plugins secret ${plugin} ${keySetting}\` to give ${plugin} a new key, and check that the bridge is the program on that port.`;
}
