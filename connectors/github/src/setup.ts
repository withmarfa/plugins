import { randomBytes, randomUUID } from "node:crypto";
import type { SettingsDeclaration, SetupContext } from "@withmarfa/connector";
import {
  anonymous,
  apiAddress,
  asApp,
  defaultBase,
  spacingOf,
  type App,
} from "./github.js";

export interface SetupEnv {
  readonly github_personal_token?: string | undefined;
  readonly github_app_id?: string | undefined;
  readonly github_private_key?: string | undefined;
  readonly github_webhook_secret?: string | undefined;
  readonly github_api_url?: string | undefined;
  readonly github_request_spacing_ms?: number | undefined;
  readonly github_public_url?: string | undefined;
  readonly github_organization?: string | undefined;
  readonly github_read_only?: string | undefined;
  readonly github_app_name?: string | undefined;
}

// GitHub holds each App name once.
export const defaultName = "Marfa";

interface Conversion {
  id: number;
  slug: string;
  html_url: string;
  pem: string;
  webhook_secret: string | null;
}

export const events = [
  "issues",
  "issue_comment",
  "discussion",
  "discussion_comment",
  "sub_issues",
  "issue_dependencies",
  "issue_relates_to",
  "repository",
  "pull_request",
  "check_run",
  "check_suite",
  "status",
  "release",
];

// The public address's own path, a prefix the instance sits behind, is kept before the endpoint's.
export function hookUrl(publicUrl: string, path: string): URL {
  const address = URL.parse(publicUrl);
  if (address?.protocol !== "https:" && address?.protocol !== "http:")
    throw new Error("github_public_url must be an http or https address");
  address.pathname = `${address.pathname.replace(/\/+$/, "")}${path}`;
  address.search = "";
  address.hash = "";
  return address;
}

const kindsOf = [
  "repository",
  "issue",
  "comment",
  "discussion",
  "pull_request",
  "notification",
  "file",
  "image",
];

export function readOnly(value: string | undefined, kind?: string): boolean {
  if (value === undefined || value === "false") return false;
  if (value === "true") return true;
  const kinds = value.split(",").map((one) => one.trim());
  const unknown = kinds.filter((one) => !kindsOf.includes(one));
  // Only the whole-value check refuses: `checkEnv` makes it before `carries` asks per kind.
  if (kind === undefined && unknown.length > 0)
    throw new Error(
      `github_read_only holds an unknown kind (${unknown.join(", ")}); use true, false, or a comma-separated list of ${kindsOf.join(", ")}`,
    );
  return kind === undefined
    ? ["issue", "comment", "discussion"].every((one) => kinds.includes(one))
    : kinds.includes(kind);
}

export function manifest(options: {
  name: string;
  callback: string;
  hook: string;
  active: boolean;
  readOnly: boolean;
  discussionsReadOnly: boolean;
}): Record<string, unknown> {
  return {
    name: options.name,
    url: "https://github.com/withmarfa/plugins",
    description:
      "Syncs issues, discussions and their comments with Marfa and reads pull requests, closing links and checks.",
    hook_attributes: { url: options.hook, active: options.active },
    redirect_url: options.callback,
    public: false,
    default_permissions: {
      issues: options.readOnly ? "read" : "write",
      discussions: options.discussionsReadOnly ? "read" : "write",
      metadata: "read",
      pull_requests: "read",
      checks: "read",
      statuses: "read",
      contents: "read",
    },
    default_events: events,
  };
}

