import { useEffect, useMemo, useState } from "react";
import { assignProjectColors, projectKey, type ProjectColors } from "../lib/threads";
import { tabColorHex } from "../lib/tabColors";
import type { Tab } from "../lib/types";

const KEY = "duckweed:project-colors";

function readColors(): ProjectColors {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, string] =>
      typeof entry[1] === "string" && !!tabColorHex(entry[1])));
  } catch {
    return {};
  }
}

export function useProjectColors(tabs: Tab[], recents: string[]) {
  const [saved, setSaved] = useState(readColors);
  const colors = useMemo(() => assignProjectColors(tabs, saved, recents), [tabs, saved, recents]);
  useEffect(() => {
    if (Object.keys(colors).length !== Object.keys(saved).length) {
      setSaved(colors);
      return;
    }
    try {
      localStorage.setItem(KEY, JSON.stringify(colors));
    } catch {
      // A full profile should not prevent switching projects.
    }
  }, [colors, saved]);
  function change(path: string, color: string) {
    setSaved({ ...colors, [projectKey(path)]: color });
  }
  return [colors, change] as const;
}
