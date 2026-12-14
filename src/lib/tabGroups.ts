import type { TabGroup } from "./types";
import { tabColorHex } from "./tabColors";

export function readTabGroup(value: unknown): TabGroup | null {
  if (!value || typeof value !== "object") return null;
  const group = value as Partial<TabGroup>;
  if (typeof group.id !== "string" || !group.id || typeof group.name !== "string") return null;
  return {
    id: group.id, name: group.name.trim() || "New group", collapsed: group.collapsed === true,
    ...(group.color !== undefined ? { color: typeof group.color === "string" && tabColorHex(group.color) ? group.color : null } : {}),
  };
}
