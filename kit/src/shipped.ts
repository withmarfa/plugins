import type { ConnectionDefinition } from "./define.js";

// `inbound` marks a declared id that is the shipped type's reverse name: the
// connector's row is then the edge's target, and the declaration reads from
// that row's side, so its ends are swapped and its cardinality turned about.
export interface Shipped {
  readonly edge: string;
  readonly inbound: boolean;
}

const shipped: ReadonlyMap<string, Shipped> = new Map([
  ["attached-to", { edge: "attached-to", inbound: false }],
  ["in-collection", { edge: "in-collection", inbound: false }],
  ["in-thread", { edge: "in-thread", inbound: false }],
  ["references", { edge: "references", inbound: false }],
  ["excerpt-of", { edge: "excerpt-of", inbound: false }],
  ["about", { edge: "about", inbound: false }],
  ["derived-from", { edge: "derived-from", inbound: false }],
  ["comments-on", { edge: "comments-on", inbound: false }],
  ["parent-of", { edge: "parent-of", inbound: false }],
  ["child-of", { edge: "parent-of", inbound: true }],
]);

export function shippedConnection(id: string): Shipped | undefined {
  return shipped.get(id);
}

const positioned: ReadonlySet<string> = new Set([
  "attached-to",
  "in-collection",
  "in-thread",
]);

export function takesPosition(kind: ConnectionDefinition): boolean {
  return shipped.has(kind.id)
    ? positioned.has(kind.id)
    : kind.property_schema?.["position"]?.type === "number";
}

export function wireOf(id: string): Shipped {
  return shipped.get(id) ?? { edge: id, inbound: false };
}

export function edgeTypesOf(
  connections: readonly Pick<ConnectionDefinition, "id">[],
): Set<string> {
  return new Set(connections.map((kind) => wireOf(kind.id).edge));
}

export function endsOf(
  connections: readonly Pick<ConnectionDefinition, "id">[],
): Map<string, "from" | "to"> {
  return new Map(
    connections.map((kind) => {
      const wire = wireOf(kind.id);
      return [wire.edge, wire.inbound ? "to" : "from"];
    }),
  );
}

export function turned(
  cardinality: ConnectionDefinition["cardinality"],
): ConnectionDefinition["cardinality"] {
  if (cardinality === "one-to-many") return "many-to-one";
  if (cardinality === "many-to-one") return "one-to-many";
  return cardinality;
}
