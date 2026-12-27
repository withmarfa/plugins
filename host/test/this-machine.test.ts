import { hostname, networkInterfaces } from "node:os";
import { describe, expect, it } from "vitest";
import {
  isThisMachine,
  machinePorts,
  namesThisMachine,
  urlPort,
  type ThisMachine,
} from "../src/this-machine.js";

// A machine named `mac.home.arpa` with a LAN and a tailnet address. Any name not listed fails to resolve, and `slow.example` never answers.
const mac = (names: Record<string, string[]> = {}): ThisMachine => ({
  hostname: () => "mac.home.arpa",
  addresses: () => [
    "127.0.0.1",
    "::1",
    "192.168.1.20",
    "100.70.0.5",
    "fe80::1",
  ],
  lookup: (host) => {
    if (host === "slow.example") return new Promise(() => undefined);
    const found = names[host];
    return found === undefined
      ? Promise.reject(
          Object.assign(new Error("not found"), { code: "ENOTFOUND" }),
        )
      : Promise.resolve(found);
  },
});

const soon = (): AbortSignal => AbortSignal.timeout(200);

describe("whether a host is this machine", () => {
  it.each([
    ["localhost"],
    ["LOCALHOST."],
    ["127.0.0.1"],
    ["127.4.5.6"],
    ["::1"],
    ["::ffff:127.0.0.1"],
    ["0.0.0.0"],
    ["mac.home.arpa"],
    ["192.168.1.20"],
    ["100.70.0.5"],
  ])("takes %s as this machine without a lookup", async (host) => {
    const machine = mac();
    const looked: string[] = [];
    const counting: ThisMachine = {
      ...machine,
      lookup: (name) => {
        looked.push(name);
        return machine.lookup(name);
      },
    };
    expect(await isThisMachine(host, soon(), counting)).toBe(true);
    expect(looked).toEqual([]);
  });

  it("takes a name that resolves to one of its addresses as this machine", async () => {
    const machine = mac({
      "mac.tailnet.example": ["100.70.0.5"],
      "both.example": ["203.0.113.9", "192.168.1.20"],
    });
    expect(await isThisMachine("mac.tailnet.example", soon(), machine)).toBe(
      true,
    );
    expect(await isThisMachine("both.example", soon(), machine)).toBe(true);
  });

  it("takes another address, or a name that resolves only to others, as another machine", async () => {
    const machine = mac({ "nas.home.arpa": ["192.168.1.30"] });
    expect(await isThisMachine("192.168.1.30", soon(), machine)).toBe(false);
    expect(await isThisMachine("nas.home.arpa", soon(), machine)).toBe(false);
  });

  it("cannot tell for a name that fails to resolve or outlasts the deadline", async () => {
    expect(await isThisMachine("nas.home.arpa", soon(), mac())).toBeUndefined();
    expect(
      await isThisMachine("slow.example", AbortSignal.timeout(20), mac()),
    ).toBeUndefined();
  });

  it("knows this Mac by its own name and addresses", async () => {
    const own = Object.values(networkInterfaces())
      .flatMap((all) => all ?? [])
      .find((one) => !one.internal);
    expect(await isThisMachine("localhost", soon())).toBe(true);
    expect(await isThisMachine("127.0.0.1", soon())).toBe(true);
    expect(await isThisMachine(hostname(), soon())).toBe(true);
    if (own !== undefined)
      expect(await isThisMachine(own.address, soon())).toBe(true);
    expect(await isThisMachine("192.0.2.10", soon())).toBe(false);
  });
});

