import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { AppleBridge, appleBridge, bridgeArchiveName } from "../src/bridge.js";
import { Home } from "../src/home.js";
import { proofName } from "../src/proof.js";
import { writeServiceRecord } from "../src/service.js";
import { runTool, type Tool } from "../src/tool.js";
import { scratch } from "./helpers.js";

const version = "0.0.8";

// The bridge's program, which copies the app it runs from as the bridge's `install` does.
const program = `#!/bin/sh
here=$(cd "$(dirname "$0")/../.." && pwd)
to="$HOME/Library/Application Support/WithMarfa/Apple Bridge/Marfa Apple Bridge.app"
case "$1" in
  install) /bin/mkdir -p "$to" && /usr/bin/ditto "$here" "$to"; echo "env: $(/usr/bin/env | /usr/bin/cut -d= -f1 | /usr/bin/sort | /usr/bin/tr '\\n' ' ')" > "$to.env" ;;
  uninstall) /bin/rm -rf "$to"; echo "Your approvals stay." >&2 ;;
  *) exit 2 ;;
esac
`;

function releaseZip(): Buffer {
  const folder = scratch();
  const app = join(folder, "Marfa Apple Bridge.app");
  const file = join(app, "Contents", "MacOS", "apple-bridge");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, program);
  chmodSync(file, 0o755);
  writeFileSync(
    join(app, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>apple-bridge</string>
<key>CFBundleIdentifier</key><string>${appleBridge.identifier}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>LSMinimumSystemVersion</key><string>10.0</string>
</dict></plist>`,
  );
  execFileSync("/usr/bin/codesign", ["--sign", "-", app], { stdio: "ignore" });
  const zip = join(folder, "app.zip");
  execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, zip]);
  return readFileSync(zip);
}

function bridgeWith(tool: Tool): AppleBridge {
  const zip = new Uint8Array(releaseZip());
  const answer = (
    url: string,
    body: string | Uint8Array<ArrayBuffer>,
  ): Response => {
    const response = new Response(body);
    Object.defineProperty(response, "url", { value: url });
    return response;
  };
  return new AppleBridge({
    home: new Home(join(scratch(), "Connector Host")),
    platform: "darwin",
    accountHome: scratch(),
    // No login session has this user ID, so launchd never names this Mac's own bridge.
    uid: 4_000_000,
    tool: (file, args, options) =>
      file === "/usr/bin/sw_vers"
        ? Promise.resolve({ code: 0, out: "27.0\n", err: "" })
        : tool(file, args, options),
    source: {
      proof: { vouch: () => ({ names: () => true }) },
      fetch: (input) => {
        const url = input as string;
        if (url.endsWith("/latest"))
          return Promise.resolve(
            answer(url.replace("latest", `tag/v${version}`), ""),
          );
        return Promise.resolve(
          answer(
            url,
            url.endsWith(proofName) || !url.endsWith(bridgeArchiveName(version))
              ? "{}"
              : zip,
          ),
        );
      },
    },
  });
}

describe("macOS's own tools on a bridge's release", () => {
  it("refuse an app signed ad hoc, which then never runs", async () => {
    const bridge = bridgeWith(runTool);
    await expect(bridge.install()).rejects.toThrow(
      /WithMarfa's team signed.*failed to satisfy/,
    );
    expect(bridge.present).toBe(false);
  });

  it("unpack, read, install, report and remove one whose signature holds", async () => {
    const bridge = bridgeWith((file, args, options) =>
      file === "/usr/bin/codesign"
        ? runTool(
            file,
            args.map((arg) =>
              arg.startsWith("-R=")
                ? `-R=identifier "${appleBridge.identifier}"`
                : arg,
            ),
            options,
          )
        : runTool(file, args, options),
    );
    await expect(bridge.install()).resolves.toEqual({
      release: version,
      newest: version,
      updated: true,
    });
    expect(readFileSync(`${bridge.app}.env`, "utf8")).not.toContain("MARFA");
    expect(await bridge.report()).toMatchObject({ version, running: false });
    await expect(bridge.remove()).resolves.toBe("Your approvals stay.");
    expect(existsSync(bridge.app)).toBe(false);
  });

  it("end a program that runs past its time, though what it started holds its output", async () => {
    const ran = await runTool("/bin/sh", ["-c", "sleep 60 & sleep 60"], {
      env: {},
      timeoutMs: 200,
    });
    expect(ran).toEqual({
      code: undefined,
      out: "",
      err: "It did not finish within 0.2 seconds.",
    });
  });
});

// The built program, with a made-up home for the account and every signature taken as WithMarfa's.
function command(account: string, root: string, ...args: string[]) {
  const preload = `import os from "node:os";
import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const user = os.userInfo();
os.userInfo = () => ({ ...user, homedir: ${JSON.stringify(account)} });
const spawn = child.spawn;
child.spawn = (file, ...rest) =>
  file === "/usr/bin/codesign" ? spawn("/usr/bin/true", [], rest[1]) : spawn(file, ...rest);
syncBuiltinESMExports();`;
  return spawnSync(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(preload)}`,
      resolve(import.meta.dirname, "../dist/main.js"),
      ...args,
    ],
    {
      encoding: "utf8",
      env: {
        PATH: process.env["PATH"],
        HOME: account,
        MARFA_CONNECTOR_HOST_HOME: root,
      },
    },
  );
}

describe("uninstalling the host beside a bridge", () => {
  const installed = (): { account: string; root: string; app: string } => {
    const account = scratch();
    const root = join(account, "host");
    const app = join(
      account,
      "Library/Application Support/WithMarfa/Apple Bridge/Marfa Apple Bridge.app",
    );
    const zip = join(account, "app.zip");
    writeFileSync(zip, releaseZip());
    execFileSync("/usr/bin/ditto", ["-x", "-k", zip, dirname(app)]);
    mkdirSync(root);
    writeServiceRecord(new Home(root), "none");
    return { account, root, app };
  };

  it("leaves the bridge and says how to remove it, unless --bridge is given", () => {
    const { account, root, app } = installed();
    const status = command(account, root, "status", "--json");
    expect(JSON.parse(status.stdout)).toMatchObject({
      linked: false,
      bridge: { version, path: app, running: false },
    });
    const left = command(account, root, "uninstall", "--yes");
    expect(left.status).toBe(0);
    expect(existsSync(root)).toBe(false);
    expect(existsSync(app)).toBe(true);
    expect(left.stdout).toContain(
      `'${app}/Contents/MacOS/apple-bridge' uninstall`,
    );
    const again = installed();
    const both = command(
      again.account,
      again.root,
      "uninstall",
      "--yes",
      "--bridge",
    );
    expect(both.status).toBe(0);
    expect(existsSync(again.root)).toBe(false);
    expect(existsSync(again.app)).toBe(false);
  });

  it("removes the bridge alone, and answers in JSON", () => {
    const { account, root, app } = installed();
    const removed = command(account, root, "bridge", "remove", "--json");
    expect(JSON.parse(removed.stdout)).toEqual({ removed: true });
    expect(removed.stderr).toBe("Your approvals stay.\n");
    expect(existsSync(app)).toBe(false);
    const none = command(account, root, "bridge", "remove", "--json");
    expect(JSON.parse(none.stdout)).toEqual({ removed: false });
  });
});
