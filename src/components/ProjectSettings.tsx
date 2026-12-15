import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { SettingsToggle } from "./SettingsToggle";
import "./ProjectSettings.css";

export interface ProjectSettingsProps {
  enabled: boolean;
  onEnabled: (enabled: boolean) => void;
  semantic: boolean;
  onSemantic: (enabled: boolean) => void;
  onKeyChange: () => void;
  onBackfill: () => void;
  remaining: number;
}

type KeyStatus = "checking" | "saved" | "empty" | "unavailable";

export function ProjectSettings({
  enabled, onEnabled, semantic, onSemantic, onKeyChange, remaining, onBackfill,
}: ProjectSettingsProps) {
  const [backfill, setBackfill] = useState<"idle" | "confirm" | "queued">("idle");
  const [keyStatus, setKeyStatus] = useState<KeyStatus>("checking");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!enabled || !remaining) setBackfill("idle");
  }, [enabled, remaining]);

  useEffect(() => {
    if (keyStatus !== "checking") return;
    let current = true;
    void invoke<boolean>("project_embedding_key_present").then(
      (saved) => { if (current) setKeyStatus(saved ? "saved" : "empty"); },
      () => { if (current) setKeyStatus("unavailable"); },
    );
    return () => { current = false; };
  }, [keyStatus]);

  async function updateKey(key: string) {
    setSaving(true);
    setError("");
    try {
      await invoke<void>("project_embedding_key_set", { key });
    } catch {
      setError(key ? "Could not save the key. Check it and try again." : "Could not remove the key. Try again.");
      return;
    } finally {
      setSaving(false);
    }
    setKeyStatus(key ? "saved" : "empty");
    onKeyChange();
    onSemantic(Boolean(key));
  }

  const count = remaining.toLocaleString();
  const canToggle = !saving && (keyStatus === "saved" || semantic);

  return (
    <div className="project-settings">
      <section className="settings-section">
        <h2>Project descriptions</h2>
        <button
          type="button"
          className="settings-row settings-action"
          role="switch"
          aria-checked={enabled}
          aria-labelledby="project-index-label"
          aria-describedby="project-index-help project-privacy"
          onClick={() => onEnabled(!enabled)}
        >
          <span className="settings-copy">
            <strong id="project-index-label">Index projects in the background</strong>
            <span id="project-index-help">
              Duckweed describes new and previously opened folders once and saves the results locally. It tries your last
              agent and model at the lowest effort first, then earlier agents if needed.
            </span>
          </span>
          <SettingsToggle enabled={enabled} />
        </button>
        <p id="project-privacy">
          Indexing uses your agent quota. Providers may receive file and folder names,
          README excerpts and package metadata.
        </p>
        {remaining > 0 && (
          <div className="settings-row project-setting-controls">
            <span className="settings-copy">
              <strong>Previously opened folders</strong>
              <span role="status">
                {!enabled ? "Turn on indexing to describe saved projects."
                  : backfill === "confirm" ? "This will use your agent quota for each folder."
                  : backfill === "queued" ? "Queued for background indexing."
                  : remaining === 1 ? "1 project has no description."
                  : count + " projects have no description."}
              </span>
            </span>
            {backfill === "confirm" && (
              <button type="button" className="settings-inline-button" onClick={() => setBackfill("idle")}>
                Cancel
              </button>
            )}
            <button
              type="button"
              className="settings-inline-button"
              disabled={!enabled || backfill === "queued"}
              onClick={() => {
                if (backfill !== "confirm") {
                  setBackfill("confirm");
                  return;
                }
                setBackfill("queued");
                onBackfill();
              }}
            >
              {backfill === "queued" ? "Queued" : (
                <>{backfill === "confirm" ? "Confirm" : "Index"} {count} {remaining === 1 ? "project" : "projects"}</>
              )}
            </button>
          </div>
        )}
      </section>

      <section className="settings-section">
        <h2>Project search</h2>
        <button
          type="button"
          role="switch"
          aria-checked={semantic}
          aria-labelledby="project-search-label"
          aria-describedby="project-search-help"
          className="settings-row settings-action"
          disabled={!canToggle}
          onClick={() => onSemantic(!semantic)}
        >
          <span className="settings-copy">
            <strong id="project-search-label">Search by meaning across languages</strong>
            <span id="project-search-help">
              Semantic search sends project descriptions and search queries to OpenRouter
              for Qwen3 Embedding 8B. Charges may apply. Keyword search works locally.
            </span>
          </span>
          <SettingsToggle enabled={semantic} />
        </button>
        <div className="settings-row project-setting-controls">
          <span className="settings-copy">
            <strong id="project-key-label">OpenRouter API key</strong>
            <span role="status">
              {keyStatus === "saved" && "Saved in your system credential store."}
              {keyStatus === "empty" && "Duckweed will save this key in your system credential store."}
              {keyStatus === "checking" && "Checking your system credential store."}
              {keyStatus === "unavailable" && "Could not access your system credential store."}
            </span>
          </span>
          {keyStatus === "unavailable" && (
            <button
              type="button"
              className="settings-inline-button"
              onClick={() => setKeyStatus("checking")}
            >
              Retry
            </button>
          )}
          {keyStatus === "saved" && (
            <button
              type="button"
              className="settings-inline-button is-danger"
              disabled={saving}
              onClick={() => void updateKey("")}
            >
              Remove key
            </button>
          )}
          {keyStatus === "empty" && (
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
                aria-labelledby="project-key-label"
                autoComplete="off"
                spellCheck={false}
                placeholder="sk-or-…"
                disabled={saving}
              />
              <button type="submit" className="settings-inline-button" disabled={saving}>
                Save and enable
              </button>
            </form>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
      </section>
    </div>
  );
}
