import { homedir, userInfo } from "node:os";
import { join } from "node:path";

// The password database's home, not `HOME`: a host run with another `HOME` is not the default host. A process whose user has no entry there, as in some containers, has only `HOME`.
export function accountHome(): string {
  try {
    return userInfo().homedir;
  } catch {
    return homedir();
  }
}

export function homeFolder(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  userHome: string,
): string {
  const chosen = env["MARFA_CONNECTOR_HOST_HOME"];
  if (chosen !== undefined && chosen !== "") return chosen;
  if (platform === "darwin")
    return join(
      userHome,
      "Library",
      "Application Support",
      "Marfa",
      "Connector Host",
    );
  const data = env["XDG_DATA_HOME"];
  const base = data?.startsWith("/") ? data : join(userHome, ".local", "share");
  return join(base, "marfa", "connector-host");
}

const pluginName = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const digest = /^[0-9a-f]{64}$/;

export function safePluginName(name: string): boolean {
  return name.length <= 128 && pluginName.test(name);
}

export function safeDigest(sha256: string): boolean {
  return digest.test(sha256);
}

export class Home {
  constructor(readonly root: string) {}

  get hostJson(): string {
    return join(this.root, "host.json");
  }

  get hostKey(): string {
    return join(this.root, "host.key");
  }

  get instanceId(): string {
    return join(this.root, "instance-id");
  }

  get status(): string {
    return join(this.root, "status.json");
  }

  get updateError(): string {
    return join(this.root, "update-error");
  }

  get bridgeState(): string {
    return join(this.root, "apple-bridge.json");
  }

  get bridgeLock(): string {
    return join(this.root, "apple-bridge.lock");
  }

  get bridgeStage(): string {
    return join(this.root, "apple-bridge-stage");
  }

  get serviceRecord(): string {
    return join(this.root, "service.json");
  }

  get lock(): string {
    return join(this.root, "run.lock");
  }

  get connectors(): string {
    return join(this.root, "connectors");
  }

  get logs(): string {
    return join(this.root, "logs");
  }

  get hostLog(): string {
    return join(this.logs, "host.log");
  }

  connector(plugin: string): string {
    if (!safePluginName(plugin))
      throw new Error(`${JSON.stringify(plugin)} cannot name a folder`);
    return join(this.connectors, plugin);
  }

  key(plugin: string): string {
    return join(this.connector(plugin), "key");
  }

  minted(plugin: string): string {
    return join(this.connector(plugin), "minted");
  }

  code(plugin: string): string {
    return join(this.connector(plugin), "code");
  }

  codeFile(plugin: string, sha256: string): string {
    if (!safeDigest(sha256))
      throw new Error(`${JSON.stringify(sha256)} is not a SHA-256`);
    return join(this.code(plugin), `${sha256}.mjs`);
  }

  pluginLog(plugin: string): string {
    if (!safePluginName(plugin))
      throw new Error(`${JSON.stringify(plugin)} cannot name a file`);
    return join(this.logs, `${plugin}.log`);
  }
}
