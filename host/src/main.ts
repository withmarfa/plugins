#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { createInterface } from "node:readline/promises";
import { AppleBridge, bridgeExit, installedLines } from "./bridge.js";
import {
  AlreadyLinked,
  install,
  linkedExit,
  logs,
  ownRun,
  ownService,
  Refused,
  run,
  serviceNote,
  setUpdates,
  status,
  statusJson,
  uninstall,
  uninstallPlan,
  updateCheck,
  type Io,
} from "./commands.js";
import { accountHome, Home, homeFolder, safePluginName } from "./home.js";
import { LinkRefused } from "./link.js";
import { RedeemRefused } from "./marfa.js";
import {
  installedProgram,
  newService,
  ownedService,
  ServiceRefused,
  type Place,
} from "./service.js";
import { ProofRefused } from "./proof.js";
import { runTool } from "./tool.js";
import {
  activateRelease,
  checkProof,
  hostPlatform,
  installedVersion,
  pluginsRepository,
  updateRelease,
  UpdateRefused,
} from "./update.js";

const usage = `marfa-connector-host: runs the connectors your Marfa assigns to this machine.

Usage:
  marfa-connector-host install '<link>' [--no-service] [--replace]
                                   Link this machine with the one-time link from
                                   \`marfa hosts add <name>\`, and start the service.
                                   Over a linked host it changes nothing and
                                   exits with ${String(linkedExit)}, unless --replace is given.
  marfa-connector-host status [--json]
                                   The host, and each connector it runs.
  marfa-connector-host logs [<plugin>]
                                   The host's log, or one connector's.
  marfa-connector-host update      Install a newer release beside this one.
  marfa-connector-host update --check [--json]
                                   Say whether there is one, and change nothing.
  marfa-connector-host updates on|off
                                   Turn the daily update check on or off.
  marfa-connector-host bridge install [--json]
                                   On a Mac, install the newest Apple bridge or
                                   update to it. It never turns the bridge on.
  marfa-connector-host bridge remove [--json]
                                   Turn the Apple bridge off and remove it.
  marfa-connector-host uninstall [--yes] [--bridge]
                                   Stop the service and delete the host's files,
                                   and with --bridge remove the Apple bridge too.
  marfa-connector-host run         Run the connectors; what the service runs.

Files: ${homeFolder(process.env, process.platform, homedir())}
(MARFA_CONNECTOR_HOST_HOME names another folder.)`;

const io: Io = {
  out: (line) => {
    process.stdout.write(`${line}\n`);
  },
  err: (line) => {
    process.stderr.write(`${line}\n`);
  },
};

const here: Place = {
  platform: process.platform,
  env: process.env,
  userHome: homedir(),
  accountHome: accountHome(),
  uid: process.getuid?.() ?? 0,
};

async function confirm(question: string): Promise<boolean> {
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = await prompt.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    prompt.close();
  }
}

