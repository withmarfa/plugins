import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/commands.js";
import { writeSecret, writeWhole } from "../src/files.js";
import { Home } from "../src/home.js";
import { takeInputs } from "../src/inputs.js";
import { maxHeapMb, permissionFlags } from "../src/permission-flags.js";
import { hostApi, type Assigned } from "../src/marfa.js";
import { pollMs, tickMs } from "../src/supervisor.js";
import {
  assigned,
  connectorCode,
  everyFile,
  logOf,
  marfaAnswer,
  scratch,
  sha256,
  supervised,
  unanswered,
  until,
} from "./helpers.js";
import {
  pinnedNode,
  pinnedNodeTimeout,
} from "../../scripts/test/pinned-node.js";

const minute = 60_000;

function withoutInterval(entry: Assigned): Assigned {
  const copy: Partial<Assigned> = { ...entry };
  delete copy.run_every_minutes;
  return copy as Assigned;
}

describe("the connector host's supervisor", () => {
  it("reserves each launch before spawn across offline restarts, including two starts in the same mode", async () => {
    const first = supervised(undefined, "off");
    const code = first.server.serve("rss", connectorCode());
    const entry = assigned("rss", "0.0.1", code);
    first.api.connectors = [entry];
    first.api.sandboxRefused = true;
    await first.step();
    await first.supervisor.stop();
    const old = first.api.sandboxReports[0];
    expect(old).toMatchObject({ sequence: 1, mode: "off" });
    const second = supervised(undefined, "on", first);
    second.api.connectors = [
      { ...entry, key_id: "id-1", sandbox_start_sequence: 0 },
    ];
    await second.step();
    await until(() => second.api.sandboxReports.length === 2);
    expect(second.api.sandboxReports.at(-1)).toMatchObject({
      sequence: 2,
      mode: "on",
    });
    await second.supervisor.stop();
    const third = supervised(undefined, "on", second);
    third.api.sandboxRefused = false;
    third.api.connectors = [
      { ...entry, key_id: "id-1", sandbox_start_sequence: 9 },
    ];
    await third.step();
    await until(() => third.api.sandboxReports.length === 3);
    expect(third.api.sandboxReports.at(-1)).toMatchObject({
      sequence: 10,
      mode: "on",
    });
    expect(third.api.keys).toHaveLength(1);
  });

  it("recovers a lost marker with one normal mint and reuses the replacement after restart", async () => {
    const first = supervised(undefined, "off");
    writeSecret(first.home.key("rss"), "old-cached-token");
    const entry = assigned(
      "rss",
      "0.0.1",
      first.server.serve("rss", connectorCode()),
      { key_id: "lost-id", sandbox_start_sequence: 20 },
    );
    first.api.connectors = [entry];
    await first.step();
    expect(first.api.keys).toHaveLength(1);
    await first.supervisor.stop();
    const next = supervised(undefined, "off", first);
    next.api.connectors = [
      { ...entry, key_id: "id-1", sandbox_start_sequence: 1 },
    ];
    await next.step();
    await until(() => next.api.sandboxReports.length === 2);
    expect(next.api.keys).toHaveLength(1);
    expect(next.api.sandboxReports.map((r) => r.sequence)).toEqual([1, 2]);
  });

  it("stops retrying a launch once the server has fenced it", async () => {
    const { api, server, step, poll } = supervised(undefined, "off");
    const report = vi.spyOn(api, "reportSandbox").mockResolvedValue("conflict");
    const entry = assigned(
      "rss",
      "0.0.1",
      server.serve("rss", connectorCode()),
    );
    api.connectors = [entry];
    await step();
    api.connectors = [{ ...entry, key_id: "id-1", sandbox_start_sequence: 8 }];
    await poll();
    await poll();
    expect(report).toHaveBeenCalledOnce();
  });

  it("continues with the cached credential when its reservation cannot be read", async () => {
    const { home, api, server, step, starts } = supervised(undefined, "off");
    writeSecret(home.key("rss"), "cached");
    mkdirSync(home.minted("rss"));
    api.connectors = [
      assigned("rss", "0.0.1", server.serve("rss", connectorCode()), {
        key_id: "id-1",
      }),
    ];
    await step();
    await until(() => starts("rss").length === 1);
    expect(api.keys).toEqual([]);
    expect(api.sandboxReports).toEqual([]);
  });

  it.each([
    ["empty", ""],
    ["truncated", '{"version":"0.0.1","start_seq'],
    ["not an object", "null"],
    ["missing its sequence", '{"version":"0.0.1"}'],
    ["holding a version that is no text", '{"version":1,"start_sequence":4}'],
    ["holding a negative sequence", '{"version":"0.0.1","start_sequence":-1}'],
    ["only a version", "0.0.1"],
  ])(
    "takes a launch record that is %s as lost, and mints a key it reports with",
    async (_, text) => {
      const { home, api, server, step, starts, lines } = supervised(
        undefined,
        "off",
      );
      writeSecret(home.key("rss"), "cached");
      writeWhole(home.minted("rss"), text);
      const mint = api.mint.bind(api);
      let heldAtMint: string | undefined;
      vi.spyOn(api, "mint").mockImplementation((plugin) => {
        heldAtMint = readFileSync(home.minted("rss"), "utf8");
        return mint(plugin);
      });
      api.connectors = [
        assigned("rss", "0.0.1", server.serve("rss", connectorCode()), {
          key_id: "old-id",
          key_minted: true,
          sandbox_start_sequence: 9,
        }),
      ];
      await step();
      await until(() => starts("rss").length === 1);
      expect(heldAtMint).toBe('{"version":null,"start_sequence":0}');
      expect(api.keys).toHaveLength(1);
      expect(starts("rss")[0]?.key).toBe(sha256(api.keys[0] ?? ""));
      expect(api.sandboxReports).toEqual([
        { plugin: "rss", keyId: "id-1", mode: "off", sequence: 1 },
      ]);
      expect(readFileSync(home.minted("rss"), "utf8")).toBe(
        '{"version":"0.0.1","start_sequence":1}',
      );
      expect(lines.join("\n")).not.toContain("could not record");
    },
  );

  describe("when a file the sandbox was given is replaced", () => {
    const running = async (name = "resolv.conf") => {
      const folder = scratch();
      const link = join(folder, name);
      const file = join(folder, "stub-resolv.conf");
      writeFileSync(file, "nameserver 127.0.0.1\n");
      symlinkSync(file, link);
      const counted = { decisions: 0 };
      const host = supervised(undefined, () => {
        counted.decisions += 1;
        return Promise.resolve({
          mode: "on",
          inputs: takeInputs([link], join(folder, "nsswitch.conf")),
        });
      });
      const entry = assigned(
        "rss",
        "0.0.1",
        host.server.serve("rss", connectorCode()),
      );
      host.api.connectors = [entry];
      await host.step();
      await until(() => host.starts("rss").length === 1);
      host.api.connectors = [{ ...entry, key_id: "id-1", key_minted: true }];
      await host.poll();
      const replace = (): void => {
        const next = join(folder, "next");
        writeFileSync(next, "nameserver 127.0.0.2\n");
        renameSync(next, file);
      };
      const after = async (ms: number): Promise<void> => {
        host.clock.advance(ms);
        await host.step();
      };
      return { ...host, folder, link, file, counted, replace, after };
    };

    it.each(["renamed over", "reached through a link to another"])(
      "starts the connector again, on a fresh decision, once it is %s",
      async (how) => {
        const host = await running();
        await host.after(6000);
        expect(host.spawned("rss")).toBe(1);
        if (how === "renamed over") host.replace();
        else {
          const other = join(host.folder, "other.conf");
          writeFileSync(other, "nameserver 127.0.0.3\n");
          rmSync(host.link);
          symlinkSync(other, host.link);
        }
        await host.after(1000);
        expect(host.spawned("rss")).toBe(1);
        await host.after(5000);
        await until(() => host.starts("rss").length === 2);
        expect(host.counted.decisions).toBe(2);
        expect(host.api.sandboxReports.map((r) => r.sequence)).toEqual([1, 2]);
        expect(host.api.keys).toHaveLength(1);
        expect(host.lines.join("\n")).toContain(
          "stopping, since a system file its sandbox was given has been replaced",
        );
        await host.after(60_000);
        expect(host.spawned("rss")).toBe(2);
      },
    );

    it("waits until it is left alone, and does nothing once it is put back", async () => {
      const host = await running();
      for (let change = 0; change < 4; change++) {
        host.replace();
        await host.after(3000);
      }
      expect(host.spawned("rss")).toBe(1);
      await host.after(5000);
      await until(() => host.starts("rss").length === 2);
      renameSync(host.file, `${host.file}.aside`);
      await host.after(4000);
      renameSync(`${host.file}.aside`, host.file);
      await host.after(4000);
      await host.after(6000);
      expect(host.spawned("rss")).toBe(2);
    });

    it.each([
      ["resolv.conf", 1],
      ["nsswitch.conf", 2],
    ])(
      "once %s is written in place, has started the connector %i time(s)",
      async (name, starts) => {
        const host = await running(name);
        for (let change = 0; change < 3; change++) {
          writeFileSync(host.file, `# ${String(change)}\n`);
          const on = new Date(Date.now() + (change + 1) * minute);
          utimesSync(host.file, on, on);
          await host.after(1000);
        }
        await host.after(6000);
        await until(() => host.starts("rss").length === starts);
        expect(host.spawned("rss")).toBe(starts);
      },
    );

    it("waits longer between restarts while the files keep changing, and starts over once they are left alone", async () => {
      const host = await running();
      const restarted = async (wait: number): Promise<void> => {
        const before = host.spawned("rss");
        host.replace();
        await host.after(1000);
        await host.after(wait - 2000);
        expect(host.spawned("rss"), String(wait)).toBe(before);
        await host.after(1000);
        expect(host.spawned("rss"), String(wait)).toBe(before + 1);
      };
      await restarted(6000);
      for (const minutes of [1, 2, 4, 8, 15, 15])
        await restarted(minutes * minute);
      await host.after(60 * minute);
      await restarted(6000);
      await restarted(minute);
    });

    it("stops a paused connector and leaves it stopped", async () => {
      const host = await running();
      host.api.connectors = host.api.connectors.map((entry) => ({
        ...entry,
        paused: true,
      }));
      await host.poll();
      expect(host.supervisor.status().connectors[0]?.state).toBe("running");
      host.replace();
      await host.after(1000);
      await host.after(5000);
      expect(host.supervisor.status().connectors[0]).toMatchObject({
        state: "stopped",
        detail: "paused by the owner",
      });
      await host.poll();
      expect(host.spawned("rss")).toBe(1);
    });
  });

  it("starts nothing while the host cannot check the sandbox, and waits longer each time, but for one try at once when the owner asks for a run", async () => {
    let decisions = 0;
    const host = supervised(undefined, () => {
      decisions += 1;
      return Promise.resolve({ mode: decisions < 4 ? "unknown" : "on" });
    });
    const entry = assigned(
      "rss",
      "0.0.1",
      host.server.serve("rss", connectorCode()),
      { run_requested_at: "2026-11-23T09:00:00Z" },
    );
    host.api.connectors = [entry];
    await host.step();
    await host.step();
    expect(decisions).toBe(2);
    for (const [tried, wait] of [10_000, 20_000].entries()) {
      expect(host.spawned("rss")).toBe(0);
      expect(host.supervisor.status().connectors[0]).toMatchObject({
        state: "stopped",
        detail: "the host could not check the operating-system sandbox",
      });
      host.clock.advance(wait - 1);
      await host.step();
      expect(decisions).toBe(tried + 2);
      host.clock.advance(1);
      await host.step();
      expect(decisions).toBe(tried + 3);
    }
    await until(() => host.starts("rss").length === 1);
    expect(host.api.keys).toHaveLength(1);
    expect(
      host.lines.filter((line) => line.includes("not started")),
    ).toHaveLength(3);
    host.api.connectors = [{ ...entry, key_id: "id-1", key_minted: true }];
    await host.poll();
    await until(() => host.api.sandboxReports.length === 1);
    expect(host.api.sandboxReports[0]?.mode).toBe("on");
  });

  describe("while a connector runs without the sandbox", () => {
    const running = async (
      ...modes: ["on" | "off", ...("on" | "off" | "unknown")[]]
    ) => {
      const counted = { decisions: 0 };
      const hooks: { deciding?: (() => Promise<void>) | undefined } = {};
      const host = supervised(undefined, async () => {
        const mode = modes[counted.decisions] ?? modes.at(-1) ?? "on";
        counted.decisions += 1;
        await hooks.deciding?.();
        return { mode };
      });
      const entry = assigned(
        "rss",
        "0.0.1",
        host.server.serve("rss", connectorCode()),
      );
      host.api.connectors = [entry];
      await host.step();
      await until(() => host.starts("rss").length === 1);
      host.api.connectors = [{ ...entry, key_id: "id-1", key_minted: true }];
      const checked = async (wait: number): Promise<void> => {
        const before = counted.decisions;
        host.clock.advance(wait - 1000);
        await host.step();
        expect(counted.decisions, String(wait)).toBe(before);
        host.clock.advance(1000);
        await host.step();
        expect(counted.decisions, String(wait)).toBeGreaterThan(before);
      };
      return { ...host, counted, hooks, checked };
    };

    it("checks again after growing waits, and starts it in the sandbox once that works", async () => {
      const host = await running("off", "off", "unknown", "on");
      await host.checked(minute);
      await host.checked(2 * minute);
      expect(host.spawned("rss")).toBe(1);
      await host.checked(4 * minute);
      await until(() => host.starts("rss").length === 2);
      await until(() => host.api.sandboxReports.length === 2);
      expect(host.api.sandboxReports.map((r) => r.mode)).toEqual(["off", "on"]);
      expect(host.api.keys).toHaveLength(1);
      expect(host.lines.join("\n")).toContain(
        "stopping, since the operating-system sandbox can start again",
      );
      const { decisions } = host.counted;
      for (let hour = 0; hour < 3; hour++) {
        host.clock.advance(60 * minute);
        await host.step();
      }
      expect(host.counted.decisions).toBe(decisions);
      expect(host.spawned("rss")).toBe(2);
    });

    it("keeps its growing wait when the next start is without the sandbox again", async () => {
      const host = await running("off", "on", "off", "off");
      await host.checked(minute);
      await until(() => host.starts("rss").length === 2);
      await host.checked(2 * minute);
      await host.checked(4 * minute);
      expect(host.spawned("rss")).toBe(2);
    });

    it("leaves one paused during the check to finish its run", async () => {
      const host = await running("off", "on");
      host.hooks.deciding = async () => {
        host.hooks.deciding = undefined;
        host.api.connectors = host.api.connectors.map((entry) => ({
          ...entry,
          paused: true,
        }));
        host.clock.advance(minute);
        await host.supervisor.step();
      };
      await host.checked(minute);
      await host.step();
      expect(host.spawned("rss")).toBe(1);
      expect(host.supervisor.status().connectors[0]?.state).toBe("running");
      expect(host.lines.join("\n")).not.toContain("stopping, since");
    });
  });

  it("runs each start as its own decision says, and never decides from an exit", async () => {
    const modes = ["off", "on", "on"] as const;
    let decisions = 0;
    const host = supervised(undefined, () => {
      const mode = modes[decisions] ?? "on";
      decisions += 1;
      return Promise.resolve({ mode });
    });
    const entry = assigned(
      "rss",
      "0.0.1",
      host.server.serve("rss", connectorCode({ exit: 1 })),
    );
    host.api.connectors = [entry];
    await host.step();
    host.api.connectors = [{ ...entry, key_id: "id-1", key_minted: true }];
    for (let start = 1; start < modes.length; start++) {
      await until(
        () => host.supervisor.status().connectors[0]?.state === "stopped",
      );
      host.clock.advance(5 * 60_000);
      await host.step();
      await until(() => host.spawned("rss") === start + 1);
    }
    expect(host.api.sandboxReports.map((r) => r.mode)).toEqual([...modes]);
  });

  it("starts and stops the connector while a mode report is still unanswered", async () => {
    const { api, server, step, starts, supervisor } = supervised(
      undefined,
      "off",
    );
    let finish: (() => void) | undefined;
    const pending = new Promise<"accepted">((resolve) => {
      finish = () => {
        resolve("accepted");
      };
    });
    const report = vi.spyOn(api, "reportSandbox").mockReturnValue(pending);
    api.connectors = [
      assigned("rss", "0.0.1", server.serve("rss", connectorCode())),
    ];
    try {
      await Promise.race([
        step(),
        new Promise<never>((_, reject) => {
          const timeout = setTimeout(() => {
            reject(new Error("start waited for the report"));
          }, 1000);
          timeout.unref();
        }),
      ]);
      await until(() => starts("rss").length === 1);
      expect(report).toHaveBeenCalledOnce();
      await supervisor.stop();
      expect(report.mock.calls[0]?.[4]?.aborted).toBe(true);
    } finally {
      finish?.();
    }
  });

  it.each(["old-id", "replacement"])(
    "checks the cached credential's own ID (%s) before reporting a polled key",
    async (ownId) => {
      const { api, server, step, starts, home } = supervised(undefined, "off");
      writeSecret(home.key("rss"), "cached-test-token");
      writeWhole(home.minted("rss"), '{"version":"0.0.1","start_sequence":0}');
      const identity = vi.spyOn(api, "connectorKeyId").mockResolvedValue(ownId);
      api.connectors = [
        assigned("rss", "0.0.1", server.serve("rss", connectorCode()), {
          key_id: "replacement",
          key_minted: true,
        }),
      ];
      await step();
      await until(() => starts("rss").length === 1);
      expect(identity.mock.calls[0]?.[0]).toBe("cached-test-token");
      expect(api.sandboxReports).toEqual(
        ownId === "replacement"
          ? [{ plugin: "rss", keyId: "replacement", mode: "off", sequence: 1 }]
          : [],
      );
    },
  );

  it("reports a cached launch once a later poll supplies its live key ID", async () => {
    const { api, server, step, poll, home, starts } = supervised(
      undefined,
      "off",
    );
    writeSecret(home.key("rss"), "cached-token");
    writeWhole(home.minted("rss"), '{"version":"0.0.1","start_sequence":0}');
    vi.spyOn(api, "connectorKeyId").mockResolvedValue("cached-id");
    const entry = assigned(
      "rss",
      "0.0.1",
      server.serve("rss", connectorCode()),
    );
    api.connectors = [entry];
    await step();
    expect(api.sandboxReports).toHaveLength(0);
    api.connectors = [{ ...entry, key_id: "cached-id" }];
    await poll();
    await until(
      () => starts("rss").length === 1 && api.sandboxReports.length === 1,
    );
    expect(api.sandboxReports[0]?.keyId).toBe("cached-id");
  });

  it("reports the fresh key before registration and retries a refusal once per poll while the process runs", async () => {
    const { api, server, step, poll, starts, supervisor, home, lines } =
      supervised(undefined, "off");
    const code = server.serve("rss", connectorCode());
    const entry = assigned("rss", "0.0.1", code);
    api.connectors = [entry];
    api.sandboxRefused = true;
    await step();
    await until(() => starts("rss").length === 1);
    const first = supervisor.status().connectors[0];
    expect(first).toMatchObject({ state: "running", sandboxed: false });
    expect(starts("rss")[0]?.execArgv).toEqual(
      permissionFlags(realpathSync(home.codeFile("rss", code.sha256))),
    );
    expect(api.sandboxReports).toEqual([
      { plugin: "rss", keyId: "id-1", mode: "off", sequence: 1 },
    ]);
    await step();
    expect(api.sandboxReports).toHaveLength(1);
    api.connectors = [{ ...entry, key_id: "id-1", key_minted: true }];
    await poll();
    api.sandboxRefused = false;
    await poll();
    await poll();
    expect(api.sandboxReports).toHaveLength(3);
    expect(api.sandboxReports.map((r) => r.sequence)).toEqual([1, 1, 1]);
    expect(
      lines.filter((line) =>
        line.includes("could not report its sandbox mode"),
      ),
    ).toHaveLength(1);
    expect(supervisor.status().connectors[0]?.pid).toBe(first?.pid);
    expect(api.reports).toEqual([]);
  });

  it("does not retry a previous launch report across a rekey or reassignment", async () => {
    const { api, server, step, poll } = supervised(undefined, "off");
    const entry = assigned(
      "rss",
      "0.0.1",
      server.serve("rss", connectorCode()),
    );
    api.connectors = [entry];
    api.sandboxRefused = true;
    await step();
    api.connectors = [{ ...entry, key_id: "replacement" }];
    await poll();
    api.connectors = [];
    await poll();
    expect(api.sandboxReports).toEqual([
      { plugin: "rss", keyId: "id-1", mode: "off", sequence: 1 },
    ]);
    api.connectors = [entry];
    await poll();
    expect(api.sandboxReports.at(-1)).toEqual({
      plugin: "rss",
      keyId: "id-2",
      mode: "off",
      sequence: 1,
    });
  });
  it("mints a key it holds as mode 600 and starts the connector on it, with the key in no argument, log line or status", async () => {
    const { api, server, step, starts, home, supervisor, lines } = supervised();
    api.connectors = [
      assigned("rss", "0.0.1", server.serve("rss-1", connectorCode())),
    ];
    await step();
    await until(() => starts("rss").length === 1);
    const [started] = starts("rss");
    const key = api.keys[0] ?? "";
    expect(api.keys).toHaveLength(1);
    expect(started?.key).toBe(sha256(key));
    expect(statSync(home.key("rss")).mode & 0o777).toBe(0o600);
    expect(statSync(home.hostKey, { throwIfNoEntry: false })).toBeUndefined();
    const everything = [
      JSON.stringify(started?.args),
      JSON.stringify(started?.execArgv),
      lines.join("\n"),
      JSON.stringify(supervisor.status()),
      everyFile(home.logs),
    ].join("\n");
    expect(everything).not.toContain(key);
    // The witness: the key is there to find, in its own file.
    expect(everyFile(home.connectors)).toContain(key);
  });

  it("starts the connector with the permission model on, reading only its code file", async () => {
    const { api, server, step, starts, home } = supervised();
    const code = server.serve("rss-1", connectorCode());
    api.connectors = [assigned("rss", "0.0.1", code)];
    await step();
    await until(() => starts("rss").length === 1);
    const file = realpathSync(home.codeFile("rss", code.sha256));
    const [started] = starts("rss");
    expect(started?.execArgv).toEqual(permissionFlags(file));
    expect(started?.execArgv).not.toContain("--allow-worker");
    expect(started?.execArgv).toContain(
      `--max-old-space-size=${String(maxHeapMb)}`,
    );
    expect(started?.args).toEqual(["--every", "15m"]);
  });

  describe("the run interval", () => {
    it("starts each connector at the interval Marfa answers for it", async () => {
      const { api, server, step, starts, supervisor } = supervised();
      api.connectors = [
        assigned("rss", "0.0.1", server.serve("rss-1", connectorCode()), {
          run_every_minutes: 5,
        }),
        assigned("news", "0.0.1", server.serve("news-1", connectorCode()), {
          run_every_minutes: 1440,
        }),
      ];
      await step();
      await until(
        () => starts("rss").length === 1 && starts("news").length === 1,
      );
      expect(starts("rss")[0]?.args).toEqual(["--every", "5m"]);
      expect(starts("news")[0]?.args).toEqual(["--every", "1440m"]);
      expect(
        supervisor.status().connectors.map((one) => one.everyMinutes),
      ).toEqual([5, 1440]);
    });

    it("restarts a running connector once, through the graceful stop, when the interval changes", async () => {
      const { api, server, step, poll, starts, home, lines, spawned } =
        supervised();
      const code = server.serve("rss-1", connectorCode());
      api.connectors = [assigned("rss", "0.0.1", code)];
      await step();
      await until(() => starts("rss").length === 1);
      api.connectors = [
        assigned("rss", "0.0.1", code, { run_every_minutes: 30 }),
      ];
      await poll();
      await until(() => starts("rss").length === 2);
      expect(logOf(home, "rss")).toContain("TERM");
      expect(lines).toContain(
        "rss: stopping, since its run interval changed from 15 to 30 minutes",
      );
      expect(starts("rss")[1]?.args).toEqual(["--every", "30m"]);
      expect(api.keys).toHaveLength(1);
      await poll();
      await poll();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(spawned("rss")).toBe(2);
      expect(logOf(home, "rss").split("TERM")).toHaveLength(2);
    });

    it("never restarts a connector whose interval is unchanged", async () => {
      const { api, server, step, poll, starts, home, spawned } = supervised();
      const code = server.serve("rss-1", connectorCode());
      api.connectors = [
        assigned("rss", "0.0.1", code, { run_every_minutes: 45 }),
      ];
      await step();
      await until(() => starts("rss").length === 1);
      for (let looks = 0; looks < 3; looks++) {
        api.connectors = [
          assigned("rss", "0.0.1", code, { run_every_minutes: 45 }),
        ];
        await poll();
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(spawned("rss")).toBe(1);
      expect(logOf(home, "rss")).not.toContain("TERM");
    });

    it("restarts at once, with no crash back-off, and leaves the other connector alone", async () => {
      const { api, server, step, poll, starts, lines, supervisor, spawned } =
        supervised();
      const rss = server.serve("rss-1", connectorCode());
      const news = server.serve("news-1", connectorCode());
      api.connectors = [
        assigned("rss", "0.0.1", rss),
        assigned("news", "0.0.1", news, { run_every_minutes: 60 }),
      ];
      await step();
      await until(
        () => starts("rss").length === 1 && starts("news").length === 1,
      );
      api.connectors = [
        assigned("rss", "0.0.1", rss, { run_every_minutes: 5 }),
        assigned("news", "0.0.1", news, { run_every_minutes: 60 }),
      ];
      await poll();
      await until(() => starts("rss").length === 2);
      expect(starts("rss")[1]?.args).toEqual(["--every", "5m"]);
      expect(spawned("news")).toBe(1);
      expect(lines.join("\n")).not.toContain("starts again in");
      expect(supervisor.status().connectors[0]).toMatchObject({
        plugin: "rss",
        state: "running",
        everyMinutes: 5,
      });
      expect(supervisor.status().connectors[0]).not.toHaveProperty("nextStart");
      expect(supervisor.status().connectors[1]).toMatchObject({
        plugin: "news",
        everyMinutes: 60,
      });
    });

    it("restarts exactly once, at the new interval, when the interval changes with the version", async () => {
      const { api, server, step, poll, starts, spawned } = supervised();
      const first = server.serve("rss-1", connectorCode());
      api.connectors = [assigned("rss", "0.0.1", first)];
      await step();
      await until(() => starts("rss").length === 1);
      const second = server.serve("rss-2", `${connectorCode()}// two\n`);
      api.connectors = [
        assigned("rss", "0.0.2", second, { run_every_minutes: 30 }),
      ];
      await poll();
      await until(() => starts("rss").length === 2);
      await poll();
      await poll();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(spawned("rss")).toBe(2);
      expect(starts("rss")[1]?.args).toEqual(["--every", "30m"]);
    });

    describe("when Marfa gives no usable interval", () => {
      const refused =
        "rss: Marfa did not say how often it runs (run_every_minutes is missing), so it does not start; update Marfa to v0.0.129 or later";

      it("starts nothing for a Marfa that omits the field, says why once, and says it in status", async () => {
        const { api, server, step, poll, spawned, lines, supervisor } =
          supervised();
        const code = server.serve("rss-1", connectorCode());
        api.connectors = [withoutInterval(assigned("rss", "0.0.1", code))];
        await step();
        await poll();
        await poll();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(spawned("rss")).toBe(0);
        expect(api.keys).toHaveLength(0);
        expect(lines.filter((line) => line === refused)).toHaveLength(1);
        const [one] = supervisor.status().connectors;
        expect(one).toMatchObject({
          state: "stopped",
          detail:
            "Marfa did not say how often it runs; update Marfa to v0.0.129 or later",
        });
        expect(one).not.toHaveProperty("everyMinutes");
      });

      it.each([4, 1441, 15.5, 0, -15, null, "15"])(
        "starts nothing for %j",
        async (value) => {
          const { api, server, step, poll, spawned, lines, supervisor } =
            supervised();
          const code = server.serve("rss-1", connectorCode());
          api.connectors = [
            assigned("rss", "0.0.1", code, {
              run_every_minutes: value as number,
            }),
          ];
          await step();
          await poll();
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(spawned("rss")).toBe(0);
          expect(
            lines.filter((line) => line.includes("does not start")),
          ).toEqual([
            `rss: Marfa did not say how often it runs (run_every_minutes is ${JSON.stringify(value)}), so it does not start; update Marfa to v0.0.129 or later`,
          ]);
          expect(supervisor.status().connectors[0]?.detail).toContain(
            "v0.0.129",
          );
        },
      );

      it("logs again for a different value, and starts normally once a valid one arrives", async () => {
        const { api, server, step, poll, starts, lines, supervisor } =
          supervised();
        const code = server.serve("rss-1", connectorCode());
        api.connectors = [
          assigned("rss", "0.0.1", code, { run_every_minutes: 3 }),
        ];
        await step();
        api.connectors = [
          assigned("rss", "0.0.1", code, { run_every_minutes: 2000 }),
        ];
        await poll();
        expect(lines.filter((line) => line.includes("does not start"))).toEqual(
          [
            "rss: Marfa did not say how often it runs (run_every_minutes is 3), so it does not start; update Marfa to v0.0.129 or later",
            "rss: Marfa did not say how often it runs (run_every_minutes is 2000), so it does not start; update Marfa to v0.0.129 or later",
          ],
        );
        expect(starts("rss")).toHaveLength(0);
        api.connectors = [
          assigned("rss", "0.0.1", code, { run_every_minutes: 20 }),
        ];
        await poll();
        await until(() => starts("rss").length === 1);
        expect(starts("rss")[0]?.args).toEqual(["--every", "20m"]);
        expect(supervisor.status().connectors[0]).toMatchObject({
          state: "running",
          everyMinutes: 20,
        });
      });

      it("starts normally when the field arrives after a poll without it", async () => {
        const { api, server, step, poll, starts, lines } = supervised();
        const code = server.serve("rss-1", connectorCode());
        api.connectors = [withoutInterval(assigned("rss", "0.0.1", code))];
        await step();
        expect(starts("rss")).toHaveLength(0);
        expect(lines).toContain(refused);
        api.connectors = [assigned("rss", "0.0.1", code)];
        await poll();
        await until(() => starts("rss").length === 1);
        expect(starts("rss")[0]?.args).toEqual(["--every", "15m"]);
      });

      it("keeps a paused connector paused without complaint", async () => {
        const { api, server, step, poll, spawned, lines } = supervised();
        const code = server.serve("rss-1", connectorCode());
        api.connectors = [
          withoutInterval(assigned("rss", "0.0.1", code, { paused: true })),
        ];
        await step();
        await poll();
        expect(spawned("rss")).toBe(0);
        expect(lines).not.toContain(refused);
      });
    });

    it("starts no paused connector for an interval change", async () => {
      const { api, server, step, poll, spawned, supervisor } = supervised();
      const code = server.serve("rss-1", connectorCode());
      api.connectors = [
        assigned("rss", "0.0.1", code, { paused: true, run_every_minutes: 15 }),
      ];
      await step();
      api.connectors = [
        assigned("rss", "0.0.1", code, { paused: true, run_every_minutes: 30 }),
      ];
      await poll();
      await poll();
      expect(spawned("rss")).toBe(0);
      expect(supervisor.status().connectors[0]).toMatchObject({
        state: "stopped",
        detail: "paused by the owner",
        everyMinutes: 30,
      });
    });

    it("lets a running connector finish for a pause that comes with a new interval, then starts it at that interval once resumed", async () => {
      const { api, server, step, poll, starts, home, clock, supervisor } =
        supervised();
      const code = server.serve("rss-1", connectorCode("stops-when-woken"));
      api.connectors = [assigned("rss", "0.0.1", code)];
      await step();
      await until(() => starts("rss").length === 1);
      clock.advance(minute);
      api.connectors = [
        assigned("rss", "0.0.1", code, {
          paused: true,
          run_every_minutes: 30,
        }),
      ];
      await poll();
      await until(() => supervisor.status().connectors[0]?.state === "stopped");
      expect(logOf(home, "rss")).not.toContain("TERM");
      expect(starts("rss")).toHaveLength(1);
      api.connectors = [
        assigned("rss", "0.0.1", code, { run_every_minutes: 30 }),
      ];
      await poll();
      await until(() => starts("rss").length === 2);
      expect(starts("rss")[1]?.args).toEqual(["--every", "30m"]);
    });
  });

  it("gives the connector exactly its listed environment", async () => {
    const env = {
      PATH: process.env["PATH"],
      HOME: "/srv/linux/someone",
      TZ: "Europe/London",
      LANG: "en_GB.UTF-8",
      LC_TIME: "en_GB.UTF-8",
      OTEL_SERVICE_NAME: "not-sent",
      MARFA_OTEL_SAMPLE_RATIO: "0.1",
      SECRET_OF_THE_HOST: "kept",
      MARFA_CONNECTOR_STAND_INS: "1",
      NODE_OPTIONS: "--inspect",
    };
    const { api, server, step, starts } = supervised(env);
    api.connectors = [
      assigned("rss", "0.0.1", server.serve("rss-1", connectorCode())),
    ];
    await step();
    await until(() => starts("rss").length === 1);
    const [started] = starts("rss");
    expect(started?.names).toEqual(
      [
        "HOME",
        "LANG",
        "LC_TIME",
        "MARFA_API_KEY",
        "MARFA_API_URL",
        "PATH",
        "TZ",
      ].sort(),
    );
    expect(started?.env["MARFA_API_URL"]).toBe("https://marfa.example.com");
    expect(started?.env["TZ"]).toBe("Europe/London");
  });

  it("passes the telemetry settings only when the host was given an endpoint", async () => {
    const { api, server, step, starts } = supervised({
      PATH: process.env["PATH"],
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.com",
      OTEL_SERVICE_NAME: "a-connector",
      MARFA_OTEL_SAMPLE_RATIO: "0.1",
    });
    api.connectors = [
      assigned("rss", "0.0.1", server.serve("rss-1", connectorCode())),
    ];
    await step();
    await until(() => starts("rss").length === 1);
    expect(starts("rss")[0]?.names).toEqual(
      [
        "MARFA_API_KEY",
        "MARFA_API_URL",
        "MARFA_OTEL_SAMPLE_RATIO",
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "OTEL_SERVICE_NAME",
        "PATH",
      ].sort(),
    );
  });

  it("keeps no code whose SHA-256 differs, and the running version stays", async () => {
    const {
      api,
      server,
      step,
      poll,
      starts,
      home,
      supervisor,
      lines,
      spawned,
    } = supervised();
    const first = server.serve("rss-1", connectorCode());
    api.connectors = [assigned("rss", "0.0.1", first)];
    await step();
    await until(() => starts("rss").length === 1);
    const pid = supervisor.status().connectors[0]?.pid;
    const second = server.serve("rss-2", `${connectorCode()}// two\n`);
    const wrong = { ...second, sha256: sha256("something else") };
    api.connectors = [assigned("rss", "0.0.2", wrong)];
    await poll();
    expect(lines.join("\n")).toContain(
      `has SHA-256 ${second.sha256} where the plugin names ${wrong.sha256}, so it was not kept`,
    );
    expect(existsSync(home.codeFile("rss", wrong.sha256))).toBe(false);
    expect(existsSync(home.codeFile("rss", second.sha256))).toBe(false);
    expect(supervisor.status().connectors[0]).toMatchObject({
      state: "running",
      pid,
    });
    expect(api.keys).toHaveLength(1);
    expect(spawned("rss")).toBe(1);
  });

  it("does not start a paused connector", async () => {
    const { api, server, step, starts, supervisor, spawned } = supervised();
    const code = server.serve("rss-1", connectorCode());
    const news = server.serve("news-1", connectorCode());
    api.connectors = [
      assigned("rss", "0.0.1", code),
      assigned("news", "0.0.1", news, { paused: true }),
    ];
    await step();
    await until(() => starts("rss").length === 1);
    expect(spawned("news")).toBe(0);
    expect(supervisor.status().connectors[1]).toMatchObject({
      state: "stopped",
      detail: "paused by the owner",
    });
  });

  it("wakes a running connector once when it is paused, never stops it, and sends SIGTERM for no pause", async () => {
    const { api, server, step, poll, starts, home, clock, supervisor } =
      supervised();
    const code = server.serve("rss-1", connectorCode());
    api.connectors = [assigned("rss", "0.0.1", code)];
    await step();
    await until(() => starts("rss").length === 1);
    clock.advance(minute);
    api.connectors = [assigned("rss", "0.0.1", code, { paused: true })];
    await poll();
    await until(() => logOf(home, "rss").includes("WOKEN"));
    const pid = supervisor.status().connectors[0]?.pid;
    expect(supervisor.status().connectors[0]).toMatchObject({
      state: "running",
      detail: "paused by the owner; finishing the run under way",
      pid,
    });
    await poll();
    await poll();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(logOf(home, "rss").split("WOKEN")).toHaveLength(2);
    expect(logOf(home, "rss")).not.toContain("TERM");
    expect(supervisor.status().connectors[0]).toMatchObject({
      state: "running",
      pid,
    });
    api.connectors = [assigned("rss", "0.0.1", code)];
    await poll();
    api.connectors = [assigned("rss", "0.0.1", code, { paused: true })];
    await poll();
    await until(() => logOf(home, "rss").split("WOKEN").length === 3);
    expect(logOf(home, "rss")).not.toContain("TERM");
  });

  it("does not restart a connector that exits 0 while paused, and starts it at the next look once it is resumed, with no back-off", async () => {
    const {
      api,
      server,
      step,
      poll,
      starts,
      home,
      clock,
      supervisor,
      spawned,
    } = supervised();
    const code = server.serve("rss-1", connectorCode("stops-when-woken"));
    api.connectors = [assigned("rss", "0.0.1", code)];
    await step();
    await until(() => starts("rss").length === 1);
    clock.advance(minute);
    api.connectors = [assigned("rss", "0.0.1", code, { paused: true })];
    await poll();
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    expect(supervisor.status().connectors[0]).toMatchObject({
      detail: "paused by the owner",
      lastExit: expect.stringContaining("exited 0") as unknown,
    });
    expect(logOf(home, "rss")).toContain("WOKEN");
    expect(logOf(home, "rss")).not.toContain("TERM");
    for (let look = 0; look < 12; look++) await poll();
    expect(spawned("rss")).toBe(1);
    expect(supervisor.status().connectors[0]?.nextStart).toBeUndefined();
    api.connectors = [assigned("rss", "0.0.1", code)];
    await poll();
    await until(() => starts("rss").length === 2);
    expect(supervisor.status().connectors[0]?.state).toBe("running");
  });

  it("does not start a connector that exits 0 by itself again until a look shows it not paused", async () => {
    const { api, server, step, poll, starts, clock, supervisor } = supervised();
    // What a connector does when its run start reads a pause the host has not seen yet.
    const code = server.serve("rss-1", connectorCode({ exit: 0 }));
    api.connectors = [assigned("rss", "0.0.1", code)];
    await step();
    await until(() => starts("rss").length === 1);
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    // Well past the wait after an ordinary exit, still before the next look.
    clock.advance(30_000);
    await step();
    expect(supervisor.status().connectors[0]).toMatchObject({
      state: "stopped",
      detail:
        "it stopped itself for a pause; it starts again once Marfa says it is not paused",
    });
    expect(starts("rss")).toHaveLength(1);
    api.connectors = [assigned("rss", "0.0.1", code, { paused: true })];
    await poll();
    expect(starts("rss")).toHaveLength(1);
    api.connectors = [assigned("rss", "0.0.1", code)];
    await poll();
    await until(() => starts("rss").length === 2);
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    await poll();
    await until(() => starts("rss").length === 3);
  });

  it("starts a connector at once after it stopped for a pause even when it crashed before", async () => {
    const { api, server, step, poll, starts, clock, supervisor } = supervised();
    const crash = server.serve("rss-1", connectorCode({ exit: 1 }));
    api.connectors = [assigned("rss", "0.0.1", crash)];
    // Enough crashes that the wait to start again is longer than the two
    // looks below, so only clearing it on pause lets the resumed look start it.
    const crashes = 9;
    for (let made = 1; made <= crashes; made += 1) {
      await step();
      await until(() => starts("rss").length === made);
      await until(() => supervisor.status().connectors[0]?.state === "stopped");
      if (made < crashes) clock.advance(5 * minute);
    }
    api.connectors = [assigned("rss", "0.0.1", crash, { paused: true })];
    await poll();
    expect(starts("rss")).toHaveLength(crashes);
    api.connectors = [assigned("rss", "0.0.1", crash)];
    await poll();
    await until(() => starts("rss").length === crashes + 1);
  });

  it("still stops a paused, running connector with SIGTERM for a new version", async () => {
    const { api, server, step, poll, starts, home, clock, supervisor } =
      supervised();
    const first = server.serve("rss-1", connectorCode());
    api.connectors = [assigned("rss", "0.0.1", first)];
    await step();
    await until(() => starts("rss").length === 1);
    clock.advance(minute);
    const second = server.serve("rss-2", `${connectorCode()}// two\n`);
    api.connectors = [assigned("rss", "0.0.2", second, { paused: true })];
    await poll();
    await until(() => logOf(home, "rss").includes("TERM"));
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    await poll();
    expect(starts("rss")).toHaveLength(1);
  });

  it("wakes a running connector with SIGUSR2 for a run request, and starts a waiting one at once", async () => {
    const { api, server, step, starts, home, clock, supervisor } = supervised();
    const code = server.serve("rss-1", connectorCode());
    const failing = server.serve("news-1", connectorCode({ exit: 1 }));
    api.connectors = [
      assigned("rss", "0.0.1", code),
      assigned("news", "0.0.1", failing),
    ];
    await step();
    await until(
      () => starts("rss").length === 1 && starts("news").length === 1,
    );
    // The failing one is waiting to start again, not still on its way out.
    await until(
      () =>
        supervisor.status().connectors.find((one) => one.plugin === "news")
          ?.state === "stopped",
    );
    await step();
    clock.advance(1000);
    api.connectors = [
      assigned("rss", "0.0.1", code, {
        run_requested_at: "2026-11-23T09:00:01Z",
      }),
      assigned("news", "0.0.1", failing, {
        run_requested_at: "2026-11-23T09:00:01Z",
      }),
    ];
    // Not yet due for its regular poll, so the clock moves to it.
    clock.advance(minute);
    await step();
    await until(() => logOf(home, "rss").includes("WOKEN"));
    await until(() => starts("news").length === 2);
    clock.advance(minute);
    await step();
    expect(logOf(home, "rss").split("WOKEN")).toHaveLength(2);
  });

  it("stops a connector that leaves the host, and deletes its key and code", async () => {
    const { api, server, step, poll, starts, home, supervisor } = supervised();
    api.connectors = [
      assigned("rss", "0.0.1", server.serve("rss-1", connectorCode())),
    ];
    await step();
    await until(() => starts("rss").length === 1);
    expect(existsSync(home.key("rss"))).toBe(true);
    api.connectors = [];
    await poll();
    await until(() => logOf(home, "rss").includes("TERM"));
    expect(existsSync(home.connector("rss"))).toBe(false);
    expect(supervisor.status().connectors).toEqual([]);
  });

  it("starts a connector assigned again while it is being removed once, on a key of its own", async () => {
    const { api, server, step, clock, spawned, supervisor, home, lines } =
      supervised();
    const slow = connectorCode().replace(
      'console.log("TERM"); process.exit(0);',
      'console.log("TERM"); setTimeout(() => process.exit(0), 300);',
    );
    const entry = assigned("rss", "0.0.1", server.serve("rss-1", slow));
    api.connectors = [entry];
    await step();
    await until(() => logOf(home, "rss").includes("START "));
    api.connectors = [];
    clock.advance(pollMs);
    await supervisor.step();
    api.connectors = [entry];
    clock.advance(pollMs);
    await supervisor.step();
    // The witness: it came back while its first process was still stopping.
    expect(lines.some((line) => line.startsWith("rss: stopped"))).toBe(false);
    await supervisor.settled();
    for (let n = 0; n < 3; n++) {
      clock.advance(pollMs);
      await step();
    }
    expect(spawned("rss")).toBe(2);
    expect(api.keys).toHaveLength(2);
    expect(supervisor.status().connectors[0]).toMatchObject({
      state: "running",
    });
  });

  it("stops every connector and deletes their keys and code when Marfa refuses the host's key", async () => {
    const { api, server, step, poll, starts, home, lines } = supervised();
    api.connectors = [
      assigned("rss", "0.0.1", server.serve("rss-1", connectorCode())),
      assigned("news", "0.0.1", server.serve("news-1", connectorCode())),
    ];
    await step();
    await until(
      () => starts("rss").length === 1 && starts("news").length === 1,
    );
    api.answer = { kind: "unlinked" };
    expect(await poll()).toBe("unlinked");
    expect(logOf(home, "rss")).toContain("TERM");
    expect(logOf(home, "news")).toContain("TERM");
    expect(existsSync(home.connectors)).toBe(false);
    expect(lines.join("\n")).toContain("install with a new link");
  });

  describe("while another Marfa answers at its address", () => {
    async function twoRunning() {
      const host = supervised();
      const { api, server, step, starts, supervisor } = host;
      const code = server.serve("one", connectorCode("refused-when-woken"));
      api.connectors = [
        assigned("rss", "0.0.1", code),
        assigned("news", "0.0.1", code),
      ];
      await step();
      const one = (plugin: string) =>
        supervisor.status().connectors.find((held) => held.plugin === plugin);
      const refuse = async (plugin: string): Promise<void> => {
        const pid = one(plugin)?.pid;
        if (pid === undefined) throw new Error(`${plugin} does not run`);
        process.kill(pid, "SIGUSR2");
        await until(() => one(plugin)?.pid !== pid);
        await supervisor.settled();
      };
      const swap = (stranger: boolean): void => {
        api.answer = stranger
          ? { kind: "stranger", reason: "another Marfa answers" }
          : undefined;
        api.mintAnswer = stranger ? { kind: "unlinked" } : undefined;
      };
      await until(
        () => starts("rss").length === 1 && starts("news").length === 1,
      );
      return { ...host, one, refuse, swap };
    }

    it("starts and mints nothing, and starts each connector again on the key it had once its own answers", async () => {
      const { api, clock, home, step, starts, spawned, supervisor, ...host } =
        await twoRunning();
      host.swap(true);
      await host.refuse("rss");
      await step();
      expect(supervisor.status().pollError).toBe("another Marfa answers");
      await host.refuse("news");
      expect(host.lines.at(-1)).toMatch(
        /^news: exited 3 .*; it starts again once the Marfa this host is linked to answers$/,
      );
      for (let n = 0; n < 30; n++) {
        clock.advance(minute);
        await step();
      }
      for (const plugin of ["rss", "news"]) {
        expect(host.one(plugin)).toMatchObject({
          state: "stopped",
          detail:
            "it starts again once the Marfa this host is linked to answers",
        });
        expect(spawned(plugin)).toBe(1);
        expect(existsSync(home.key(plugin))).toBe(true);
      }
      host.swap(false);
      clock.advance(5 * minute);
      await step();
      await until(
        () => starts("rss").length === 2 && starts("news").length === 2,
      );
      for (const plugin of ["rss", "news"]) {
        const [first, again] = starts(plugin);
        expect(again?.key).toBe(first?.key);
      }
      await host.poll();
      expect(api.keys).toHaveLength(2);
      expect(api.reports).toEqual([]);
      expect(supervisor.status().pollError).toBeUndefined();
    });

    it("holds back no connector whose key it refused just after that key was minted", async () => {
      const { api, clock, step, starts, spawned, ...host } = await twoRunning();
      await host.refuse("rss");
      await step();
      await until(() => starts("rss").length === 2);
      expect(api.keys).toHaveLength(3);
      host.swap(true);
      await host.refuse("rss");
      expect(host.one("rss")?.detail).toMatch(/refused.* twice/);
      await step();
      host.swap(false);
      clock.advance(5 * minute);
      await step();
      await until(() => starts("rss").length === 3);
      expect(starts("rss")[2]?.key).toBe(starts("rss")[1]?.key);
      expect(api.keys).toHaveLength(3);
      expect(spawned("rss")).toBe(3);
    });

    it("still says what holds a connector that its own Marfa's answer doesn't start", async () => {
      const { api, server, poll, step, supervisor } = supervised();
      api.connectors = [
        assigned("rss", "0.0.1", server.serve("2", connectorCode({ exit: 2 }))),
        assigned(
          "news",
          "0.0.1",
          server.serve("4", connectorCode({ exit: 4 })),
        ),
      ];
      await step();
      const held = () => supervisor.status().connectors;
      await until(() => held().every((one) => one.lastExit !== undefined));
      expect(held()[1]?.nextStart).toBeDefined();
      api.answer = { kind: "stranger", reason: "another Marfa answers" };
      await poll();
      expect(held().map((one) => one.detail)).toEqual([
        "its code or command line is wrong; it waits for another version",
        "a setting is missing or wrong; it waits for the owner to change its settings or ask for a run",
      ]);
      expect(held()[1]?.nextStart).toBeUndefined();
    });
  });

  it("keeps the connectors running when Marfa cannot be reached, asking again after growing waits", async () => {
    const { api, server, step, poll, starts, supervisor, clock } = supervised();
    api.connectors = [
      assigned("rss", "0.0.1", server.serve("rss-1", connectorCode())),
    ];
    await step();
    await until(() => starts("rss").length === 1);
    const pid = supervisor.status().connectors[0]?.pid;
    api.answer = { kind: "failed", reason: "connect ECONNREFUSED" };
    await poll();
    const polledAt: number[] = [clock.at];
    for (let second = 0; second < 20 * 60; second++) {
      clock.advance(1000);
      const before = api.polls;
      await step();
      if (api.polls > before) polledAt.push(clock.at);
    }
    const waits = polledAt
      .slice(1)
      .map((at, index) => at - (polledAt[index] ?? 0));
    expect(waits.slice(0, 7)).toEqual(
      [10, 20, 40, 80, 160, 300, 300].map((seconds) => seconds * 1000),
    );
    expect(supervisor.status().connectors[0]).toMatchObject({
      state: "running",
      pid,
    });
    expect(supervisor.status().pollError).toBe("connect ECONNREFUSED");
    api.answer = undefined;
    clock.advance(5 * minute);
    await step();
    const back = api.polls;
    clock.advance(minute);
    await step();
    expect(api.polls).toBe(back + 1);
    expect(supervisor.status().pollError).toBeUndefined();
  });

  describe("when a connector's folder is not the host's to change", () => {
    const readOnly: string[] = [];
    const lock = (folder: string): void => {
      mkdirSync(folder, { recursive: true });
      chmodSync(folder, 0o500);
      readOnly.push(folder);
    };
    afterEach(() => {
      for (const folder of readOnly.splice(0))
        if (existsSync(folder)) chmodSync(folder, 0o700);
    });

    it("makes no key it could not keep, waits longer each time, says why, and starts once it can", async () => {
      const { home, api, server, clock, step, supervisor, lines, spawned } =
        supervised();
      api.connectors = [
        assigned("rss", "0.0.1", server.serve("rss", connectorCode())),
        assigned("news", "0.0.1", server.serve("news", connectorCode())),
      ];
      mkdirSync(home.code("rss"), { recursive: true });
      lock(home.connector("rss"));
      for (let n = 0; n < 60; n++) {
        await step();
        clock.advance(1000);
      }
      expect(api.keys.map((key) => key.split("_")[2])).toEqual(["news"]);
      expect(spawned("news")).toBe(1);
      expect(
        lines
          .filter((line) => line.startsWith("rss: "))
          .map((line) => /trying again in (.*)$/.exec(line)?.[1]),
      ).toEqual(["5 s", "10 s", "20 s", "40 s"]);
      const rss = supervisor.status().connectors[0];
      expect(rss?.detail).toMatch(
        /^not started, since its key could not be kept in .*rss \(EACCES\)$/,
      );
      expect(rss?.nextStart).toBeDefined();
      chmodSync(home.connector("rss"), 0o700);
      clock.advance(5 * minute);
      await step();
      expect(spawned("rss")).toBe(1);
      expect(supervisor.status().connectors[0]?.detail).toBe("running");
    });

    it("tries at once when the owner asks for a run, once for each request, and waits 5 s after the first crash once it is mended", async () => {
      const { home, api, server, clock, step, supervisor, lines } =
        supervised();
      const code = server.serve("rss", connectorCode({ exit: 1 }));
      const ask = (at: string): void => {
        api.connectors = [
          assigned("rss", "0.0.1", code, { run_requested_at: at }),
        ];
      };
      mkdirSync(home.code("rss"), { recursive: true });
      lock(home.connector("rss"));
      const tries = (): number =>
        lines.filter((line) => line.includes("trying again in")).length;
      ask("2026-11-23T09:00:00Z");
      for (let n = 0; n < 60; n++) {
        await step();
        clock.advance(1000);
      }
      expect(tries()).toBe(4);
      ask("2026-11-23T09:01:00Z");
      for (let n = 0; n < 10; n++) {
        await step();
        clock.advance(1000);
      }
      expect(tries()).toBe(5);
      chmodSync(home.connector("rss"), 0o700);
      clock.advance(5 * minute);
      await step();
      await until(() => supervisor.status().connectors[0]?.state === "stopped");
      expect(
        Date.parse(supervisor.status().connectors[0]?.nextStart ?? ""),
      ).toBe(clock.at + 5000);
    });

    it("waits longer each time when the key Marfa just made cannot be written", async () => {
      const { home, api, server, clock, step, supervisor } = supervised();
      api.connectors = [
        assigned("rss", "0.0.1", server.serve("rss", connectorCode())),
      ];
      const mint = api.mint.bind(api);
      api.mint = (plugin) => {
        lock(home.connector(plugin));
        return mint(plugin);
      };
      mkdirSync(home.code("rss"), { recursive: true });
      for (let n = 0; n < 30; n++) {
        await step();
        chmodSync(home.connector("rss"), 0o700);
        clock.advance(1000);
      }
      expect(api.keys).toHaveLength(3);
      expect(supervisor.status().connectors[0]?.detail).toContain(
        "its key could not be kept",
      );
    });

    it("waits longer each time when it cannot read the key it kept", async () => {
      const { home, api, server, clock, step, supervisor, lines } =
        supervised();
      api.connectors = [
        assigned("rss", "0.0.1", server.serve("rss", connectorCode())),
      ];
      writeSecret(home.key("rss"), "marfa_k1_rss");
      chmodSync(home.key("rss"), 0);
      for (let n = 0; n < 30; n++) {
        await step();
        clock.advance(1000);
      }
      expect(lines.filter((line) => line.includes("EACCES"))).toHaveLength(3);
      expect(supervisor.status().connectors[0]?.detail).toMatch(
        /^could not start: EACCES/,
      );
    });

    it("logs a leftover folder it cannot delete once, and starts every connector", async () => {
      const { home, api, server, step, poll, spawned, lines } = supervised();
      api.connectors = [
        assigned("rss", "0.0.1", server.serve("rss", connectorCode())),
      ];
      mkdirSync(home.connector("gone"), { recursive: true });
      writeFileSync(join(home.connector("gone"), "key"), "marfa_k1_gone");
      lock(home.connector("gone"));
      await step();
      await poll();
      await poll();
      expect(spawned("rss")).toBe(1);
      expect(lines.filter((line) => line.startsWith("gone: "))).toEqual([
        expect.stringMatching(
          /^gone: could not delete its key and code \(EACCES/,
        ),
      ]);
    });

    it("still leaves when Marfa refuses the host's key, deleting every key it can", async () => {
      const { home, api, server, step, poll, lines } = supervised();
      api.connectors = [
        assigned("rss", "0.0.1", server.serve("rss", connectorCode())),
        assigned("news", "0.0.1", server.serve("news", connectorCode())),
      ];
      await step();
      lock(home.connector("news"));
      api.answer = { kind: "unlinked" };
      expect(await poll()).toBe("unlinked");
      expect(existsSync(home.connector("rss"))).toBe(false);
      expect(lines.join("\n")).toContain(
        "news: could not delete its key and code (EACCES",
      );
    });
  });

  describe("when the computer sleeps", () => {
    async function twoAwake() {
      const host = supervised();
      host.api.connectors = ["rss", "news"].map((plugin) =>
        assigned(plugin, "0.0.1", host.server.serve(plugin, connectorCode())),
      );
      await host.step();
      await until(
        () =>
          host.starts("rss").length === 1 && host.starts("news").length === 1,
      );
      await host.awake(minute);
      const wakes = (): number =>
        host.lines.filter((line) => line.includes("waking every connector"))
          .length;
      const woken = (plugin: string): number =>
        logOf(host.home, plugin)
          .split("\n")
          .filter((line) => line === "WOKEN").length;
      return { ...host, wakes, woken };
    }

    it.each(["macOS", "Linux"] as const)(
      "asks Marfa and wakes each connector once, after it has been awake for a minute, on %s",
      async (system) => {
        const { api, clock, awake, wakes, woken } = await twoAwake();
        clock.sleep(3 * 60 * minute, system);
        await awake(minute);
        expect(wakes()).toBe(0);
        const polls = api.polls;
        await awake(5000);
        expect(wakes()).toBe(1);
        expect(api.polls).toBe(polls + 1);
        await until(() => woken("rss") > 0 && woken("news") > 0);
        await awake(60 * minute);
        expect(wakes()).toBe(1);
        expect([woken("rss"), woken("news")]).toEqual([1, 1]);
      },
    );

    it.each(["macOS", "Linux"] as const)(
      "wakes none for wakes of a few seconds, until one lasts, on %s",
      async (system) => {
        const { clock, awake, wakes, woken } = await twoAwake();
        for (let night = 0; night < 20; night++) {
          clock.sleep(5 * minute, system);
          await awake(10_000);
        }
        expect(wakes()).toBe(0);
        await awake(minute);
        expect(wakes()).toBe(1);
        await until(() => woken("rss") > 0);
        expect(woken("rss")).toBe(1);
      },
    );

    it("does not take a slow step for a sleep", async () => {
      const { api, clock, supervisor, awake, wakes } = await twoAwake();
      const answer = await api.self();
      let answered = (): void => undefined;
      api.self = () =>
        new Promise((resolve) => {
          answered = () => {
            resolve(answer);
          };
        });
      const ticked = (ms: number): void => {
        for (let at = 0; at < ms; at += tickMs) {
          clock.advance(tickMs);
          supervisor.tick();
        }
      };
      ticked(pollMs);
      const slow = supervisor.step();
      ticked(10 * minute);
      answered();
      await slow;
      api.self = () => Promise.resolve(answer);
      await awake(2 * minute);
      expect(wakes()).toBe(0);
    });
  });

  it("mints only when it holds no key, after an exit 3 not already answered by a mint, and for a new version", async () => {
    const { api, server, step, starts, clock, supervisor, spawned } =
      supervised();
    const crash = server.serve("rss-1", connectorCode({ exit: 1 }));
    api.connectors = [assigned("rss", "0.0.1", crash)];
    await step();
    await until(() => starts("rss").length === 1);
    expect(api.keys).toHaveLength(1);
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    clock.advance(10_000);
    await step();
    await until(() => starts("rss").length === 2);
    expect(api.keys).toHaveLength(1);
    const refused = server.serve("rss-2", connectorCode({ exit: 3 }));
    api.connectors = [assigned("rss", "0.0.2", refused)];
    clock.advance(minute);
    await step();
    await until(() => starts("rss").length === 4);
    expect(api.keys).toHaveLength(3);
    expect(starts("rss").map((one) => one.key)).toEqual(
      [0, 0, 1, 2].map((at) => sha256(api.keys[at] ?? "")),
    );
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    await step();
    clock.advance(60 * minute);
    await step();
    expect(spawned("rss")).toBe(4);
    expect(api.keys).toHaveLength(3);
    expect(supervisor.status().connectors[0]?.detail).toContain(
      "its key was refused twice",
    );
    api.connectors = [assigned("rss", "0.0.2", refused, { key_minted: true })];
    clock.advance(minute);
    await step();
    await until(() => starts("rss").length === 6);
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    clock.advance(60 * minute);
    await step();
    expect(spawned("rss")).toBe(6);
    expect(api.keys).toHaveLength(4);
    expect(
      starts("rss")
        .slice(4)
        .map((one) => one.key),
    ).toEqual([2, 3].map((at) => sha256(api.keys[at] ?? "")));
  });

  it.each([true, false])(
    "tries a connector held after exit 3 on its key and then on a new one for each run the owner asks for, where key_minted is %s",
    async (key_minted) => {
      const { api, server, step, starts, clock, supervisor, spawned } =
        supervised();
      const refused = server.serve("rss-1", connectorCode({ exit: 3 }));
      const settled = async (count: number): Promise<void> => {
        await until(() => starts("rss").length === count);
        await until(
          () => supervisor.status().connectors[0]?.state === "stopped",
        );
        clock.advance(60 * minute);
        await step();
        expect(spawned("rss")).toBe(count);
      };
      api.connectors = [assigned("rss", "0.0.1", refused, { key_minted })];
      await step();
      await settled(2);
      expect(api.keys).toHaveLength(2);
      for (const [at, run_requested_at] of [
        "2026-11-23T09:10:00Z",
        "2026-11-23T09:20:00Z",
      ].entries()) {
        api.connectors = [
          assigned("rss", "0.0.1", refused, { key_minted, run_requested_at }),
        ];
        clock.advance(minute);
        await step();
        await settled(4 + 2 * at);
        expect(api.keys).toHaveLength(3 + at);
      }
    },
  );

  it("does not restart after exit 2 until Marfa holds another version", async () => {
    const { api, server, step, starts, clock, supervisor, spawned } =
      supervised();
    const wrong = server.serve("rss-1", connectorCode({ exit: 2 }));
    api.connectors = [assigned("rss", "0.0.1", wrong)];
    await step();
    await until(() => starts("rss").length === 1);
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    for (let at = 0; at < 5; at++) {
      clock.advance(30 * minute);
      await step();
    }
    expect(spawned("rss")).toBe(1);
    api.connectors = [
      assigned("rss", "0.0.2", server.serve("rss-2", connectorCode())),
    ];
    clock.advance(minute);
    await step();
    await until(() => starts("rss").length === 2);
  });

  it("does not restart after exit 4 until the owner asks for a run, and tries again after 30 minutes", async () => {
    const { api, server, step, starts, clock, supervisor, spawned } =
      supervised();
    const settings = server.serve("rss-1", connectorCode({ exit: 4 }));
    api.connectors = [assigned("rss", "0.0.1", settings)];
    await step();
    await until(() => starts("rss").length === 1);
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    await step();
    clock.advance(10 * minute);
    await step();
    expect(spawned("rss")).toBe(1);
    api.connectors = [
      assigned("rss", "0.0.1", settings, {
        run_requested_at: "2026-11-23T09:10:00Z",
      }),
    ];
    clock.advance(minute);
    await step();
    await until(() => starts("rss").length === 2);
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    await step();
    clock.advance(29 * minute);
    await step();
    expect(spawned("rss")).toBe(2);
    clock.advance(2 * minute);
    await step();
    await until(() => starts("rss").length === 3);
  });

  describe("while it is held after exit 4", () => {
    // Held, with a registration for the key it was minted.
    async function held(
      over: Partial<Assigned["connector"]> = {},
      behavior: Parameters<typeof connectorCode>[0] = { exit: 4 },
    ) {
      const host = supervised();
      const base = assigned(
        "rss",
        "0.0.1",
        host.server.serve("rss", connectorCode(behavior)),
      );
      const entry: Assigned = {
        ...base,
        connector: { ...base.connector, ...over },
      };
      host.api.connectors = [entry];
      await host.step();
      const registered = (change: Partial<Assigned> = {}): void => {
        host.api.connectors = [
          {
            ...entry,
            key_id: "id-1",
            key_minted: true,
            registration_id: "reg-1",
            ...change,
          },
        ];
      };
      const exited = async (times: number): Promise<void> => {
        await until(
          () =>
            host.lines.filter((line) => line.includes("exited 4")).length ===
            times,
        );
        await host.supervisor.settled();
      };
      // The answers to a held read are waited for by no one.
      const check = async (): Promise<void> => {
        await host.poll();
        await new Promise((resolve) => setImmediate(resolve));
        await host.supervisor.settled();
      };
      if (typeof behavior === "object") await exited(1);
      return { ...host, registered, exited, check };
    }

    const signsIn: Partial<Assigned["connector"]> = {
      sign_in: {
        kind: "oauth2",
        provider: "google",
        scopes: ["read"],
        client_id_setting: "client_id",
        client_secret_setting: "client_secret",
        token_setting: "refresh_token",
      },
    };

    it("starts it at the first check that reads other settings, with its own key, and once", async () => {
      const host = await held();
      host.registered();
      await host.check();
      for (let at = 0; at < 3; at++) await host.check();
      expect(host.spawned("rss")).toBe(1);
      expect(host.api.settingsReads).toHaveLength(4);
      expect(host.api.settingsReads[0]).toEqual({
        registration: "reg-1",
        key: host.api.keys[0],
      });
      host.api.settingsAnswer = "digest-2";
      await host.check();
      await until(() => host.spawned("rss") === 2);
      expect(host.lines).toContain(
        "rss: its settings changed, so it starts again",
      );
      await host.exited(2);
      for (let at = 0; at < 3; at++) await host.check();
      expect(host.spawned("rss")).toBe(2);
    });

    it("reads the baseline once a poll has followed the exit, not at each tick", async () => {
      const host = await held();
      host.registered();
      expect(host.api.polls).toBe(1);
      host.clock.advance(1000);
      await host.step();
      expect(host.api.polls).toBe(2);
      expect(host.api.settingsReads).toHaveLength(1);
      for (let tick = 0; tick < 3; tick++) await host.step();
      expect(host.api.settingsReads).toHaveLength(1);
    });

    it("takes the baseline once a poll names the registration", async () => {
      const host = await held();
      await host.check();
      expect(host.api.settingsReads).toEqual([]);
      host.registered();
      await host.check();
      expect(host.spawned("rss")).toBe(1);
      host.api.settingsAnswer = "digest-2";
      await host.check();
      await until(() => host.spawned("rss") === 2);
    });

    it("takes nothing from a failed read, before the baseline or after it, and logs each reason once", async () => {
      const host = await held();
      host.registered();
      host.api.settingsAnswer = new Error("503 unavailable");
      await host.check();
      await host.check();
      host.api.settingsAnswer = "digest-1";
      await host.check();
      host.api.settingsAnswer = new Error("403 forbidden");
      await host.check();
      host.api.settingsAnswer = "digest-1";
      await host.check();
      expect(host.spawned("rss")).toBe(1);
      expect(
        host.lines.filter((line) => line.includes("could not check whether")),
      ).toEqual([
        expect.stringContaining("503 unavailable"),
        expect.stringContaining("403 forbidden"),
      ]);
      host.api.settingsAnswer = "digest-2";
      await host.check();
      await until(() => host.spawned("rss") === 2);
    });

    it("waits for no read, and takes nothing from one that answers after the hold ended", async () => {
      const host = await held();
      host.registered();
      await host.check();
      const answers: ((digest: string) => void)[] = [];
      host.api.settingsAnswer = new Promise((resolve) => answers.push(resolve));
      await host.check();
      await host.check();
      expect(host.api.settingsReads).toHaveLength(2);
      host.registered({ run_requested_at: "2026-11-23T09:10:00Z" });
      await host.poll();
      await until(() => host.spawned("rss") === 2);
      await host.exited(2);
      answers[0]?.("digest-2");
      await new Promise((resolve) => setImmediate(resolve));
      host.api.settingsAnswer = "digest-1";
      await host.check();
      await host.check();
      expect(host.spawned("rss")).toBe(2);
      expect(host.lines.join("\n")).not.toContain("its settings changed");
      await host.supervisor.stop();
    });

    it("reads nothing while the owner has it paused, and compares with what it read before", async () => {
      const host = await held();
      host.registered();
      await host.check();
      host.registered({ paused: true });
      host.api.settingsAnswer = "digest-2";
      await host.check();
      expect(host.api.settingsReads).toHaveLength(1);
      host.registered();
      await host.check();
      await until(() => host.spawned("rss") === 2);
    });

    it("starts it for a changed secret, and keeps neither the secret nor the digest where they can be read", async () => {
      const host = await held();
      const secret = { value: "first-secret-value" };
      const digests: string[] = [];
      const marfa = hostApi("https://marfa.example.com", "key", () =>
        Promise.resolve(
          marfaAnswer(200, {
            plugin: "rss",
            settings: [
              { name: "rss_token", ...secret, set: true, unreadable: false },
            ],
            missing: [],
          }),
        ),
      );
      vi.spyOn(host.api, "settingsDigest").mockImplementation(
        async (registration, key, signal) => {
          const digest = await marfa.settingsDigest(registration, key, signal);
          digests.push(digest);
          return digest;
        },
      );
      // The answer is read for real, so it takes more than one turn.
      const read = async (times: number): Promise<void> => {
        await host.poll();
        await until(() => digests.length === times);
        await host.supervisor.settled();
      };
      host.registered();
      await read(1);
      await read(2);
      expect(host.spawned("rss")).toBe(1);
      secret.value = "second-secret-value";
      await read(3);
      await until(() => host.spawned("rss") === 2);
      const said = [
        host.lines.join("\n"),
        JSON.stringify(host.supervisor.status()),
        everyFile(host.home.root),
      ].join("\n");
      for (const kept of [
        "first-secret-value",
        "second-secret-value",
        ...digests,
      ])
        expect(said).not.toContain(kept);
    });

    it("starts it once the owner signs in again, though the settings read the same", async () => {
      const host = await held(signsIn);
      host.api.signIn = "connector_sign_in_required";
      host.registered();
      await host.check();
      await host.check();
      host.api.signIn = new Error("503 connector_sign_in_unavailable");
      await host.check();
      expect(host.spawned("rss")).toBe(1);
      host.api.signIn = "token";
      await host.check();
      await until(() => host.spawned("rss") === 2);
      expect(host.lines).toContain(
        "rss: its sign-in changed, so it starts again",
      );
    });

    it("asks a sign-in that gives a token once, and one that is not declared never", async () => {
      const signed = await held(signsIn);
      signed.registered();
      for (let at = 0; at < 3; at++) await signed.check();
      expect(signed.api.signInAsks).toBe(1);
      expect(signed.api.settingsReads).toHaveLength(3);
      expect(signed.spawned("rss")).toBe(1);
      const unsigned = await held();
      unsigned.registered();
      await unsigned.check();
      await unsigned.check();
      expect(unsigned.api.signInAsks).toBe(0);
    });

    it("says nothing of a read that fails after the hold ended", async () => {
      const host = await held();
      host.registered();
      await host.check();
      const fails: ((error: Error) => void)[] = [];
      host.api.settingsAnswer = new Promise((_, reject) => fails.push(reject));
      await host.check();
      host.registered({ run_requested_at: "2026-11-23T09:10:00Z" });
      await host.poll();
      await until(() => host.spawned("rss") === 2);
      fails[0]?.(new Error("401 unauthorized"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(host.lines.join("\n")).not.toContain("could not check whether");
      await host.supervisor.stop();
    });

    it("sees settings saved while the run a change started was under way, at the cost of one start", async () => {
      const host = await held();
      host.registered();
      await host.check();
      host.api.settingsAnswer = "digest-2";
      await host.check();
      await until(() => host.spawned("rss") === 2);
      // The run under way may or may not have read this one.
      host.api.settingsAnswer = "digest-3";
      await host.exited(2);
      await host.check();
      await until(() => host.spawned("rss") === 3);
      await host.exited(3);
      for (let at = 0; at < 3; at++) await host.check();
      expect(host.spawned("rss")).toBe(3);
    });

    it.each([
      ["the owner asked for a run while it was under way", false],
      ["that run stayed up", true],
    ])("forgets what a change started it with once %s", async (_, stays) => {
      const host = await held({}, "unset-when-woken");
      const asks = (at: string): void => {
        host.registered({ run_requested_at: at });
      };
      const running = async (times: number): Promise<void> => {
        await until(() => host.starts("rss").length === times);
      };
      await running(1);
      asks("2026-11-23T09:10:00Z");
      await host.poll();
      await host.exited(1);
      host.registered();
      await host.check();
      host.api.settingsAnswer = "digest-2";
      await host.check();
      await running(2);
      if (stays) {
        host.clock.advance(10 * minute);
        // Woken by a pause, which asks for no run.
        host.registered({ paused: true });
      } else asks("2026-11-23T09:20:00Z");
      await host.poll();
      await host.exited(2);
      host.api.settingsAnswer = "digest-3";
      host.registered();
      await host.check();
      await host.check();
      expect(host.spawned("rss")).toBe(2);
    });

    it("says of a sign-in that gave a token that a new one needs a run asked for", async () => {
      const host = await held(signsIn);
      host.registered();
      await host.check();
      expect(host.supervisor.status().connectors[0]?.detail).toBe(
        "a setting or the sign-in account is missing or wrong; it waits for the owner to change its settings, or to sign in again and ask for a run",
      );
    });

    it("logs a failed read again for a later hold", async () => {
      const host = await held();
      host.registered();
      host.api.settingsAnswer = new Error("503 unavailable");
      await host.check();
      host.registered({ run_requested_at: "2026-11-23T09:10:00Z" });
      await host.poll();
      await until(() => host.spawned("rss") === 2);
      await host.exited(2);
      await host.check();
      expect(
        host.lines.filter((line) => line.includes("could not check whether")),
      ).toHaveLength(2);
    });
  });

  it("restarts after exit 1, and a crash loop waits longer each time", async () => {
    const { api, server, step, starts, clock, supervisor, spawned } =
      supervised();
    api.connectors = [
      assigned(
        "rss",
        "0.0.1",
        server.serve("rss-1", connectorCode({ exit: 1 })),
      ),
    ];
    await step();
    const waits: number[] = [];
    for (let crash = 1; crash <= 4; crash++) {
      await until(() => starts("rss").length === crash);
      await until(
        () => supervisor.status().connectors[0]?.nextStart !== undefined,
      );
      const next = Date.parse(
        supervisor.status().connectors[0]?.nextStart ?? "",
      );
      waits.push(next - clock.at);
      clock.advance(next - clock.at - 1);
      await step();
      expect(spawned("rss")).toBe(crash);
      clock.advance(1);
      await step();
    }
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000]);
  });

  it("swaps the code and mints once for a new version, deleting the old code", async () => {
    const { api, server, step, poll, starts, home, supervisor } = supervised();
    const first = server.serve("rss-1", connectorCode());
    api.connectors = [assigned("rss", "0.0.1", first)];
    await step();
    await until(() => starts("rss").length === 1);
    const second = server.serve("rss-2", `${connectorCode()}// two\n`);
    api.connectors = [assigned("rss", "0.0.2", second)];
    await poll();
    await until(() => starts("rss").length === 2);
    expect(logOf(home, "rss")).toContain("TERM");
    expect(api.keys).toHaveLength(2);
    expect(starts("rss")[1]?.key).toBe(sha256(api.keys[1] ?? ""));
    expect(existsSync(home.codeFile("rss", first.sha256))).toBe(false);
    expect(existsSync(home.codeFile("rss", second.sha256))).toBe(true);
    expect(supervisor.status().connectors[0]).toMatchObject({
      state: "running",
      version: "0.0.2",
    });
  });

  it("reports one failed run for a connector that fails before it reports one, once per failure", async () => {
    const { api, server, step, starts, clock, supervisor } = supervised(
      undefined,
      "off",
    );
    const failing = server.serve(
      "rss-1",
      connectorCode({
        exit: 1,
        error: `<at> error a run of long ago failed
<at> info the next run is in 15 min
<at> error could not start: the definition names no types
<at> warn the telemetry left could not be sent
file:///srv/Jane Doe/connector.mjs:1
Error: ENOENT, open '/srv/Jane Doe/feeds'
Node.js v26.15.0`,
      }),
    );
    api.connectors = [assigned("rss", "0.0.1", failing)];
    await step();
    await until(() => starts("rss").length === 1);
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    clock.advance(minute);
    await step();
    await until(() => starts("rss").length === 2);
    clock.advance(minute);
    await step();
    expect(api.reports).toHaveLength(1);
    expect(api.reports[0]).toMatchObject({
      key: api.keys[0],
      registration: {
        name: "rss",
        description: null,
        readOnlyTypes: ["rss.entry"],
      },
    });
    expect(api.reports[0]?.error).toBe(
      "Version 0.0.1 exited 1 (it failed): could not start: the definition names no types",
    );
  });

  describe("a connector it cannot start", () => {
    const wrong = "0".repeat(64);

    it("reports refused code with the reason once, and not again after a restart", async () => {
      const first = supervised();
      const { api, home, server } = first;
      const code = server.serve("rss?token=secret", connectorCode());
      api.connectors = [assigned("rss", "0.0.1", { ...code, sha256: wrong })];
      await first.step();
      expect(api.reports).toEqual([]);
      for (let n = 0; n < 20; n++) await first.poll();
      expect(api.keys).toHaveLength(1);
      expect(api.reports).toEqual([
        expect.objectContaining({
          key: api.keys[0],
          error: `Version 0.0.1 was not started: its code was refused: the code at https://code.example.com/rss does not have the SHA-256 the plugin names, ${wrong}`,
        }),
      ]);
      await first.supervisor.stop();
      const second = supervised(undefined, undefined, { home, api });
      second.server.serve("rss?token=secret", "another page each time");
      await second.step();
      for (let n = 0; n < 5; n++) await second.poll();
      expect(second.supervisor.status().connectors[0]?.detail).toContain(
        "so it was not kept",
      );
      expect(api.reports).toHaveLength(1);
      // The witness: another code it refuses is another reason.
      api.connectors = [
        assigned("rss", "0.0.2", { ...code, sha256: "1".repeat(64) }),
      ];
      for (let n = 0; n < 40; n++) await second.poll();
      expect(api.reports).toHaveLength(2);
    });

    it("starts on the key it reported with, and reports the same refusal again once it has run", async () => {
      const { api, server, step, poll, spawned } = supervised();
      const code = server.serve("rss", connectorCode());
      const refused = assigned("rss", "0.0.1", { ...code, sha256: wrong });
      api.connectors = [refused];
      await step();
      await poll();
      expect(api.reports).toHaveLength(1);
      api.connectors = [assigned("rss", "0.0.1", code)];
      for (let n = 0; n < 5; n++) await poll();
      expect(spawned("rss")).toBe(1);
      expect(api.keys).toHaveLength(1);
      api.connectors = [];
      await poll();
      api.connectors = [refused];
      for (let n = 0; n < 5; n++) await poll();
      expect(api.reports).toHaveLength(2);
    });

    it("reports nothing for code that the next try fetches, or that the network keeps from it", async () => {
      const { api, server, step, poll, spawned, supervisor } = supervised();
      const code = server.serve("rss", connectorCode());
      const bytes = server.files.get(code.url);
      if (bytes === undefined) throw new Error("nothing is served");
      server.files.delete(code.url);
      const away = server.serve("news", connectorCode());
      server.unreachable.add(away.url);
      api.connectors = [
        assigned("rss", "0.0.1", code),
        assigned("news", "0.0.1", away),
      ];
      await step();
      expect(supervisor.status().connectors[0]?.detail).toContain(
        "answered 404",
      );
      server.files.set(code.url, bytes);
      for (let n = 0; n < 20; n++) await poll();
      expect(spawned("rss")).toBe(1);
      expect(supervisor.status().connectors[1]?.detail).toContain(
        "could not fetch https://code.example.com/news: fetch failed: getaddrinfo ENOTFOUND",
      );
      expect(api.reports).toEqual([]);
    });

    it("reports nothing while the version before keeps running, and status says which runs and why", async () => {
      const { api, server, step, poll, supervisor } = supervised();
      const code = server.serve("rss", connectorCode());
      api.connectors = [assigned("rss", "0.0.1", code)];
      await step();
      api.connectors = [assigned("rss", "0.0.2", { ...code, sha256: wrong })];
      for (let n = 0; n < 5; n++) await poll();
      expect(supervisor.status().connectors[0]).toMatchObject({
        state: "running",
        version: "0.0.1",
        waiting: expect.stringMatching(
          /^version 0\.0\.2 waits: the code at .* so it was not kept$/,
        ) as string,
      });
      expect(api.reports).toEqual([]);
    });

    it("tries a new version, or a run the owner asks for, at once however long the last wait, and tells the new version's refusal only at its second", async () => {
      const { api, server, step, poll, spawned } = supervised();
      const code = server.serve("rss", connectorCode());
      const served = server.files.get(code.url);
      if (served === undefined) throw new Error("nothing is served");
      server.files.delete(code.url);
      api.connectors = [assigned("rss", "0.0.1", code)];
      await step();
      // Its next tries are an hour apart.
      for (let n = 0; n < 130; n++) await poll();
      expect(api.reports).toHaveLength(1);
      const asked = server.asked.length;
      const next = { ...code, sha256: wrong };
      api.connectors = [assigned("rss", "0.0.2", next)];
      await poll();
      expect(server.asked).toHaveLength(asked + 1);
      expect(api.reports).toHaveLength(1);
      await poll();
      expect(server.asked).toHaveLength(asked + 2);
      expect(api.reports).toHaveLength(2);
      server.files.set(code.url, served);
      api.connectors = [
        assigned("rss", "0.0.2", code, {
          run_requested_at: "2026-11-23T09:00:00Z",
        }),
      ];
      await poll();
      expect(spawned("rss")).toBe(1);
    });

    it("reports a sandbox it cannot check once for each reason that may be told, on each version's key", async () => {
      let tries = 0;
      let reported: string | undefined = "ENOENT";
      const { api, server, clock, step, poll, supervisor } = supervised(
        undefined,
        () => {
          tries += 1;
          return Promise.resolve({
            mode: "unknown",
            reason: "ENOENT: realpath '/srv/Jane Doe/node'",
            ...(reported !== undefined && { reported }),
          });
        },
      );
      const code = server.serve("rss", connectorCode());
      api.connectors = [assigned("rss", "0.0.1", code)];
      await step();
      for (let n = 0; n < 50; n++) {
        clock.advance(1000);
        await step();
      }
      expect(tries).toBeGreaterThan(2);
      expect(api.reports).toEqual([]);
      const said = (version: string) =>
        `Version ${version} was not started: its host could not check the operating-system sandbox`;
      const told = () => api.reports.map((report) => report.error);
      for (let n = 0; n < 20; n++) await poll();
      expect(told()).toEqual([`${said("0.0.1")}: ENOENT`]);
      expect(supervisor.status().connectors[0]?.detail).toContain("Jane Doe");
      reported = undefined;
      for (let n = 0; n < 10; n++) await poll();
      expect(told()).toEqual([`${said("0.0.1")}: ENOENT`, said("0.0.1")]);
      api.connectors = [assigned("rss", "0.0.2", code)];
      for (let n = 0; n < 10; n++) await poll();
      expect(told()).toEqual([
        `${said("0.0.1")}: ENOENT`,
        said("0.0.1"),
        said("0.0.2"),
      ]);
    });

    it("reports a connector that then ends before it reports a run, also after a restart", async () => {
      const first = supervised();
      const { api, home } = first;
      const code = first.server.serve("rss", connectorCode({ exit: 1 }));
      api.connectors = [assigned("rss", "0.0.1", { ...code, sha256: wrong })];
      await first.step();
      await first.poll();
      await first.supervisor.stop();
      const { server, step, poll, supervisor } = supervised(
        undefined,
        undefined,
        { home, api },
      );
      server.serve("rss", connectorCode({ exit: 1 }));
      api.connectors = [
        assigned("rss", "0.0.1", code, { registration_id: "reg-1" }),
      ];
      await step();
      await until(() => supervisor.status().connectors[0]?.state === "stopped");
      await poll();
      expect(api.reports.map((report) => report.error)).toEqual([
        expect.stringContaining("its code was refused"),
        "Version 0.0.1 exited 1 (it failed): it failed",
      ]);
    });

    it("tries a report that did not reach Marfa again, on a new key once Marfa refuses the old one", async () => {
      const { api, home, server, step, poll } = supervised();
      const code = server.serve("rss", connectorCode());
      api.connectors = [assigned("rss", "0.0.1", { ...code, sha256: wrong })];
      writeSecret(home.key("rss"), "marfa_k1_old");
      writeWhole(
        home.minted("rss"),
        JSON.stringify({ version: "0.0.1", start_sequence: 1 }),
      );
      api.reportAnswer = new Error("503 unavailable");
      await step();
      for (let n = 0; n < 5; n++) await poll();
      expect(api.keys).toEqual([]);
      api.reportAnswer = "key refused";
      for (let n = 0; n < 5; n++) await poll();
      api.reportAnswer = "reported";
      for (let n = 0; n < 20; n++) await poll();
      expect(api.reports).toHaveLength(1);
      expect(api.reports[0]?.key).toBe(api.keys.at(-1));
    });
  });

  it("reports a version that fails with what the version before registered, read before its key is replaced", async () => {
    const { api, server, step, poll, starts, supervisor } = supervised();
    const registered = {
      name: "Feeds",
      description: "Entries from feeds",
      readOnlyTypes: ["rss.entry", "common.article"],
    };
    const registration_id = "reg-1";
    api.registrations.set(registration_id, registered);
    api.connectors = [
      assigned("rss", "0.0.1", server.serve("rss-1", connectorCode())),
    ];
    await step();
    await until(() => starts("rss").length === 1);
    const failing = server.serve("rss-2", connectorCode({ exit: 1 }));
    // Marfa doesn't answer the read before the third key.
    for (const [at, version] of ["0.0.2", "0.0.3"].entries()) {
      api.connectors = [assigned("rss", version, failing, { registration_id })];
      await poll();
      await until(() => supervisor.status().connectors[0]?.state === "stopped");
      await poll();
      expect(api.reports).toHaveLength(at + 1);
      expect(api.reports[at]).toMatchObject({
        key: api.keys[at + 1],
        registration: registered,
      });
      expect(api.registrationReads[at]).toEqual({
        id: registration_id,
        key: api.keys[at],
        minted: at + 1,
      });
      api.registrations.clear();
    }
  });

  it("reports nothing for a connector that reported its failure itself", async () => {
    const { api, server, step, starts, clock, supervisor } = supervised();
    const failing = server.serve("rss-1", connectorCode({ exit: 1 }));
    api.connectors = [
      assigned("rss", "0.0.1", failing, { registration_id: "reg-1" }),
    ];
    await step();
    api.registered.set(api.keys[0] ?? "", { ownFailure: true, errors: [] });
    await until(() => starts("rss").length === 1);
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    clock.advance(minute);
    await step();
    clock.advance(minute);
    await step();
    expect(api.reports).toHaveLength(0);
  });

  it("adds nothing to a failed run of what Node or a library wrote, which the connector's log keeps", async () => {
    const { api, server, step, poll, home, supervisor } = supervised();
    const wrote = "Error: ENOENT, open '/srv/Jane Doe/feeds'";
    api.connectors = [
      assigned(
        "rss",
        "0.0.1",
        server.serve("rss-1", connectorCode({ exit: 1, error: wrote })),
      ),
    ];
    await step();
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    await poll();
    expect(api.reports.map((report) => report.error)).toEqual([
      "Version 0.0.1 exited 1 (it failed)",
    ]);
    expect(logOf(home, "rss")).toContain(wrote);
  });

  it("reports nothing for a connector that the host stops, that stops for a pause, or that a wake ends after sleep", async () => {
    const {
      api,
      server,
      step,
      poll,
      awake,
      starts,
      clock,
      supervisor,
      lines,
      home,
    } = supervised();
    const pausing = server.serve("rss-1", connectorCode("stops-when-woken"));
    api.connectors = [assigned("rss", "0.0.1", pausing)];
    await step();
    await until(() => starts("rss").length === 1);
    clock.advance(10_000);
    api.connectors = [assigned("rss", "0.0.1", pausing, { paused: true })];
    await poll();
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    await poll();
    api.connectors = [assigned("rss", "0.0.1", pausing)];
    await poll();
    await until(() => starts("rss").length === 2);
    // It never listens for the wake signal, which therefore ends it.
    const deaf = server.serve(
      "rss-2",
      `${connectorCode()}process.removeAllListeners("SIGUSR2");console.log("DEAF");`,
    );
    api.connectors = [assigned("rss", "0.0.2", deaf)];
    await poll();
    await until(() => starts("rss").length === 3);
    await until(() => logOf(home, "rss").includes("DEAF"));
    supervisor.tick();
    clock.sleep(60 * minute, "macOS");
    await awake(minute + tickMs);
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    expect(lines.join("\n")).toContain("was ended by SIGUSR2");
    await poll();
    await until(() => starts("rss").length === 4);
    await supervisor.stop();
    expect(api.reports).toEqual([]);
  });

  it("runs nothing for a plugin that carries no code, and says so once", async () => {
    const { api, step, lines, clock, home } = supervised();
    api.connectors = [assigned("rss", "0.0.1", undefined)];
    await step();
    clock.advance(minute);
    await step();
    expect(api.keys).toHaveLength(0);
    expect(
      lines.filter((line) => line.includes("carries no code")),
    ).toHaveLength(1);
    expect(existsSync(home.pluginLog("rss"))).toBe(false);
  });
  it("keeps polling and restarting on time when the wall clock is set back an hour", async () => {
    const { api, server, step, starts, clock, supervisor } = supervised();
    api.connectors = [
      assigned("rss", "0.0.1", server.serve("rss-1", connectorCode())),
      assigned(
        "news",
        "0.0.1",
        server.serve("news-1", connectorCode({ exit: 1 })),
      ),
    ];
    await step();
    await until(
      () => starts("rss").length === 1 && starts("news").length === 1,
    );
    await until(
      () => supervisor.status().connectors[1]?.nextStart !== undefined,
    );
    clock.advance(10_000);
    const polls = api.polls;
    clock.set(-60 * minute);
    await step();
    await until(() => starts("news").length === 2);
    expect(api.polls).toBe(polls);
    // The minute between polls is kept by the clock that does not jump.
    clock.advance(minute);
    await step();
    expect(api.polls).toBe(polls + 1);
    await until(
      () => supervisor.status().connectors[1]?.nextStart !== undefined,
    );
    const next = Date.parse(supervisor.status().connectors[1]?.nextStart ?? "");
    expect([5_000, 10_000, 20_000, 40_000]).toContain(next - clock.at);
  });

  it("wakes the running connector for a run asked for while new code waits to be fetched again", async () => {
    const { api, server, step, poll, starts, home, lines } = supervised();
    const code = server.serve("rss-1", connectorCode());
    api.connectors = [assigned("rss", "0.0.1", code)];
    await step();
    await until(() => starts("rss").length === 1);
    const missing = {
      url: "https://code.example.com/missing",
      sha256: sha256("missing"),
      size: 10,
    };
    api.connectors = [assigned("rss", "0.0.2", missing)];
    await poll();
    await poll();
    expect(lines.join("\n")).toContain("trying again in 2 min");
    api.connectors = [
      assigned("rss", "0.0.2", missing, {
        run_requested_at: "2026-11-23T09:01:30Z",
      }),
    ];
    // Due for a poll, and inside the wait before the code is fetched again.
    await poll();
    await until(() => logOf(home, "rss").includes("WOKEN"));
  });

  // The next poll is due a second after it starts: its first mint fails.
  async function startedBeforeAPoll(host: ReturnType<typeof supervised>) {
    host.api.mintAnswer = { kind: "failed", reason: "503 unavailable" };
    await host.step();
    host.api.mintAnswer = undefined;
    host.clock.advance(pollMs - 1000);
    await host.step();
  }

  it("does not signal a connector in its first moments, and wakes it for a run asked for then once it has settled", async () => {
    const host = supervised();
    const { api, server, step, starts, home, clock, lines } = host;
    const code = server.serve("rss-1", connectorCode("slow-to-listen"));
    api.connectors = [assigned("rss", "0.0.1", code)];
    await startedBeforeAPoll(host);
    await until(() => starts("rss").length === 1);
    await until(() => logOf(home, "rss").includes("LISTENING"));
    api.connectors = [
      assigned("rss", "0.0.1", code, {
        run_requested_at: "2026-11-23T09:00:01Z",
      }),
    ];
    const woken = (): number =>
      lines.filter((line) => line.endsWith("so it was woken")).length;
    clock.advance(1000);
    await step();
    expect(woken()).toBe(0);
    clock.advance(3000);
    await step();
    expect(woken()).toBe(0);
    // Five seconds after the start, it is signalled.
    clock.advance(1000);
    await step();
    expect(woken()).toBe(1);
    await until(() => logOf(home, "rss").includes("WOKEN"));
    clock.advance(minute);
    await step();
    expect(woken()).toBe(1);
  });

  it("starts the next process at once for a run asked for in its first moments, when the connector exits first", async () => {
    const host = supervised();
    const { api, server, step, starts, clock, lines, supervisor } = host;
    const code = server.serve("rss-1", connectorCode("slow-to-listen"));
    api.connectors = [assigned("rss", "0.0.1", code)];
    await startedBeforeAPoll(host);
    await until(() => starts("rss").length === 1);
    const pid = supervisor.status().connectors[0]?.pid;
    api.connectors = [
      assigned("rss", "0.0.1", code, {
        run_requested_at: "2026-11-23T09:00:01Z",
      }),
    ];
    clock.advance(1000);
    await step();
    if (pid === undefined) throw new Error("no process");
    process.kill(pid, "SIGKILL");
    // The clock does not move: well inside the wait after a crash, which the
    // request cuts short.
    await until(() => starts("rss").length === 2);
    expect(lines.join("\n")).toContain(
      "the owner asked for a run, so it is tried now",
    );
  });

  it("reports only the types it brings in as read only for a connector that failed before it registered", async () => {
    const { api, server, step, starts, clock, supervisor } = supervised();
    const failing = server.serve("rss-1", connectorCode({ exit: 1 }));
    const entry = assigned("rss", "0.0.1", failing);
    entry.connector.kinds = [
      { name: "entry", type: "rss.entry", direction: "in" },
      { name: "task", type: "rss.task", direction: "both" },
      { name: "note", type: "rss.note", direction: "out" },
      { name: "again", type: "rss.entry", direction: "in" },
    ];
    api.connectors = [entry];
    await step();
    await until(() => starts("rss").length === 1);
    await until(() => supervisor.status().connectors[0]?.state === "stopped");
    clock.advance(minute);
    await step();
    clock.advance(minute);
    await step();
    expect(api.reports[0]?.registration.readOnlyTypes).toEqual(["rss.entry"]);
  });
});

describe("what a sandboxed connector may reach on this machine", () => {
  const privateHosts = {
    name: "rss_private_hosts",
    label: "Private hosts",
    kind: "text" as const,
    required: false,
  };

  // A key the host already holds, so a start mints none and the poll's key and registration are this key's.
  const cached = (
    host: ReturnType<typeof supervised>,
    over: Partial<Assigned> = {},
  ): Assigned => {
    writeSecret(host.home.key("rss"), "cached-key");
    writeWhole(
      host.home.minted("rss"),
      '{"version":"0.0.1","start_sequence":0}',
    );
    const base = assigned(
      "rss",
      "0.0.1",
      host.server.serve("rss", connectorCode()),
    );
    return {
      ...base,
      key_id: "id-cached",
      key_minted: true,
      registration_id: "reg-1",
      ...over,
      connector: {
        ...base.connector,
        settings: [privateHosts],
        ...over.connector,
      },
    };
  };

  const sandboxed = (
    ports: () => readonly number[] = () => [443, 47219],
    settingsMs?: number,
  ) =>
    supervised(undefined, () => Promise.resolve({ mode: "on" }), undefined, {
      ports,
      ...(settingsMs !== undefined && { settingsMs }),
    });

  it("allows the Marfa and bridge ports, read again at each start", async () => {
    const asked = { times: 0 };
    const host = sandboxed(() => {
      asked.times += 1;
      return [443, 47000 + asked.times];
    });
    host.api.connectors = [
      assigned(
        "rss",
        "0.0.1",
        host.server.serve("rss", connectorCode({ exit: 1 })),
      ),
    ];
    await host.step();
    await until(() => host.spawned("rss") === 1);
    await until(() => host.lines.some((line) => line.includes("exited 1")));
    host.clock.advance(5000);
    await host.step();
    await until(() => host.spawned("rss") === 2);
    expect(host.reaches).toEqual([
      { ports: [443, 47001] },
      { ports: [443, 47002] },
    ]);
    expect(host.api.privateHostsReads).toEqual([]);
  });

  it("gives a connector no reach when it starts without the sandbox", async () => {
    const host = supervised(undefined, () =>
      Promise.resolve({ mode: "off", reason: "no sandbox here" }),
    );
    host.api.connectors = [cached(host)];
    host.api.privateHostsAnswer = "127.0.0.1";
    await host.step();
    await until(() => host.spawned("rss") === 1);
    expect(host.reaches).toEqual([undefined]);
    expect(host.api.privateHostsReads).toEqual([]);
  });

  it("allows all of this machine once the owner sets its private hosts, read with the connector's own key", async () => {
    const host = sandboxed();
    host.api.connectors = [cached(host)];
    host.api.privateHostsAnswer = "127.0.0.1";
    await host.step();
    await until(() => host.spawned("rss") === 1);
    expect(host.reaches).toEqual(["all"]);
    expect(host.api.privateHostsReads).toEqual([
      {
        registration: "reg-1",
        key: "cached-key",
        setting: "rss_private_hosts",
      },
    ]);
  });

  it("keeps this machine denied for private hosts that name only other machines", async () => {
    const host = supervised(
      undefined,
      () => Promise.resolve({ mode: "on" }),
      undefined,
      {
        here: {
          hostname: () => "mac.home.arpa",
          addresses: () => ["127.0.0.1", "::1", "192.168.1.20"],
          lookup: (name) =>
            name === "nas.home.arpa"
              ? Promise.resolve(["192.168.1.30"])
              : Promise.reject(new Error("not found")),
        },
      },
    );
    host.api.connectors = [cached(host)];
    host.api.privateHostsAnswer = "nas.home.arpa\n192.168.1.40";
    await host.step();
    await until(() => host.spawned("rss") === 1);
    expect(host.api.privateHostsReads).toHaveLength(1);
    expect(host.reaches).toEqual([{ ports: [443, 47219] }]);
    host.api.privateHostsAnswer = "nas.home.arpa mac.home.arpa";
    await host.poll();
    expect(host.api.privateHostsReads).toHaveLength(1);
    expect(host.spawned("rss")).toBe(1);
  });

  it("reads a setting it could not read again at the next look, and starts it again once when the answer names this machine", async () => {
    const host = sandboxed();
    host.api.connectors = [cached(host)];
    host.api.privateHostsAnswer = new Error("503 unavailable");
    await host.step();
    await until(() => host.spawned("rss") === 1);
    expect(host.reaches).toEqual([{ ports: [443, 47219] }]);
    await host.poll();
    expect(host.api.privateHostsReads).toHaveLength(2);
    expect(host.spawned("rss")).toBe(1);
    host.api.privateHostsAnswer = "localhost";
    await host.poll();
    await until(() => host.spawned("rss") === 2);
    expect(host.reaches).toEqual([{ ports: [443, 47219] }, "all"]);
    expect(host.api.privateHostsReads).toHaveLength(4);
    await host.poll();
    await host.poll();
    expect(host.api.privateHostsReads).toHaveLength(4);
    expect(host.spawned("rss")).toBe(2);
    expect(
      host.lines.filter((line) =>
        line.includes("could not read rss_private_hosts"),
      ),
    ).toHaveLength(1);
  });

  it("reads a setting it could not read only once for each look, however often the host ticks", async () => {
    const host = sandboxed();
    host.api.connectors = [cached(host)];
    host.api.privateHostsAnswer = new Error("503 unavailable");
    await host.step();
    await until(() => host.spawned("rss") === 1);
    expect(host.api.privateHostsReads).toHaveLength(1);
    for (let tick = 0; tick < 3; tick++) await host.step();
    expect(host.api.privateHostsReads).toHaveLength(1);
    await host.poll();
    expect(host.api.privateHostsReads).toHaveLength(2);
    for (let tick = 0; tick < 3; tick++) await host.step();
    expect(host.api.privateHostsReads).toHaveLength(2);
    await host.poll();
    expect(host.api.privateHostsReads).toHaveLength(3);
    expect(host.spawned("rss")).toBe(1);
  });

  it("looks up a name it could not resolve again at each look, says so once, and starts it again once the name is this machine", async () => {
    const resolves = { now: false };
    const host = supervised(
      undefined,
      () => Promise.resolve({ mode: "on" }),
      undefined,
      {
        here: {
          hostname: () => "mac.home.arpa",
          addresses: () => ["127.0.0.1", "::1", "100.70.0.5"],
          lookup: (name) =>
            name === "mac.tailnet.example" && resolves.now
              ? Promise.resolve(["100.70.0.5"])
              : Promise.reject(new Error("not found")),
        },
      },
    );
    host.api.connectors = [cached(host)];
    host.api.privateHostsAnswer = "nas.home.arpa mac.tailnet.example";
    await host.step();
    await until(() => host.spawned("rss") === 1);
    expect(host.reaches).toEqual([{ ports: [443, 47219] }]);
    for (let tick = 0; tick < 3; tick++) await host.step();
    expect(host.api.privateHostsReads).toHaveLength(1);
    await host.poll();
    expect(host.api.privateHostsReads).toHaveLength(2);
    expect(host.spawned("rss")).toBe(1);
    resolves.now = true;
    await host.poll();
    await until(() => host.spawned("rss") === 2);
    expect(host.reaches).toEqual([{ ports: [443, 47219] }, "all"]);
    expect(host.api.privateHostsReads).toHaveLength(4);
    await host.poll();
    expect(host.api.privateHostsReads).toHaveLength(4);
    const unresolved = host.lines.filter((line) =>
      line.includes("could not resolve"),
    );
    expect(unresolved).toEqual([
      expect.stringContaining("rss: could not resolve nas.home.arpa"),
      expect.stringContaining("rss: could not resolve mac.tailnet.example"),
    ]);
  });

  it("stops reading once a read answers that the owner set none", async () => {
    const host = sandboxed();
    host.api.connectors = [cached(host)];
    host.api.privateHostsAnswer = new Error("503 unavailable");
    await host.step();
    await until(() => host.spawned("rss") === 1);
    host.api.privateHostsAnswer = undefined;
    await host.poll();
    await host.poll();
    expect(host.api.privateHostsReads).toHaveLength(2);
    expect(host.spawned("rss")).toBe(1);
  });

  it("keeps this machine denied while the owner has not set them", async () => {
    const host = sandboxed();
    host.api.connectors = [cached(host)];
    await host.step();
    await until(() => host.spawned("rss") === 1);
    expect(host.api.privateHostsReads).toHaveLength(1);
    expect(host.reaches).toEqual([{ ports: [443, 47219] }]);
  });

  it("reads no setting named for another source", async () => {
    const host = sandboxed();
    const entry = cached(host);
    host.api.connectors = [
      { ...entry, connector: { ...entry.connector, source: "feeds" } },
    ];
    host.api.privateHostsAnswer = "127.0.0.1";
    await host.step();
    await until(() => host.spawned("rss") === 1);
    expect(host.api.privateHostsReads).toEqual([]);
    expect(host.reaches).toEqual([{ ports: [443, 47219] }]);
  });

  it("reads nothing for a connector that declares no private hosts", async () => {
    const host = sandboxed();
    const entry = cached(host);
    host.api.connectors = [
      { ...entry, connector: { ...entry.connector, settings: [] } },
    ];
    host.api.privateHostsAnswer = "127.0.0.1";
    await host.step();
    await until(() => host.spawned("rss") === 1);
    expect(host.api.privateHostsReads).toEqual([]);
    expect(host.reaches).toEqual([{ ports: [443, 47219] }]);
  });

  it.each([
    ["refused", new Error("503 unavailable")],
    ["unanswered", unanswered],
  ] as const)(
    "starts it with this machine denied when the read is %s, and says why once",
    async (_, answer) => {
      const host = sandboxed(undefined, 50);
      host.api.connectors = [
        cached(host, {
          connector: {
            ...assigned("rss", "0.0.1", undefined).connector,
            code: host.server.serve("rss-exits", connectorCode({ exit: 1 })),
          },
        }),
      ];
      host.api.privateHostsAnswer = answer;
      await host.step();
      await until(() => host.spawned("rss") === 1);
      await until(() => host.lines.some((line) => line.includes("exited 1")));
      host.clock.advance(5000);
      await host.step();
      await until(() => host.spawned("rss") === 2);
      expect(host.reaches).toEqual([
        { ports: [443, 47219] },
        { ports: [443, 47219] },
      ]);
      expect(host.api.privateHostsReads).toHaveLength(2);
      expect(
        host.lines.filter((line) =>
          line.includes("could not read rss_private_hosts"),
        ),
      ).toEqual([
        expect.stringContaining("; it runs with this machine denied"),
      ]);
    },
  );

  it("waits for a new key's registration, then starts it again once the owner allows this machine", async () => {
    const host = sandboxed();
    const entry = assigned(
      "rss",
      "0.0.1",
      host.server.serve("rss", connectorCode()),
      { registration_id: "reg-old", key_id: "id-old" },
    );
    const declared = {
      ...entry,
      connector: { ...entry.connector, settings: [privateHosts] },
    };
    host.api.connectors = [declared];
    host.api.privateHostsAnswer = "127.0.0.1";
    await host.step();
    await until(() => host.spawned("rss") === 1);
    expect(host.api.privateHostsReads).toEqual([]);
    expect(host.reaches).toEqual([{ ports: [443, 47219] }]);
    host.api.connectors = [
      { ...declared, key_id: "id-1", key_minted: true, registration_id: null },
    ];
    await host.poll();
    expect(host.api.privateHostsReads).toEqual([]);
    host.api.connectors = [
      {
        ...declared,
        key_id: "id-1",
        key_minted: true,
        registration_id: "reg-1",
      },
    ];
    await host.poll();
    await until(() => host.spawned("rss") === 2);
    expect(host.reaches).toEqual([{ ports: [443, 47219] }, "all"]);
    expect(host.api.privateHostsReads.map((read) => read.registration)).toEqual(
      ["reg-1", "reg-1"],
    );
    expect(host.lines.join("\n")).toContain(
      "stopping, since its owner allows it to reach this machine",
    );
    await host.poll();
    expect(host.spawned("rss")).toBe(2);
  });

  it("leaves a connector running when its new registration shows no private hosts", async () => {
    const host = sandboxed();
    const entry = assigned(
      "rss",
      "0.0.1",
      host.server.serve("rss", connectorCode()),
    );
    const declared = {
      ...entry,
      connector: { ...entry.connector, settings: [privateHosts] },
    };
    host.api.connectors = [declared];
    await host.step();
    await until(() => host.spawned("rss") === 1);
    host.api.connectors = [
      {
        ...declared,
        key_id: "id-1",
        key_minted: true,
        registration_id: "reg-1",
      },
    ];
    await host.poll();
    await host.poll();
    expect(host.api.privateHostsReads).toHaveLength(1);
    expect(host.spawned("rss")).toBe(1);
  });
});

describe("the Apple bridge's port", () => {
  const variable = "MARFA_APPLE_BRIDGE_PORT";
  const bridged = (
    host: ReturnType<typeof supervised>,
    plugin: string,
    code = connectorCode(),
  ) => {
    const entry = assigned(plugin, "0.0.1", host.server.serve(plugin, code));
    return {
      ...entry,
      connector: {
        ...entry.connector,
        settings: [
          {
            name: "apple_bridge_key",
            label: "Apple bridge key",
            kind: "text" as const,
            secret: true,
            required: true,
          },
        ],
      },
    };
  };
  const listening = (at: { port: number | undefined }) =>
    supervised(undefined, () => Promise.resolve({ mode: "on" }), undefined, {
      bridge: () => at.port,
      ports: (bridge) => (bridge === undefined ? [443] : [443, bridge]),
    });

  it("is told to a connector that uses the bridge and to no other, and is the one its sandbox opens", async () => {
    const host = listening({ port: 48001 });
    host.api.connectors = [
      bridged(host, "apple-notes"),
      assigned("rss", "0.0.1", host.server.serve("rss", connectorCode())),
    ];
    await host.step();
    await until(() => host.starts("apple-notes").length === 1);
    await until(() => host.starts("rss").length === 1);
    expect(host.starts("apple-notes")[0]?.env[variable]).toBe("48001");
    expect(host.starts("rss")[0]?.names).not.toContain(variable);
    expect(host.reaches).toEqual([
      { ports: [443, 48001] },
      { ports: [443, 48001] },
    ]);
  });

  it("is told to none on a machine the bridge cannot run on", async () => {
    const host = listening({ port: undefined });
    host.api.connectors = [bridged(host, "apple-notes")];
    await host.step();
    await until(() => host.starts("apple-notes").length === 1);
    expect(host.starts("apple-notes")[0]?.names).not.toContain(variable);
    await host.poll();
    await host.poll();
    expect(host.spawned("apple-notes")).toBe(1);
  });

  it("starts a connector that uses the bridge again once the bridge has moved, and no other", async () => {
    const at = { port: 48001 };
    const host = listening(at);
    host.api.connectors = [
      bridged(host, "apple-notes"),
      assigned("rss", "0.0.1", host.server.serve("rss", connectorCode())),
    ];
    await host.step();
    await until(() => host.starts("apple-notes").length === 1);
    await until(() => host.starts("rss").length === 1);

    // A port that changes back at once stops nothing.
    at.port = 48002;
    await host.step();
    at.port = 48001;
    host.clock.advance(5000);
    await host.step();
    at.port = 48002;
    await host.step();
    expect(host.spawned("apple-notes")).toBe(1);

    host.clock.advance(5000);
    await host.step();
    await until(() => host.starts("apple-notes").length === 2);
    expect(host.starts("apple-notes")[1]?.env[variable]).toBe("48002");
    expect(host.reaches.at(-1)).toEqual({ ports: [443, 48002] });
    expect(host.lines.join("\n")).toContain(
      "apple-notes: stopping, since the Apple bridge's settings name another port",
    );
    await host.poll();
    await host.poll();
    expect(host.spawned("apple-notes")).toBe(2);
    expect(host.spawned("rss")).toBe(1);
  });

  it("starts a connector held after exit 4 again once the bridge has moved, and no other", async () => {
    const at = { port: 48001 };
    const host = listening(at);
    const code = connectorCode({ exit: 4 });
    host.api.connectors = [
      bridged(host, "apple-notes", code),
      assigned("rss", "0.0.1", host.server.serve("rss", code)),
    ];
    await host.step();
    await until(() =>
      ["apple-notes", "rss"].every((plugin) =>
        host.lines.some((line) => line.startsWith(`${plugin}: exited 4`)),
      ),
    );

    // A port that changes back at once starts nothing.
    at.port = 48002;
    await host.step();
    at.port = 48001;
    host.clock.advance(5000);
    await host.step();
    at.port = 48002;
    await host.step();
    expect(host.spawned("apple-notes")).toBe(1);

    host.clock.advance(5000);
    await host.step();
    await until(() => host.starts("apple-notes").length === 2);
    expect(host.starts("apple-notes")[1]?.env[variable]).toBe("48002");
    host.clock.advance(5000);
    await host.step();
    await host.step();
    expect(host.spawned("apple-notes")).toBe(2);
    expect(host.spawned("rss")).toBe(1);
  });
});

describe("a sandbox that does not keep this machine closed", () => {
  it("still starts connectors in it, and says why in status", async () => {
    const reason =
      "the sandbox did not refuse a port of this machine it does not allow";
    const host = supervised(undefined, () =>
      Promise.resolve({ mode: "on", reason }),
    );
    host.api.connectors = [
      assigned("rss", "0.0.1", host.server.serve("rss", connectorCode())),
    ];
    await host.step();
    await until(() => host.spawned("rss") === 1);
    expect(host.modes).toEqual(["on"]);
    expect(host.reaches).toEqual([{ ports: [443, 47219] }]);
    expect(host.supervisor.status().connectors[0]).toMatchObject({
      state: "running",
      sandboxReason: reason,
    });
  });
});

describe("a connector running without the sandbox in status", () => {
  it("says why", async () => {
    const host = supervised(undefined, () =>
      Promise.resolve({
        mode: "off",
        reason: "sandbox-exec: sandbox_apply: Operation not permitted",
      }),
    );
    host.api.connectors = [
      assigned("rss", "0.0.1", host.server.serve("rss", connectorCode())),
    ];
    await host.step();
    await until(() => host.spawned("rss") === 1);
    expect(host.supervisor.status().connectors[0]).toMatchObject({
      state: "running",
      sandboxReason: "sandbox-exec: sandbox_apply: Operation not permitted",
    });
  });
});

describe("a host whose loop fails", () => {
  it(
    "stops its connectors, frees the folder and exits 1, which its service starts again",
    async () => {
      const home = new Home(scratch());
      writeWhole(
        home.hostJson,
        JSON.stringify({
          origin: "https://marfa.example.com",
          id: "host-1",
          name: "Studio Mac",
        }),
      );
      writeSecret(home.hostKey, "marfa_k1_host");
      const code = connectorCode();
      mkdirSync(home.code("rss"), { recursive: true });
      writeFileSync(home.codeFile("rss", sha256(code)), code);
      let connectors: unknown = [
        assigned("rss", "0.0.1", {
          url: "https://code.example.com/rss",
          sha256: sha256(code),
          size: code.length,
        }),
      ];
      const clock = vi.spyOn(performance, "now");
      const running = run({
        home,
        env: {},
        execPath: await pinnedNode(),
        stopped: new Promise(() => undefined),
        send: (input, init) => {
          const { url } = new Request(input, init);
          return Promise.resolve(
            url.endsWith("/self")
              ? marfaAnswer(200, {
                  id: "host-1",
                  name: "Studio Mac",
                  connectors,
                })
              : marfaAnswer(201, {
                  plugin: "rss",
                  key: "marfa_k1_rss",
                  key_id: "key-1",
                  source: "rss",
                }),
          );
        },
        tickMs: 10,
      });
      try {
        // The host checks the real sandbox first, which takes seconds on a busy machine.
        await until(
          () => logOf(home, "rss").includes("START "),
          "the connector never started",
          120,
        );
        // An answer the loop cannot read, at a poll an hour on makes due.
        connectors = null;
        const later = process.uptime() * 1000 + 3_600_000;
        clock.mockImplementation(() => later);
        expect(await running).toBe(1);
      } finally {
        clock.mockRestore();
      }
      const log = readFileSync(home.hostLog, "utf8");
      expect(log).toContain("failed, so it stops every connector");
      expect(log).toMatch(/rss: stopped/);
      expect(existsSync(home.lock)).toBe(false);
    },
    pinnedNodeTimeout,
  );
});
