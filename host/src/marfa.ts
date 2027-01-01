import { createHash } from "node:crypto";
import {
  CONTRACT_HEADER,
  ContractMismatchError,
  createClient,
  type components,
  type MarfaClient,
} from "@withmarfa/client";
import { messageOf } from "./message.js";
import type { Mode } from "./sandbox.js";

export type Self = components["schemas"]["ConnectorHostSelf"];
export type Assigned = Self["connectors"][number];
export type Code = components["schemas"]["PluginConnectorCode"];

// Marfa names its contract on every answer, a refusal included. Without the
// name, the status is some other server's and says nothing about a key.
type Refusal =
  | { ok: false; from: "marfa"; status: number; code?: string; reason: string }
  | { ok: false; from: "another server"; reason: string }
  | { ok: false; from: "nothing"; reason: string };

function notMarfa(origin: string, status: number): Refusal {
  const said = `${origin} answered ${String(status)}, but not as Marfa: the answer has no ${CONTRACT_HEADER} header`;
  return {
    ok: false,
    from: "another server",
    reason:
      status < 300 || [401, 403, 404].includes(status)
        ? `${said}. A proxy or another server may be answering at this address, asking for a sign-in of its own or removing the header. Let this host reach Marfa there directly`
        : `${said}, so it came from a proxy in front of Marfa or from another server at this address`,
  };
}

