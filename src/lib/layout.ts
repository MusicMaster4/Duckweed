import type { LayoutNode, LeafNode } from "./types";

let counter = 0;
export function uid(prefix = "n"): string {
  counter += 1;
  return `${prefix}${Date.now().toString(36)}${counter.toString(36)}`;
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
