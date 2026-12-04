import type {
  Connector,
  ConnectorOf,
  SettingsDeclaration,
  SettingValues,
} from "../src/define.js";
import { start as begin } from "../src/main.js";
import type { Runtime } from "../src/runtime.js";
import { ScriptedServer } from "./scripted-server.js";

export function start<E extends SettingsDeclaration>(
  definition: Connector<E> | ConnectorOf<E>,
  runtime: Runtime,
  widest?: Readonly<Partial<SettingValues<E>>>,
): Promise<number> {
  const connector =
    typeof definition === "function"
      ? definition((widest ?? {}) as unknown as SettingValues<E>)
      : definition;
  ScriptedServer.at(runtime.env["MARFA_API_URL"]?.trim())?.install(connector);
  return begin(definition, runtime, widest);
}
