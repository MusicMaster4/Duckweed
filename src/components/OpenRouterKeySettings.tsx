import { useState } from "react";
import type { OpenRouterKeyStatus } from "../hooks/useOpenRouterKey";
import { setOpenRouterKey } from "../lib/openrouter";

interface Props {
  status: OpenRouterKeyStatus;
  onRetry: () => void;
  /** Runs after the key was saved. */
  onSaved?: () => void;
  /** Runs after the key was removed. */
  onRemoved?: () => void;
  saveLabel?: string;
}

/** Status, save and remove for the OpenRouter key. The key never comes back. */
export function OpenRouterKeySettings({ status, onRetry, onSaved, onRemoved, saveLabel = "Save" }: Props) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function updateKey(key: string) {
    setSaving(true);
    setError("");
    try {
      await setOpenRouterKey(key);
    } catch {
      setError(key ? "Could not save the key. Check it and try again." : "Could not remove the key. Try again.");
      return;
    } finally {
      setSaving(false);
    }
    if (key) onSaved?.();
    else onRemoved?.();
  }

  return (
    <>
      <div className="settings-row project-setting-controls">
        <span className="settings-copy">
          <strong id="openrouter-key-label">OpenRouter API key</strong>
          <span role="status">
            {status === "saved" && "Saved in your system credential store."}
            {status === "empty" && "Duckweed will save this key in your system credential store."}
            {status === "checking" && "Checking your system credential store."}
            {status === "unavailable" && "Could not access your system credential store."}
          </span>
        </span>
        {status === "unavailable" && (
          <button type="button" className="settings-inline-button" onClick={onRetry}>
            Retry
          </button>
        )}
        {status === "saved" && (
          <button
            type="button"
            className="settings-inline-button is-danger"
            disabled={saving}
            onClick={() => void updateKey("")}
          >
            Remove key
          </button>
        )}
        {status === "empty" && (
          <form
            className="project-key-form"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              const field = event.currentTarget.elements.namedItem("key") as HTMLInputElement;
              const key = field.value.trim();
              field.value = "";
              if (!key || saving) return;
              void updateKey(key);
            }}
          >
            <input
              type="password"
              name="key"
              required
              maxLength={1024}
              pattern=".*\S.*"
              aria-labelledby="openrouter-key-label"
              autoComplete="off"
              spellCheck={false}
              placeholder="sk-or-…"
              disabled={saving}
            />
            <button type="submit" className="settings-inline-button" disabled={saving}>
              {saveLabel}
            </button>
          </form>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
