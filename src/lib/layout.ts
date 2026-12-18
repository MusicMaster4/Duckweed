import type { LayoutNode, LeafNode } from "./types";

let counter = 0;
export function uid(prefix = "n"): string {
  counter += 1;
  return `${prefix}${Date.now().toString(36)}${counter.toString(36)}`;
}

/** Creation time encoded by {@link uid}, or 0 for ids it did not make. */
export function uidTime(id: string, prefix = "p"): number {
  if (!id.startsWith(prefix)) return 0;
  // Date.now() takes 8 base-36 digits until 2059. The counter follows it.
  const time = parseInt(id.slice(prefix.length, prefix.length + 8), 36);
  return Number.isFinite(time) && time > Date.UTC(2020, 0) && time < Date.now() + 86_400_000 ? time : 0;
}

export function leaf(term: string): LeafNode {
  return { kind: "leaf", id: uid("p"), term };
}

export function leaves(node: LayoutNode): LeafNode[] {
  if (node.kind === "leaf") return [node];
  return node.children.flatMap(leaves);
}

export function findLeaf(node: LayoutNode, id: string): LeafNode | null {
  if (node.kind === "leaf") return node.id === id ? node : null;
  for (const child of node.children) {
    const hit = findLeaf(child, id);
    if (hit) return hit;
  }
  return null;
}
