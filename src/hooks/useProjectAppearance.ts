import { useEffect, useMemo, useState } from "react";
import { projectKey } from "../lib/threads";
import { isDefaultTabIcon, tabIconDef } from "../lib/tabIcons";
import { projectLabels } from "../lib/recentProjects";
import type { Tab } from "../lib/types";

const key = "duckweed:project-appearance:v1";
export interface Appearance { name?: string; icon: string }

function loadAppearance(): Map<string, Appearance> {
  const result = new Map<string, Appearance>();
  try {
    for (const [id, value] of JSON.parse(localStorage.getItem(key) ?? "[]")) {
      if (typeof id === "string" && value) result.set(id, {
        name: typeof value.name === "string" ? value.name.trim() || undefined : undefined,
        icon: tabIconDef(value.icon).id,
      });
    }
  } catch { /* Keep usable entries. */ }
  return result;
}

export function useProjectAppearance(tabs: Tab[]) {
  const [saved, setSaved] = useState(() => {
    const initial = loadAppearance();
    for (const tab of tabs) {
      if (!tab.project || isDefaultTabIcon(tab.icon)) continue;
      const id = projectKey(tab.project.path);
      if (!initial.has(id)) initial.set(id, { icon: tabIconDef(tab.icon).id });
    }
    return initial;
  });
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify([...saved])); } catch { /* Keep session changes. */ }
  }, [saved]);
  const [editing, edit] = useState<string | null>(null);
  const name = useMemo(() => (path: string) => saved.get(projectKey(path))?.name ?? projectLabels(path).name, [saved]);
  function save(path: string, label: string, icon: string) {
    const custom = label.trim();
    setSaved(previous => new Map(previous).set(projectKey(path), {
      name: custom && custom !== projectLabels(path).name ? custom : undefined, icon,
    }));
    edit(null);
  }
  return { saved, editing, edit, name, save };
}
