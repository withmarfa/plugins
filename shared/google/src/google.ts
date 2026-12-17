import {
  SettingsRefused,
  Unreachable,
  type AccessToken,
  type Log,
  type Secret,
  type State,
} from "@withmarfa/connector";
import { accountCondition, scopeCondition } from "./conditions.js";
import {
  settings,
  trusts,
  type GoogleOptions,
  type Settings,
} from "./endpoints.js";
import { GoogleError } from "./errors.js";
import { grantFor, type Grant } from "./grant.js";
import { parseJson, sendAuthorized } from "./http.js";

/**
 * What a run hands a Google connector. A run's context also has `forScope`,
 * `held` and `hints`, with which the first run keeps the account; `onChange`,
 * `remake` and `preflight` only check against an account a run kept.
 *
 * A context from `forScope` has `held` without `forScope`, cannot keep the
 * account, and is refused.
 */
export interface GoogleContext {
  readonly accessToken: () => Promise<AccessToken>;
  readonly signal: AbortSignal;
  readonly state: Pick<State, "get">;
  readonly log: Pick<Log, "info" | "warn" | "condition">;
  readonly secret: Secret;
  readonly forScope?:
    | ((scope: string) => {
        readonly state: {
          checkpoint(
            key: string,
            value: unknown,
          ): Promise<{ committed: boolean; reason?: string }>;
        };
      })
    | undefined;
  readonly held?:
    | ((
        type: string,
        options: { state: "any" },
      ) => Promise<
        readonly {
          readonly source: string;
          readonly source_id?: string | undefined;
        }[]
      >)
    | undefined;
  readonly hints?: unknown;
}

export interface GoogleNeeds {
  readonly plugin: string;
  /**
   * Only rows written under this source hold the account in their `source_id`.
   */
  readonly source: string;
  readonly scopes: readonly string[];
  /**
   * Read where no account is kept, so rows from another account are not taken
   * over.
   */
  readonly types: readonly string[];
}

export interface Access {
  /** The account's stable `sub`; put it in each `source_id` as `<sub>:<id>`. */
  readonly account: string;
  readonly granted: readonly string[] | undefined;
  readonly missing: readonly string[];
  has(scope: string): boolean;
}

const accountKey = "google_account";
const accountScope = "google:account";

/**
 * Where Google said which scopes it holds nowhere, none is known to be missing.
 */
export function missingScopes(
  granted: ReadonlySet<string> | undefined,
  wanted: readonly string[],
): string[] {
  if (granted === undefined) return [];
  return wanted.filter((scope) => !granted.has(scope));
}

function otherAccount(plugin: string): GoogleError {
  return new GoogleError(
    "the grant belongs to a different Google account than this connector's rows",
    "account",
    { condition: accountCondition(plugin) },
  );
}

function fromAnother(
  row: { readonly source: string; readonly source_id?: string | undefined },
  source: string,
  sub: string,
): boolean {
  const sourceId = row.source_id;
  if (row.source !== source || sourceId === undefined) return false;
  const at = sourceId.indexOf(":");
  return at > 0 && sourceId.slice(0, at) !== sub;
}

/**
 * A connector's Google sign-in for one run. The grant lives as long as the
 * process, so a refreshed token is reused and a grant Google ended stays ended.
 */
export function connectGoogle(
  context: GoogleContext,
  needs: GoogleNeeds,
  options?: GoogleOptions,
): Google {
  const { plugin, source, scopes, types } = needs;
  if (plugin === "") {
    throw new Error(
      "a Google connector declares its plugin name, which its conditions tell the owner to sign in",
    );
  }
  if (
    scopes.length === 0 ||
    scopes.some((scope) => scope === "" || /\s/.test(scope))
  ) {
    throw new Error(
      "a Google connector declares each scope it needs, without spaces",
    );
  }
  if (types.length === 0 || types.includes("")) {
    throw new Error(
      "a Google connector declares its own types, whose rows hold the account",
    );
  }
  if (source === "") {
    throw new Error(
      "a Google connector declares its source, under which its rows hold the account",
    );
  }
  if (context.held !== undefined && context.forScope === undefined) {
    throw new Error(
      "connectGoogle takes the run's own context, not one from forScope, which cannot keep the Google account",
    );
  }
  const used = settings(plugin, options);
  return new Google(
    context,
    source,
    [...new Set(scopes)],
    [...new Set(types)],
    used,
    grantFor(used),
  );
}

function trusted(input: string | URL, used: Settings): URL {
  const url = new URL(input);
  if (!trusts(url, used.endpoints)) {
    throw new Error(`will not send a Google access token to ${url.origin}`);
  }
  return url;
}

/**
 * What a `changed` hands `readForChanged`: the look's own token door and signal.
 */
export type GoogleLook = Pick<GoogleContext, "accessToken" | "signal">;

/**
 * The JSON Google answered to a GET from a look between runs, `undefined` for
 * an empty body. Sends the token only to Google's own hosts, and sends once
 * more with a new token on a 401. Throws a `GoogleError` for a non-success, and
 * raises no condition, keeps no account and reads no state, so it checks nothing
 * a run checks.
 */