function explain(error: unknown): void {
  if (
    error instanceof Refused ||
    error instanceof LinkRefused ||
    error instanceof RedeemRefused ||
    error instanceof ServiceRefused
  )
    io.err(error.message);
  else
    io.err(
      `marfa-connector-host failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
}

async function main(args: string[]): Promise<number> {
  const home = new Home(homeFolder(process.env, process.platform, homedir()));
  const bridge = new AppleBridge({
    home,
    platform: process.platform,
    accountHome: here.accountHome,
    uid: here.uid,
    tool: runTool,
  });
  const removeBridge = async (json: boolean): Promise<number> => {
    try {
      const said = await bridge.remove();
      if (said !== undefined && said !== "") io.err(said);
      io.out(
        json
          ? JSON.stringify({ removed: said !== undefined })
          : said === undefined
            ? "There is no Apple bridge here to remove."
            : "Removed the Apple bridge.",
      );
      return 0;
    } catch (error) {
      if (!(error instanceof UpdateRefused)) throw error;
      io.err(error.message);
      return bridgeExit(error);
    }
  };
  const [command, ...rest] = args;
  const flags = rest.filter((arg) => arg.startsWith("--"));
  const operands = rest.filter((arg) => !arg.startsWith("--"));
  const known = (allowed: string[], most: number): boolean => {
    const unknown = flags.filter((flag) => !allowed.includes(flag));
    if (unknown.length > 0 || operands.length > most) {
      io.err(usage);
      return false;
    }
    return true;
  };
  switch (command) {
    case "install": {
      if (!known(["--no-service", "--replace"], 1)) return 2;
      const link = operands[0];
      if (link === undefined) {
        io.err(usage);
        return 2;
      }
      const service = flags.includes("--no-service")
        ? undefined
        : newService(home, here);
      if (!flags.includes("--no-service") && service === undefined) {
        io.err(
          `This system (${process.platform}) has no service the host can install. Install with --no-service and run \`marfa-connector-host run\` under your own supervisor.`,
        );
        return 1;
      }
      const owned = ownedService(home, here);
      const replace = flags.includes("--replace");
      await install(
        home,
        link,
        io,
        service === undefined
          ? { owned, replace }
          : {
              owned,
              replace,
              service: {
                service,
                program: installedProgram(home.root, import.meta.url),
              },
            },
      );
      return 0;
    }
    case "update": {
      if (!known(["--check", "--json"], 0)) return 2;
      const json = flags.includes("--json");
      if (flags.includes("--check")) {
        try {
          await updateCheck(home, io, { json });
          return 0;
        } catch (error) {
          if (error instanceof UpdateRefused) {
            io.err(error.message);
            return 1;
          }
          throw error;
        }
      }
      if (json) {
        io.err(usage);
        return 2;
      }
      const version = installedVersion(home.root, import.meta.url);
      if (version === undefined) {
        io.err(
          `This copy is not a release installed in ${home.root}, so it cannot update itself.`,
        );
        return 1;
      }
      const platform = hostPlatform();
      if (platform === undefined) {
        io.err(
          `This system (${process.platform} ${process.arch}) has no connector host build. Nothing was changed.`,
        );
        return 1;
      }
      try {
        const outcome = await updateRelease({
          root: home.root,
          version,
          platform,
        });
        if (outcome.kind === "stay") {
          io.out(`This host is already the newest release, ${version}.`);
        } else {
          io.out(
            `Updated to ${outcome.version}. The service starts it when the copy that is running exits.`,
          );
        }
        return 0;
      } catch (error) {
        if (error instanceof UpdateRefused) {
          io.err(error.message);
          return 1;
        }
        throw error;
      }
    }
    case "updates": {
      if (!known([], 1)) return 2;
      const choice = operands[0];
      if (choice !== "on" && choice !== "off") {
        io.err(usage);
        return 2;
      }
      setUpdates(home, choice === "on", io);
      return 0;
    }
    case "activate": {
      if (!known([], 1)) return 2;
      const version = operands[0];
      if (version === undefined) {
        io.err(usage);
        return 2;
      }
      try {
        await activateRelease(home.root, version, import.meta.url);
        return 0;
      } catch (error) {
        if (error instanceof UpdateRefused) {
          io.err(error.message);
          return 1;
        }
        throw error;
      }
    }
    case "check-proof": {
      const [version, bundle, ...files] = operands;
      if (
        flags.length > 0 ||
        version === undefined ||
        bundle === undefined ||
        files.length === 0
      ) {
        io.err(
          "Usage: marfa-connector-host check-proof <version> <bundle> <file>...",
        );
        return 2;
      }
      const holds = `GitHub's proof that ${pluginsRepository() ?? "this repository"}'s release workflow built release ${version}`;
      try {
        checkProof(
          version,
          readFileSync(bundle),
          files.map((file) => ({
            name: basename(file),
            sha256: createHash("sha256")
              .update(readFileSync(file))
              .digest("hex"),
          })),
        );
      } catch (error) {
        if (error instanceof ProofRefused) {
          io.err(`${holds} does not hold: ${error.message}.`);
          return 1;
        }
        throw error;
      }
      io.out(
        `${holds} holds for ${files.map((file) => basename(file)).join(", ")}.`,
      );
      return 0;
    }
    case "run": {
      if (!known([], 0)) return 2;
      // Any process of this user, a connector included, can open a Node
      // process's inspector with SIGUSR1; a listener of its own stops that.
      process.on("SIGUSR1", () => undefined);
      const stopped = new Promise<void>((done) => {
        process.once("SIGTERM", () => {
          done();
        });
        process.once("SIGINT", () => {
          done();
        });
      });
      const code = await run({
        home,
        env: process.env,
        execPath: process.execPath,
        echo: (line) => {
          io.out(line);
        },
        maintainBridge: (signal) => bridge.daily(process.env, signal),
        stopped,
      }).catch((error: unknown) => {
        explain(error);
        return 1;
      });
      // Once stopped, nothing left pending, such as a socket a fetch left
      // open, keeps the process alive.
      process.stdout.write("", () => process.exit(code));
      return code;
    }
    case "status": {
      if (!known(["--json"], 0)) return 2;
      const print = flags.includes("--json") ? statusJson : status;
      print(
        home,
        io,
        ownedService(home, here),
        undefined,
        await bridge.report(),
      );
      return 0;
    }
    case "logs": {
      if (!known([], 1)) return 2;
      const plugin = operands[0];
      if (plugin !== undefined && !safePluginName(plugin)) {
        io.err(`${plugin} is not a plugin's name.`);
        return 2;
      }
      logs(home, plugin, io);
      return 0;
    }
    case "bridge": {
      if (!known(["--json"], 1)) return 2;
      const json = flags.includes("--json");
      if (operands[0] === "remove") return removeBridge(json);
      if (operands[0] !== "install") {
        io.err(usage);
        return 2;
      }
      try {
        const done = await bridge.install();
        if (json) io.out(JSON.stringify(done));
        else
          for (const line of installedLines(
            done,
            await bridge.report(),
            bridge.program,
          ))
            io.out(line);
        return 0;
      } catch (error) {
        if (!(error instanceof UpdateRefused)) throw error;
        io.err(error.message);
        return bridgeExit(error);
      }
    }
    case "uninstall": {
      if (!known(["--yes", "--bridge"], 0)) return 2;
      let bridgeToo = flags.includes("--bridge");
      const bridgeStays = (): void => {
        if (bridge.present)
          io.out(
            `The Apple bridge is still on this Mac. To remove it, run:\n  ${bridge.uninstallCommand}`,
          );
      };
      const owned = ownedService(home, here);
      ownRun(home, ownService(owned, "Nothing was removed."));
      const note = serviceNote(owned, home.root);
      if (note !== undefined) io.out(note);
      const plan = uninstallPlan(home, owned);
      if (plan.length === 0) {
        io.out("Nothing to remove: the host is not installed here.");
        if (bridgeToo) return removeBridge(false);
        bridgeStays();
        return 0;
      }
      io.out("This removes:");
      for (const line of plan) io.out(`  ${line}`);
      if (bridgeToo && bridge.present)
        io.out(`  the Apple bridge, ${bridge.app}`);
      if (!flags.includes("--yes")) {
        if (!process.stdin.isTTY) {
          io.err("Run `marfa-connector-host uninstall --yes` to go ahead.");
          return 1;
        }
        if (!(await confirm("Remove them?"))) {
          io.out("Nothing was removed.");
          return 1;
        }
        if (!bridgeToo && bridge.present)
          bridgeToo = await confirm("Remove the Apple bridge too?");
      }
      // Before the host's folder, which holds the lock that keeps an update out.
      if (bridgeToo && bridge.present) {
        const code = await removeBridge(false);
        if (code !== 0) {
          io.err("The host was not removed.");
          return code;
        }
      }
      await uninstall(home, owned);
      io.out(
        "Removed. The host is still listed in your Marfa: remove it with `marfa hosts remove <host>` so its connectors can run elsewhere.",
      );
      bridgeStays();
      return 0;
    }
    case "help":
    case "--help":
    case "-h":
      io.out(usage);
      return 0;
    default:
      io.err(usage);
      return 2;
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  explain(error);
  process.exitCode = error instanceof AlreadyLinked ? linkedExit : 1;
}
