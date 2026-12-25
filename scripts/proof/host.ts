import { createClient, type MarfaClient } from "@withmarfa/client";
import { installPlugin, type InstallOptions } from "./install.js";

export const reportedSandboxWarning =
  "At its last reported start, this connector ran without the operating-system sandbox. The host's usual limits still applied.";

const managers = new Map<string, MarfaClient>();
const managerKeys = new Map<string, string>();
const hostMakers = new Map<string, (name: string) => Promise<MadeHost>>();
const hosts = new Map<string, Promise<string>>();

export interface MadeHost {
  id: string;
  link: string;
  code: string;
}

export function rememberManager(
  url: string,
  key: string,
  makeHost: (name: string) => Promise<MadeHost>,
): void {
  // A server that stopped can leave its port to this one.
  hosts.delete(url);
  hostMakers.set(url, makeHost);
  managers.set(url, createClient({ baseUrl: url, credential: key }));
  managerKeys.set(url, key);
}

export function managerKeyAt(url: string): string {
  const key = managerKeys.get(url);
  if (key === undefined) throw new Error(`no key manages connectors at ${url}`);
  return key;
}

function managerAt(url: string): MarfaClient {
  const manager = managers.get(url);
  if (manager === undefined)
    throw new Error(`no key manages connectors at ${url}`);
  return manager;
}

export function makeHostAt(url: string, name: string): Promise<MadeHost> {
  const makeHost = hostMakers.get(url);
  if (makeHost === undefined) throw new Error(`nothing makes hosts at ${url}`);
  return makeHost(name);
}

const uncredentialed: typeof fetch = (input, init) => {
  const request = new Request(input, init);
  request.headers.delete("authorization");
  return fetch(request);
};

export function hostKeyAt(url: string): Promise<string> {
  let host = hosts.get(url);
  if (host === undefined) {
    host = (async () => {
      const made = await makeHostAt(url, "proof host");
      const anonymous = createClient({
        baseUrl: url,
        credential: "none",
        fetch: uncredentialed,
      });
      const redeemed = await anonymous.POST("/connector-hosts/redeem", {
        body: { code: made.code },
      });
      if (redeemed.data === undefined)
        throw new Error(
          `the host's link was refused: ${JSON.stringify(redeemed.error)}`,
        );
      return redeemed.data.key;
    })();
    hosts.set(url, host);
  }
  return host;
}

export interface ConnectorKey {
  id: string;
  key: string;
  source: string;
}

// Each call mints again, which revokes the key minted before.
export async function connectorKey(
  url: string,
  plugin: string,
  entry?: string,
  options?: InstallOptions,
): Promise<ConnectorKey> {
  await installPlugin(url, plugin, entry, options);
  const host = createClient({ baseUrl: url, credential: await hostKeyAt(url) });
  // Removing a plugin unassigns its connector, so the assignment is read
  // each time rather than remembered.
  const { data: self } = await host.GET("/connector-hosts/self");
  const manager = managerAt(url);
  const held = await manager.GET("/plugins/{name}/connector", {
    params: { path: { name: plugin } },
  });
  if (held.data?.host !== self?.id) {
    const put = await manager.PUT("/plugins/{name}/connector", {
      params: { path: { name: plugin } },
      body: { host: self?.id ?? null },
    });
    if (put.data === undefined)
      throw new Error(
        `assigning ${plugin} was refused: ${JSON.stringify(put.error)}`,
      );
  }
  const minted = await host.POST(
    "/connector-hosts/self/connectors/{plugin}/key",
    { params: { path: { plugin } } },
  );
  if (minted.data === undefined)
    throw new Error(
      `the host's key for ${plugin} was refused: ${JSON.stringify(minted.error)}`,
    );
  return {
    id: minted.data.key_id,
    key: minted.data.key,
    source: minted.data.source,
  };
}

// Each setting not named in `values` is set back to none, so what one run was given never reaches another.
export async function setSettings(
  url: string,
  plugin: string,
  values: Readonly<Record<string, unknown>>,
): Promise<void> {
  const manager = managerAt(url);
  const held = await manager.GET("/plugins/{name}/connector/settings", {
    params: { path: { name: plugin } },
  });
  if (held.data === undefined) {
    if (held.response.status === 404 && Object.keys(values).length === 0)
      return;
    throw new Error(
      `the settings of ${plugin} were refused: ${JSON.stringify(held.error)}`,
    );
  }
  const declared = held.data.settings.map((setting) => setting.name);
  const unknown = Object.keys(values).filter(
    (name) => !declared.includes(name),
  );
  if (unknown.length > 0)
    throw new Error(`${plugin} declares no setting ${unknown.join(", ")}`);
  if (declared.length === 0) return;
  const body = Object.fromEntries(
    declared.map((name) => [name, values[name] ?? null]),
  );
  const set = await manager.PATCH("/plugins/{name}/connector/settings", {
    params: { path: { name: plugin } },
    body,
  });
  if (set.data === undefined)
    throw new Error(
      `setting ${plugin}'s settings was refused: ${JSON.stringify(set.error)}`,
    );
}

// Item rows stay, so groups sharing a source see the rows an earlier group wrote.
export async function freshConnectorKey(
  url: string,
  plugin: string,
  entry?: string,
  options?: InstallOptions,
): Promise<ConnectorKey> {
  const minted = await connectorKey(url, plugin, entry, options);
  const manager = managerAt(url);
  const listed = await manager.GET("/connectors");
  if (listed.data === undefined)
    throw new Error(
      `the registrations were refused: ${JSON.stringify(listed.error)}`,
    );
  const held = listed.data.data.find((one) => one.source === minted.source);
  if (held !== undefined) {
    const cleared = await manager.DELETE("/connectors/{id}/state", {
      params: { path: { id: held.id } },
    });
    if (cleared.data === undefined)
      throw new Error(
        `clearing ${minted.source}'s state was refused: ${JSON.stringify(cleared.error)}`,
      );
  }
  return minted;
}
