import { readStoredValue, saveDurably } from "./durableStorage";

// First-run state. `panels` covers the welcome screens, `tour` the interactive
// tutorial that may follow them. Each flag is true once that part was finished
// or dismissed, so neither one is offered again.

export const ONBOARDING_KEY = "duckweed:onboarding:v1";

export interface OnboardingState {
  panels: boolean;
  tour: boolean;
}

const NOT_STARTED: OnboardingState = { panels: false, tour: false };

/** Missing or unreadable state counts as a first run. */
export function parseOnboarding(raw: string | null): OnboardingState {
  if (!raw) return { ...NOT_STARTED };
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return { ...NOT_STARTED };
    const record = value as Record<string, unknown>;
    return { panels: record.panels === true, tour: record.tour === true };
  } catch {
    return { ...NOT_STARTED };
  }
}

export function serializeOnboarding(state: OnboardingState): string {
  return JSON.stringify({ panels: state.panels === true, tour: state.tour === true });
}

export function readOnboarding(): OnboardingState {
  return parseOnboarding(readStoredValue(ONBOARDING_KEY));
}

export function saveOnboarding(state: OnboardingState): void {
  const raw = serializeOnboarding(state);
  try {
    (globalThis.window?.localStorage ?? globalThis.localStorage).setItem(ONBOARDING_KEY, raw);
  } catch {
    // Storage can be full or blocked. The native mirror below still records it.
  }
  saveDurably(ONBOARDING_KEY, raw);
}
