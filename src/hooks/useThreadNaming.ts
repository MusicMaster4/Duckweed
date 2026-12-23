import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import { rememberThreadTitle, subscribeFirstPrompt } from "../lib/agents/session";
import { isAutoTitle, nameThread, withGeneratedTitle } from "../lib/autoThreadNames";
import { openRouterComplete } from "../lib/openrouter";
import type { Tab } from "../lib/types";

// One request per conversation per run, even if the hook remounts.
const requested = new Set<string>();

/**
 * Replace the default name of a new thread with a short generated one when
 * its first prompt is sent. Off or without a saved key, nothing happens and
 * the default name stays.
 */
export function useThreadNaming(enabled: boolean, tabs: Tab[], setTabs: Dispatch<SetStateAction<Tab[]>>) {
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  // Persist committed renames only. A manual edit can beat the naming request.
  const previousTabs = useRef(tabs);
  useEffect(() => {
    const previous = new Map(previousTabs.current.map(tab => [tab.id, tab]));
    previousTabs.current = tabs;
    for (const tab of tabs) {
      const before = previous.get(tab.id);
      if (tab.root.kind !== "leaf" || before?.root.kind !== "leaf" ||
          before.root.term !== tab.root.term || before.title === tab.title || isAutoTitle(tab)) continue;
      rememberThreadTitle(tab.root.term, tab.title);
    }
  }, [tabs]);

  useEffect(() => {
    if (!enabled) return;
    return subscribeFirstPrompt((term, text) => {
      void nameThread(term, text, {
        complete: openRouterComplete,
        tabs: () => tabsRef.current,
        apply: (target, title) => setTabs(prev => withGeneratedTitle(prev, target, title)),
        requested,
      });
    });
  }, [enabled, setTabs]);
}