describe("whether private hosts name this machine", () => {
  const names = (value: string, machine = mac()) =>
    namesThisMachine(value, "rss_private_hosts", soon(), machine);

  const none = { named: false, unresolved: [] };

  it("does not for hosts of other machines alone", async () => {
    expect(
      await names(
        "nas.home.arpa 192.168.1.30",
        mac({ "nas.home.arpa": ["192.168.1.30"] }),
      ),
    ).toEqual(none);
  });

  it("cannot tell while a name does not resolve and no entry is this machine", async () => {
    expect(await names("nas.home.arpa 192.168.1.30 printer.home.arpa")).toEqual(
      { named: false, unresolved: ["nas.home.arpa", "printer.home.arpa"] },
    );
  });

  it.each([
    ["localhost"],
    ["127.0.0.1"],
    ["mac.home.arpa"],
    ["192.168.1.20"],
    ["nas.home.arpa\n127.0.0.1"],
  ])("does once an entry is this machine: %s", async (value) => {
    expect(await names(value)).toMatchObject({ named: true });
  });

  it("does for a name that resolves to this machine", async () => {
    expect(
      await names(
        "mac.tailnet.example",
        mac({ "mac.tailnet.example": ["100.70.0.5"] }),
      ),
    ).toMatchObject({ named: true });
  });

  it("does not for a value the connector itself refuses", async () => {
    expect(await names("127.0.0.1:8080")).toEqual(none);
    expect(await names("http://localhost")).toEqual(none);
  });
});

describe("the ports of this machine a connector may reach", () => {
  const ports = (
    origin: string,
    env: NodeJS.ProcessEnv = {},
    machine = mac(),
  ) => machinePorts(origin, 47219, env, soon(), machine);

  it("holds no Apple bridge port where the bridge does not run", async () => {
    expect(
      await machinePorts(
        "http://localhost:4000",
        undefined,
        { OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" },
        soon(),
        mac(),
      ),
    ).toEqual([4000, 4318]);
  });

  it("holds Marfa's port when its address is this machine", async () => {
    expect(await ports("http://localhost:4000")).toEqual([4000, 47219]);
    expect(await ports("http://[::1]:4100")).toEqual([4100, 47219]);
    expect(
      await ports(
        "https://mac.tailnet.example",
        {},
        mac({ "mac.tailnet.example": ["100.70.0.5"] }),
      ),
    ).toEqual([443, 47219]);
  });

  it("leaves out Marfa's port when its address is another machine", async () => {
    expect(
      await ports(
        "https://marfa.example.com",
        {},
        mac({ "marfa.example.com": ["203.0.113.9"] }),
      ),
    ).toEqual([47219]);
  });

  it("holds Marfa's port when its name cannot be resolved", async () => {
    expect(await ports("https://marfa.example.com")).toEqual([443, 47219]);
    expect(await ports("https://slow.example:8443")).toEqual([8443, 47219]);
  });

  it("holds the port of a telemetry collector on this machine", async () => {
    expect(
      await ports("http://localhost:4000", {
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318",
      }),
    ).toEqual([4000, 47219, 4318]);
    expect(
      await ports("http://localhost:4000", {
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example.com",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:4319/v1/traces",
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://[::1]:4320/v1/logs",
      }),
    ).toEqual([4000, 47219, 4319, 4320]);
  });

  it("leaves out a collector on another machine, one it cannot resolve, and one the connector never sends to", async () => {
    const machine = mac({ "otlp.example.com": ["203.0.113.7"] });
    expect(
      await ports(
        "http://localhost:4000",
        { OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example.com:4318" },
        machine,
      ),
    ).toEqual([4000, 47219]);
    expect(
      await ports("http://localhost:4000", {
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example:4318",
      }),
    ).toEqual([4000, 47219]);
    expect(
      await ports("http://localhost:4000", {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://localhost:4319",
      }),
    ).toEqual([4000, 47219]);
    expect(
      await ports("http://localhost:4000", {
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://localhost:4319",
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://localhost:4320",
      }),
    ).toEqual([4000, 47219, 4319, 4320]);
    expect(
      await ports("http://localhost:4000", {
        OTEL_EXPORTER_OTLP_ENDPOINT: "not a url",
      }),
    ).toEqual([4000, 47219]);
  });
});

describe("the port of an address", () => {
  it.each([
    ["https://marfa.example.com", 443],
    ["http://localhost", 80],
    ["https://marfa.example.com:8443", 8443],
    ["http://127.0.0.1:4000", 4000],
    ["http://[::1]:4100", 4100],
    ["https://[2001:db8::1]", 443],
    ["http://[::1]", 80],
  ])("is taken from %s as %i", (origin, port) => {
    expect(urlPort(origin)).toBe(port);
  });

  it("refuses an origin that is neither https nor http", () => {
    expect(() => urlPort("ftp://marfa.example.com")).toThrow();
  });
});
