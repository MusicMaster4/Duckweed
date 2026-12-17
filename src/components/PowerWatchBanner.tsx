import { useSyncExternalStore } from "react";

import { useTicker } from "./agent/provider/ProviderExperienceParts";
import {
  POWER_ACTION_GERUNDS,
  disarm,
  formatCountdown,
  getState,
  secondsLeft,
  subscribe,
} from "../lib/powerWatch";

/**
 * The countdown, floated over the grid while it runs.
 *
 * The tools panel already shows this, but the panel is exactly what is closed
 * when somebody armed the watch and walked away, and a machine about to sleep
 * has to offer a way out from wherever you are looking. Mount once at the root.
 */
export function PowerWatchBanner() {
  const state = useSyncExternalStore(subscribe, getState, getState);
  const visible = state.phase === "countdown";
  const now = useTicker(visible, 500);

  if (!visible) return null;

  return (
    <div className="power-banner" role="status">
      <span className="power-banner-dot" aria-hidden="true" />
      <span>
        {POWER_ACTION_GERUNDS[state.action]} in{" "}
        <strong>{formatCountdown(secondsLeft(state, now))}</strong>
      </span>
      <button type="button" className="power-banner-cancel" onClick={disarm}>
        Cancel
      </button>
    </div>
  );
}
