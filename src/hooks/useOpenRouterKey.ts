import { useCallback, useEffect, useState } from "react";
import { openRouterKeyPresent, subscribeOpenRouterKey } from "../lib/openrouter";

export type OpenRouterKeyStatus = "checking" | "saved" | "empty" | "unavailable";

/** Whether an OpenRouter key is saved, kept current across the app. */
export function useOpenRouterKey() {
  const [status, setStatus] = useState<OpenRouterKeyStatus>("checking");
  const [version, setVersion] = useState(0);
  const recheck = useCallback(() => setVersion(v => v + 1), []);

  useEffect(() => subscribeOpenRouterKey(recheck), [recheck]);

  useEffect(() => {
    let current = true;
    void openRouterKeyPresent().then(
      (saved) => { if (current) setStatus(saved ? "saved" : "empty"); },
      () => { if (current) setStatus("unavailable"); },
    );
    return () => { current = false; };
  }, [version]);

  const retry = useCallback(() => {
    setStatus("checking");
    recheck();
  }, [recheck]);

  return { status, retry };
}
