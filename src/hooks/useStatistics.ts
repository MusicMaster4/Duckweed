import { useEffect, useRef } from "react";
import * as sessions from "../lib/agents/session";
import { findLeaf } from "../lib/layout";
import { saveStatistics, statistics } from "../lib/statistics";
import type { Tab } from "../lib/types";
import { workspaceRecovery } from "../lib/workspaceRecovery";

export function threadModel(tab: Tab) {
  const term = findLeaf(tab.root, tab.activeLeaf)?.term;
  if (!term) return null;
  const live = sessions.get(term);
  if (live) return live.model;
  const saved = workspaceRecovery.get(term)?.agent;
  return saved?.runtime?.state.model ?? saved?.launch.model ?? null;
}

function threadIds(tabs: Tab[]) {
  return new Set(tabs.filter(tab => tab.project).map(tab => tab.id));
}

/** A restored thread is already open. Count a blank workspace once it gets a project. */
export function useStatistics(tabs: Tab[]) {
  const previous = useRef<Set<string> | null>(null);
  useEffect(() => {
    const store = statistics();
    const current = threadIds(tabs);
    store.removeClosed(current);
    const cleanup: (() => void)[] = [];
    for (const tab of tabs) {
      if (!tab.project) continue;
      if (previous.current && !previous.current.has(tab.id)) store.opened(tab.id, threadModel(tab));
      if (!store.awaitingModel(tab.id)) continue;
      const term = findLeaf(tab.root, tab.activeLeaf)?.term;
      if (!term) continue;
      store.resolveModel(tab.id, threadModel(tab));
      if (!store.awaitingModel(tab.id)) continue;
      const off = sessions.subscribe(term, () => {
        const model = sessions.get(term)?.model;
        if (!model) return;
        store.resolveModel(tab.id, model);
        off();
        saveStatistics();
      });
      cleanup.push(off);
    }
    previous.current = current;
    saveStatistics();
    return () => { for (const off of cleanup) off(); };
  }, [tabs]);
}