async function call<T>(
  origin: string,
  send: () => Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<{ ok: true; data: T } | Refusal> {
  try {
    const { data, error, response } = await send();
    if (data !== undefined) return { ok: true, data };
    const { status } = response;
    if (!response.headers.has(CONTRACT_HEADER)) return notMarfa(origin, status);
    const held = (error as { error?: { code?: unknown } } | undefined)?.error
      ?.code;
    const code = typeof held === "string" ? held : undefined;
    return {
      ok: false,
      from: "marfa",
      status,
      ...(code !== undefined && { code }),
      reason: code === undefined ? String(status) : `${String(status)} ${code}`,
    };
  } catch (error) {
    if (error instanceof ContractMismatchError && error.served === null)
      return notMarfa(origin, error.status);
    return { ok: false, from: "nothing", reason: messageOf(error) };
  }
}

function refusedKey(answer: Refusal): boolean {
  return (
    answer.from === "marfa" &&
    answer.status === 401 &&
    answer.code === "unauthorized"
  );
}

// A parser's message can quote the answer it could not read, which can hold a secret or a token.
function unquoted(answer: Refusal): string {
  return answer.from === "nothing"
    ? "it did not answer, or its answer could not be read"
    : answer.reason;
}

const signInCodes = [
  "connector_not_signed_in",
  "connector_sign_in_required",
  "connector_sign_in_settings_missing",
] as const;

// What Marfa answers a sign-in's access token with: one, or what the owner has to mend.
export type SignInAnswer = "token" | (typeof signInCodes)[number];

const uncredentialed =
  (send: typeof fetch): typeof fetch =>
  (input, init) => {
    const request = new Request(input, init);
    request.headers.delete("authorization");
    return send(request);
  };

export class RedeemRefused extends Error {
  override name = "RedeemRefused";
}

export interface Redeemed {
  host: { id: string; name: string };
  key: string;
}

export async function redeem(
  origin: string,
  code: string,
  send: typeof fetch = fetch,
): Promise<Redeemed> {
  const client = createClient({
    baseUrl: origin,
    credential: "none",
    fetch: uncredentialed(send),
  });
  const answer = await call(origin, () =>
    client.POST("/connector-hosts/redeem", {
      body: { code },
      signal: AbortSignal.timeout(30_000),
    }),
  );
  if (answer.ok)
    return {
      host: { id: answer.data.host.id, name: answer.data.host.name },
      key: answer.data.key,
    };
  if (answer.from === "another server")
    throw new RedeemRefused(
      `${answer.reason}. Install again with the same link once Marfa answers there.`,
    );
  if (answer.from === "nothing")
    throw new RedeemRefused(
      `Could not reach Marfa at ${origin}: ${answer.reason}. Check the address and the network, then install again.`,
    );
  switch (answer.status) {
    case 404:
      throw new RedeemRefused(
        "Marfa did not take the link: it was used already, it is more than 15 minutes old, or a newer link replaced it. Make a new link with `marfa hosts link <host>` and install again.",
      );
    case 429:
      throw new RedeemRefused(
        "Marfa refused the link after too many tries from this address. Wait 15 minutes, then install again with a new link.",
      );
    case 400:
      throw new RedeemRefused(
        "Marfa did not take the link's code. Copy the whole link Marfa gave you and install again.",
      );
    default:
      throw new RedeemRefused(
        `Marfa at ${origin} answered ${answer.reason} to the link. Install again with a new link.`,
      );
  }
}

export type SelfAnswer =
  | { kind: "ok"; self: Self }
  | { kind: "unlinked" }
  // The key was refused, but not by a Marfa known to be the one this host is linked to.
  | { kind: "stranger"; reason: string }
  | { kind: "failed"; reason: string };

export type Minted =
  | { kind: "ok"; key: string; keyId: string }
  | { kind: "unassigned" }
  | { kind: "unlinked" }
  | { kind: "failed"; reason: string };

export interface Registration {
  name: string;
  description: string | null;
  readOnlyTypes: string[];
}

export interface StartFailure {
  key: string;
  // What the host registers when the connector has not registered with the key.
  registration: Registration;
  at: Date;
  version: string;
  // It starts with `failureOf` the version.
  error: string;
  // The connector's process ran, so it may have reported the failure itself.
  ran: boolean;
}

// The marks of a run that the host reported, and not the connector, and of its version. Never change them: the next release of the host looks for them too.
const reportedByHost = "Reported by the connector host.";
export function failureOf(version: string): string {
  return `Version ${version} `;
}

// Each start registers again, so an earlier run than that is not of the process that ended.
function reportedItself(own: components["schemas"]["Connector"]): boolean {
  const last = own.last_run;
  return (
    last?.outcome === "failed" &&
    last.summary !== reportedByHost &&
    Date.parse(last.reported_at) >= Date.parse(own.updated_at)
  );
}

export interface HostApi {
  self(): Promise<SelfAnswer>;
  mint(plugin: string): Promise<Minted>;
  connectorKeyId(credential: string, signal: AbortSignal): Promise<string>;
  reportSandbox(
    plugin: string,
    keyId: string,
    mode: Mode,
    sequence: number,
    signal?: AbortSignal,
  ): Promise<"accepted" | "conflict">;
  // Marfa shows a registration only to the key it is under, and registering replaces what it says, so read it before the next key is minted.
  registration(id: string, key: string): Promise<Registration>;
  // Registers with the connector's key when nothing has, which replaces what a connector registers at the same time: call it only while the connector is not running.
  reportStartFailure(
    failure: StartFailure,
  ): Promise<"reported" | "known" | "key refused">;
  privateHosts(
    registration: string,
    credential: string,
    setting: string,
    signal: AbortSignal,
  ): Promise<string | undefined>;
  // A digest of the settings as the connector reads them: only this leaves, since the answer holds the secrets.
  settingsDigest(
    registration: string,
    credential: string,
    signal: AbortSignal,
  ): Promise<string>;
  signInAnswer(
    registration: string,
    credential: string,
    signal: AbortSignal,
  ): Promise<SignInAnswer>;
}

// The `instance_id` of the Marfa a host is linked to, once an answer has given it.
export interface LinkedInstance {
  id?: string | undefined;
  keep: (id: string) => void;
}

type Served = { id: string } | { unread: string };

const newLink =
  "install with a new link: marfa-connector-host install '<link>' --replace";

export function hostApi(
  origin: string,
  hostKey: string,
  send: typeof fetch = fetch,
  linked: LinkedInstance = { keep: () => undefined },
): HostApi {
  const host = createClient({
    baseUrl: origin,
    credential: hostKey,
    fetch: send,
  });
  const timeout = (signal?: AbortSignal): AbortSignal => {
    const deadline = AbortSignal.timeout(30_000);
    return signal ? AbortSignal.any([signal, deadline]) : deadline;
  };
  const connectorClient = (credential: string): MarfaClient =>
    createClient({ baseUrl: origin, credential, fetch: send });
  const registrationOf = async (connector: MarfaClient) => {
    const key = await call(origin, () =>
      connector.GET("/keys/current", { signal: timeout() }),
    );
    if (!key.ok) return key;
    const listed = await call(origin, () =>
      connector.GET("/connectors", { signal: timeout() }),
    );
    if (!listed.ok) return listed;
    // A key the owner gave `connectors.manage` is shown every connector.
    const own = listed.data.data.find((one) => one.key_id === key.data.id);
    return { ok: true as const, own };
  };
  const askSelf = (signal: AbortSignal) =>
    call(origin, () => host.GET("/connector-hosts/self", { signal }));
  const anyone = createClient({
    baseUrl: origin,
    credential: "none",
    fetch: uncredentialed(send),
  });
  const servedInstance = async (signal: AbortSignal): Promise<Served> => {
    const answer = await call(origin, () => anyone.GET("/", { signal }));
    if (!answer.ok) return { unread: answer.reason };
    const id: unknown = answer.data.instance_id;
    return typeof id === "string" && id !== ""
      ? { id }
      : { unread: "its answer named no instance_id" };
  };
  const strangerReason = (served: Served): string => {
    if ("unread" in served)
      return `${origin} refused this host's key and did not say which Marfa it is (${served.unread})`;
    if (linked.id !== undefined)
      return `another Marfa answers at ${origin}, not the one this host is linked to. Start the one it is linked to on its own data again, or, if the new one replaces it, as after a restore from a backup, ${newLink}`;
    return `Marfa at ${origin} refused this host's key, and this host does not know which Marfa it is linked to: it was removed there, or another Marfa answers. Start the Marfa it is linked to on its own data again, or ${newLink}`;
  };
  return {
    // One Marfa can take another's place between two requests, so an ID counts only between two answers that agree on the key.
    async self() {
      const deadline = timeout();
      const answer = await askSelf(deadline);
      if (answer.ok) {
        if (linked.id === undefined) {
          const served = await servedInstance(deadline);
          if ("id" in served && (await askSelf(deadline)).ok) {
            linked.id = served.id;
            linked.keep(served.id);
          }
        }
        return { kind: "ok", self: answer.data };
      }
      if (!refusedKey(answer)) return { kind: "failed", reason: answer.reason };
      const served = await servedInstance(deadline);
      const again = await askSelf(deadline);
      if (again.ok) return { kind: "ok", self: again.data };
      if (!refusedKey(again)) return { kind: "failed", reason: again.reason };
      return "id" in served && served.id === linked.id
        ? { kind: "unlinked" }
        : { kind: "stranger", reason: strangerReason(served) };
    },
    async mint(plugin) {
      const answer = await call(origin, () =>
        host.POST("/connector-hosts/self/connectors/{plugin}/key", {
          params: { path: { plugin } },
          signal: timeout(),
        }),
      );
      if (answer.ok)
        return { kind: "ok", key: answer.data.key, keyId: answer.data.key_id };
      if (refusedKey(answer)) return { kind: "unlinked" };
      if (answer.from === "marfa" && answer.status === 404)
        return { kind: "unassigned" };
      return { kind: "failed", reason: answer.reason };
    },
    async connectorKeyId(credential, signal) {
      const answer = await call(origin, () =>
        connectorClient(credential).GET("/keys/current", {
          signal: timeout(signal),
        }),
      );
      if (!answer.ok) throw new Error(answer.reason);
      return answer.data.id;
    },
    async reportSandbox(plugin, keyId, mode, sequence, signal) {
      const answer = await call(origin, () =>
        host.PUT("/connector-hosts/self/connectors/{plugin}/sandbox", {
          params: { path: { plugin } },
          body: { key_id: keyId, mode, start_sequence: sequence },
          signal: timeout(signal),
        }),
      );
      if (!answer.ok) {
        if (
          answer.from === "marfa" &&
          answer.status === 409 &&
          answer.code === "conflict"
        )
          return "conflict";
        throw new Error(answer.reason);
      }
      if (
        answer.data.mode !== mode ||
        (mode === "on"
          ? answer.data.warning !== null
          : typeof answer.data.warning !== "string")
      ) {
        throw new Error("Marfa did not acknowledge the reported sandbox mode");
      }
      return "accepted";
    },
    async registration(id, key) {
      const answer = await call(origin, () =>
        connectorClient(key).GET("/connectors/{id}", {
          params: { path: { id } },
          signal: timeout(),
        }),
      );
      if (!answer.ok) throw new Error(answer.reason);
      const { name, description, read_only_types } = answer.data;
      return { name, description, readOnlyTypes: read_only_types };
    },
    async reportStartFailure(failed) {
      const connector = connectorClient(failed.key);
      const held = await registrationOf(connector);
      if (!held.ok) {
        if (refusedKey(held)) return "key refused";
        throw new Error(held.reason);
      }
      let { own } = held;
      if (own === undefined) {
        const { name, description, readOnlyTypes } = failed.registration;
        const registered = await call(origin, () =>
          connector.POST("/connectors", {
            body: {
              name,
              ...(description !== null && { description }),
              ...(readOnlyTypes.length > 0 && {
                read_only_types: readOnlyTypes,
              }),
            },
            signal: timeout(),
          }),
        );
        if (!registered.ok)
          throw new Error(`registering was refused: ${registered.reason}`);
        own = registered.data;
      } else if (failed.ran && reportedItself(own)) return "known";
      const { id } = own;
      const runs = await call(origin, () =>
        connector.GET("/connectors/{id}/runs", {
          params: { path: { id }, query: { limit: 100 } },
          signal: timeout(),
        }),
      );
      if (!runs.ok) throw new Error(runs.reason);
      for (const run of runs.data.data) {
        const ofAnotherVersion =
          run.summary === reportedByHost &&
          run.error?.startsWith(failureOf(failed.version)) !== true;
        if (run.outcome !== "failed" || ofAnotherVersion) break;
        if (run.error === failed.error) return "known";
      }
      const at = failed.at.toISOString();
      const reported = await call(origin, () =>
        connector.POST("/connectors/{id}/runs", {
          params: { path: { id } },
          body: {
            outcome: "failed",
            started_at: at,
            finished_at: at,
            summary: reportedByHost,
            error: failed.error,
          },
          signal: timeout(),
        }),
      );
      if (!reported.ok)
        throw new Error(`the run was refused: ${reported.reason}`);
      return "reported";
    },
    async privateHosts(registration, credential, setting, signal) {
      const answer = await call(origin, () =>
        connectorClient(credential).GET("/connectors/{id}/settings", {
          params: { path: { id: registration } },
          signal,
        }),
      );
      if (!answer.ok) throw new Error(unquoted(answer));
      const held = answer.data.settings.find((one) => one.name === setting);
      return held?.set === true &&
        typeof held.value === "string" &&
        held.value.trim() !== ""
        ? held.value
        : undefined;
    },
    async settingsDigest(registration, credential, signal) {
      const answer = await call(origin, () =>
        connectorClient(credential).GET("/connectors/{id}/settings", {
          params: { path: { id: registration } },
          signal,
        }),
      );
      if (!answer.ok) throw new Error(unquoted(answer));
      const held = answer.data.settings
        .map(({ name, value, set, unreadable }) =>
          JSON.stringify([name, value, set, unreadable]),
        )
        .sort();
      return createHash("sha256").update(JSON.stringify(held)).digest("hex");
    },
    async signInAnswer(registration, credential, signal) {
      const answer = await call(origin, () =>
        connectorClient(credential).POST("/connectors/{id}/access-token", {
          params: { path: { id: registration } },
          signal,
        }),
      );
      if (answer.ok) return "token";
      const code =
        answer.from === "marfa" && answer.status === 409
          ? signInCodes.find((one) => one === answer.code)
          : undefined;
      if (code === undefined) throw new Error(unquoted(answer));
      return code;
    },
  };
}
