const issuer = Symbol("PrivateHosts");
let isIssued: (value: unknown) => boolean;

/**
 * Hosts the owner allows to be this machine or a private network. Only
 * `privateHostSet` and `providerAddress` make one, so nothing a vendor or a
 * feed sends can add a host to it.
 */
export class PrivateHosts implements Iterable<string> {
  readonly #hosts: ReadonlySet<string>;

  static {
    isIssued = (value) =>
      typeof value === "object" && value !== null && #hosts in value;
  }

  constructor(from: typeof issuer, hosts: Iterable<string>) {
    if (from !== issuer) {
      throw new TypeError(
        "only privateHostSet and providerAddress make PrivateHosts",
      );
    }
    this.#hosts = new Set(hosts);
  }

  has(host: string): boolean {
    return this.#hosts.has(host);
  }

  [Symbol.iterator](): Iterator<string> {
    return this.#hosts.values();
  }
}

// This module is not an entry point of the package, so only the kit reaches
// these two.
export function issued(hosts: Iterable<string>): PrivateHosts {
  return new PrivateHosts(issuer, hosts);
}

// A plain `Set` passed in its place is refused, not read.
export function allows(hosts: PrivateHosts | undefined, host: string): boolean {
  if (hosts === undefined) return false;
  if (!isIssued(hosts)) {
    throw new TypeError(
      "privateHosts comes from privateHostSet or providerAddress",
    );
  }
  return hosts.has(host);
}
