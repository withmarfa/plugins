import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createClient } from "@withmarfa/client";
import { problemsForWire, stringMap } from "./sandbox-problems.js";

export interface PublishInput {
  origin: string;
  key: string;
  plugin: string;
  readOnlyTypes: readonly string[];
  /** `null` until the connector's key has registered. */
  registrationId: string | null;
  /** The warning to store, or nothing when the sandbox is on and the key goes. */
  warning: string | undefined;
  send?: typeof fetch;
}

export interface Published {
  wrote: boolean;
  reason?: string;
}

/**
 * Registers when the connector has not, takes the hold, and writes
 * `problems` once. A refusal is reported and the hold, if this call took
 * it, is released. The caller still starts the connector.
 */
export async function publishProblems(input: PublishInput): Promise<Published> {
  try {
    return await publish(input);
  } catch {
    return { wrote: false, reason: "Marfa did not answer" };
  }
}

async function publish(input: PublishInput): Promise<Published> {
  const client = createClient({
    baseUrl: input.origin,
    credential: input.key,
    ...(input.send !== undefined && { fetch: input.send }),
  });
  const timeout = (): AbortSignal => AbortSignal.timeout(30_000);
  let id = input.registrationId;
  if (id === null) {
    const registered = await client.POST("/connectors", {
      body: {
        name: input.plugin,
        ...(input.readOnlyTypes.length > 0 && {
          read_only_types: [...input.readOnlyTypes],
        }),
      },
      signal: timeout(),
    });
    if (registered.data === undefined) {
      return {
        wrote: false,
        reason: refusal(registered.error, registered.response),
      };
    }
    id = registered.data.id;
  }
  const process = randomUUID();
  const held = await client.POST("/connectors/{id}/hold", {
    params: { path: { id } },
    body: { process },
    signal: timeout(),
  });
  if (held.data === undefined) {
    return { wrote: false, reason: refusal(held.error, held.response) };
  }
  try {
    const current = await client.GET("/connectors/{id}/state", {
      params: { path: { id } },
      signal: timeout(),
    });
    if (current.data === undefined) {
      return { wrote: false, reason: refusal(current.error, current.response) };
    }
    const problems = stringMap(current.data.problems);
    if (problems === undefined) {
      return { wrote: false, reason: "problems were not a map of strings" };
    }
    const wire = problemsForWire(problems, input.warning);
    if (wire === problems) return { wrote: true };
    const state = current.data.state;
    const saved = await client.PUT("/connectors/{id}/state", {
      params: { path: { id } },
      body: { process, state, problems: wire },
      signal: timeout(),
    });
    if (saved.data === undefined) {
      return { wrote: false, reason: refusal(saved.error, saved.response) };
    }
    if (
      !isDeepStrictEqual(saved.data.problems, wire) ||
      !isDeepStrictEqual(saved.data.state, state)
    ) {
      return { wrote: false, reason: "Marfa's acknowledgment did not match" };
    }
    return { wrote: true };
  } finally {
    await client
      .DELETE("/connectors/{id}/hold", {
        params: { path: { id }, query: { process } },
        signal: timeout(),
      })
      .catch(() => undefined);
  }
}

function refusal(error: unknown, response: Response): string {
  const body = error as
    { code?: unknown; error?: { code?: unknown } } | undefined;
  const nested = body?.error?.code;
  const flat = body?.code;
  const code =
    typeof nested === "string"
      ? nested
      : typeof flat === "string"
        ? flat
        : undefined;
  return code === undefined
    ? String(response.status)
    : `${String(response.status)} ${code}`;
}