export async function readForChanged(
  look: GoogleLook,
  plugin: string,
  url: string | URL,
  options?: GoogleOptions,
): Promise<unknown> {
  const used = settings(plugin, options);
  const target = trusted(url, used);
  const grant = grantFor(used);
  return parseJson(
    used,
    await sendAuthorized(
      used,
      look.signal,
      (stale) => grant.look(look, stale),
      target,
      {},
    ),
  );
}

export class Google {
  private checked: Promise<string> | undefined;

  constructor(
    private readonly context: GoogleContext,
    private readonly source: string,
    private readonly wanted: readonly string[],
    private readonly types: readonly string[],
    private readonly settings: Settings,
    private readonly grant: Grant,
  ) {}

  /**
   * Refreshes the access token if need be and checks the grant. Throws, after
   * raising its condition, where Google no longer accepts the grant or the
   * account differs, so call it before reading or writing. A missing scope raises
   * one condition each and is listed in `missing`.
   */
  async ready(): Promise<Access> {
    const { grant, context } = this;
    await this.guarded(() => grant.token(this));
    const account = await this.account();
    const missing = missingScopes(grant.scopes, this.wanted);
    for (const scope of missing) {
      const condition = scopeCondition(this.settings.plugin, scope);
      context.log.condition(condition.key, condition.message);
    }
    if (grant.scopes === undefined) {
      context.log.warn(
        "Google did not say which permissions the grant holds, so they are not checked here",
      );
    }
    const held = grant.scopes;
    return {
      account,
      granted: held === undefined ? undefined : [...held],
      missing,
      has: (scope) => !missing.includes(scope),
    };
  }

  /**
   * Sends a request with the access token, within the run's signal and a time
   * limit, once the account is checked. A 401 refreshes the token and sends once
   * more; any other answer is returned as it is.
   */
  async fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const url = trusted(input, this.settings);
    await this.account();
    return this.guarded(() => this.request(url, init));
  }

  /**
   * The JSON Google answered, `undefined` for an empty body. Throws a
   * `GoogleError` for a non-success.
   */
  async json(input: string | URL, init: RequestInit = {}): Promise<unknown> {
    return this.parsed(await this.fetch(input, init));
  }

  get accessToken(): () => Promise<AccessToken> {
    return this.context.accessToken;
  }

  get signal(): AbortSignal {
    return this.context.signal;
  }

  get secret(): Secret {
    return this.context.secret;
  }

  // Checked once per handle before anything else is sent, against the kept
  // account or, where none is kept, the rows held, and kept before a row is
  // written. A failed check is made again on the next call.
  private account(): Promise<string> {
    this.checked ??= this.guarded(() => this.check()).catch(
      (error: unknown) => {
        this.checked = undefined;
        throw error;
      },
    );
    return this.checked;
  }

  private async check(): Promise<string> {
    const { grant, context } = this;
    await grant.token(this);
    const sub = grant.sub ?? (await this.userinfo());
    const kept = context.state.get(accountKey);
    if (typeof kept === "string") {
      if (kept !== sub) throw otherAccount(this.settings.plugin);
      return sub;
    }
    const { forScope, held } = context;
    if (forScope === undefined || held === undefined) {
      throw new Unreachable(
        "no Google account is kept for this connector yet, so nothing is sent to Google until a run has checked the account and kept it",
        { scope: accountScope },
      );
    }
    if (context.hints !== undefined) {
      throw new Error(
        "no Google account is kept for this connector yet, and a run started between scheduled runs cannot keep one, so the next scheduled run keeps it",
      );
    }
    for (const type of this.types) {
      const rows = await held(type, { state: "any" });
      if (rows.some((row) => fromAnother(row, this.source, sub))) {
        throw otherAccount(this.settings.plugin);
      }
    }
    const saved = await forScope(accountScope).state.checkpoint(
      accountKey,
      sub,
    );
    if (!saved.committed) {
      throw new Error(
        `the Google account could not be kept before anything was written (${saved.reason ?? "not committed"}), so nothing was read`,
      );
    }
    return sub;
  }

  private request(url: URL, init: RequestInit): Promise<Response> {
    return sendAuthorized(
      this.settings,
      this.context.signal,
      (stale) => this.grant.token(this, stale),
      url,
      init,
    );
  }

  private parsed(response: Response): Promise<unknown> {
    return parseJson(this.settings, response);
  }

  private async userinfo(): Promise<string> {
    const body = await this.parsed(
      await this.request(new URL(this.settings.endpoints.userinfo), {}),
    );
    const sub: unknown =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "sub")
        : undefined;
    if (typeof sub !== "string" || sub === "") {
      throw new GoogleError(
        "Google did not say which Google account this is",
        "refused",
      );
    }
    this.grant.sub = sub;
    return sub;
  }

  // Raises the condition of an error that carries one, then rethrows it. One
  // only the owner can mend (a refused token or client, a grant for another
  // account) is rethrown as `SettingsRefused`, so the connector stops until they
  // act.
  private async guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof GoogleError && error.condition !== undefined) {
        this.context.log.condition(
          error.condition.key,
          error.condition.message,
        );
      }
      if (
        error instanceof GoogleError &&
        (error.kind === "sign-in" ||
          error.kind === "reconnect" ||
          error.kind === "client" ||
          error.kind === "account")
      ) {
        throw new SettingsRefused(error.condition?.message ?? error.message, {
          cause: error,
        });
      }
      throw error;
    }
  }
}
