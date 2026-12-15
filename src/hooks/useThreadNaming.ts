import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import { subscribeFirstPrompt } from "../lib/agents/session";
import { nameThread, withGeneratedTitle } from "../lib/autoThreadNames";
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