function escaped(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function page(steps: readonly string[], form: string): string {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect GitHub to Marfa</title>
<style>
  :root { color-scheme: light dark; --fg: #1f2328; --muted: #59636e; --bg: #f6f8fa; --card: #fff; --line: #d1d9e0; --accent: #1f883d; }
  @media (prefers-color-scheme: dark) { :root { --fg: #f0f6fc; --muted: #9198a1; --bg: #0d1117; --card: #151b23; --line: #3d444d; --accent: #238636; } }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, sans-serif; }
  main { max-width: 30rem; margin: 1rem; padding: 2rem; background: var(--card); border: 1px solid var(--line); border-radius: 12px; }
  h1 { font-size: 1.4rem; margin: 0 0 1rem; }
  ol { padding-left: 1.25rem; color: var(--muted); }
  li { margin: 0.35rem 0; }
  strong { color: var(--fg); }
  label { display: block; margin-top: 1rem; }
  button { margin-top: 1rem; width: 100%; padding: 0.75rem; border: 0; border-radius: 8px; background: var(--accent); color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
</style>
<main>
<h1>Connect GitHub to Marfa</h1>
<ol>
${steps.map((step) => `  <li>${step}</li>`).join("\n")}
</ol>
${form}
</main>
</html>
`;
}

function confirmation(origin: string): string {
  return `<label><input type="checkbox" required> GitHub may deliver what happens in my repositories to <strong>${escaped(origin)}</strong></label>`;
}

function creationPage(
  target: string,
  name: string,
  body: Record<string, unknown>,
  deliversTo: string | undefined,
): string {
  return page(
    [
      `GitHub opens with <strong>${escaped(name)}</strong> filled in. Create it.`,
      "GitHub sends you on to install it: choose the repositories to sync.",
      "Come back to the terminal, which has the App's secrets.",
    ],
    `<form method="post" action="${escaped(target)}">
<input type="hidden" name="manifest" value="${escaped(JSON.stringify(body))}">
${deliversTo === undefined ? "" : confirmation(deliversTo)}
<button type="submit">Continue to GitHub</button>
</form>`,
  );
}

function repointPage(callback: string, deliversTo: string): string {
  return page(
    [
      "Check the address that the App's webhook moves to.",
      "Come back to the terminal, which has the new webhook secret.",
    ],
    `<form action="${escaped(callback)}">
${confirmation(deliversTo)}
<button type="submit">Move the webhook</button>
</form>`,
  );
}

export async function setUp<E extends SettingsDeclaration>(
  context: SetupContext<E>,
  env: SetupEnv,
): Promise<Record<string, string>> {
  const { listen, endpoint, secret, log, signal } = context;
  readOnly(env.github_read_only);
  if (env.github_personal_token !== undefined) {
    if (
      env.github_app_id !== undefined ||
      env.github_private_key !== undefined ||
      env.github_webhook_secret !== undefined
    )
      throw new Error(
        "choose either github_personal_token or the GitHub App settings",
      );
    log.info(
      "a personal access token needs no setup; sync runs read only on the schedule",
    );
    return {};
  }
  const base = env.github_api_url ?? defaultBase;
  const { origin } = apiAddress(base).url;
  const spacingMs = spacingOf(env);
  const made = await endpoint({
    label: "github",
    duplicateHeader: "X-GitHub-Delivery",
  });
  const hook =
    env.github_public_url === undefined
      ? undefined
      : hookUrl(env.github_public_url, made.path);
  if (hook !== undefined)
    log.info(
      `GitHub is to deliver to ${hook.origin}, once you confirm it on the page setup serves`,
    );

  if (env.github_app_id !== undefined && env.github_private_key !== undefined) {
    if (hook === undefined) {
      throw new Error(
        "github_public_url names no address, so the App's webhook has nowhere to point",
      );
    }
    const app: App = {
      appId: env.github_app_id,
      privateKey: env.github_private_key,
      base,
      spacingMs,
    };
    await (
      await listen((callback) => repointPage(callback, hook.origin))
    ).redirected;
    const webhookSecret = await repoint(app, hook.href, signal, secret);
    log.info(
      "the App's webhook now points at this instance, with a new secret; turn it on under the App's settings if it is off",
    );
    return { github_webhook_secret: webhookSecret };
  }

  const state = randomUUID();
  const web = origin === defaultBase ? "https://github.com" : origin;
  const owner = env.github_organization;
  const target = `${web}${owner === undefined ? "" : `/organizations/${encodeURIComponent(owner)}`}/settings/apps/new?state=${state}`;
  const name = env.github_app_name ?? defaultName;
  const local = await listen((callback) =>
    creationPage(
      target,
      name,
      manifest({
        name,
        callback,
        hook: hook?.href ?? made.url,
        active: hook !== undefined,
        readOnly:
          readOnly(env.github_read_only, "issue") &&
          readOnly(env.github_read_only, "comment"),
        discussionsReadOnly:
          readOnly(env.github_read_only, "discussion") &&
          readOnly(env.github_read_only, "comment"),
      }),
      hook?.origin,
    ),
  );
  const query = await local.redirected;
  if (query.get("state") !== state) {
    throw new Error(
      "GitHub's redirect carried another state, so its code is not used",
    );
  }
  const code = query.get("code");
  if (code === null || code === "") {
    throw new Error("GitHub's redirect carried no code");
  }
  const conversion = (
    await anonymous({ base, spacingMs }, signal).request(
      "POST /app-manifests/{code}/conversions",
      // Good once: a retry after GitHub made the App would lose its key.
      { code, request: { retries: 0 } },
    )
  ).data as unknown as Conversion;
  secret(conversion.pem);
  const app: App = {
    appId: String(conversion.id),
    privateKey: conversion.pem,
    base,
  };
  // From here the App exists on GitHub and its key is had only once: a step
  // that fails is a warning, never the setup's failure, which loses the key.
  let webhookSecret = conversion.webhook_secret ?? "";
  if (webhookSecret === "") {
    try {
      webhookSecret = await repoint(
        app,
        hook?.href ?? made.url,
        signal,
        secret,
      );
    } catch (error) {
      webhookSecret = randomBytes(32).toString("hex");
      secret(webhookSecret);
      log.warn(
        `GitHub gave the App no webhook secret and would not take one (${error instanceof Error ? error.message : String(error)}); set github_webhook_secret as the App's webhook secret in its settings`,
      );
    }
  } else {
    secret(webhookSecret);
  }
  const install = `${conversion.html_url}/installations/new`;
  try {
    local.onward(install);
  } catch {
    // The browser is told setup is done; the address is logged below.
  }
  log.info(
    `GitHub made the App ${conversion.slug}; install it on the repositories to sync at ${install}`,
  );
  if (hook === undefined) {
    log.info(
      "its webhook is off until this instance has a public address: set github_public_url and run the setup again, with the App's settings set, to point it here",
    );
  }
  return {
    github_app_id: String(conversion.id),
    github_private_key: conversion.pem,
    github_webhook_secret: webhookSecret,
  };
}

async function repoint(
  app: App,
  url: string,
  signal: AbortSignal,
  secret: (value: string) => void,
): Promise<string> {
  const webhookSecret = randomBytes(32).toString("hex");
  secret(webhookSecret);
  // As `data`: the body's `url` would otherwise be taken as the request's.
  await asApp(app, signal).request("PATCH /app/hook/config", {
    data: { url, content_type: "json", secret: webhookSecret },
  });
  return webhookSecret;
}
