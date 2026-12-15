import { useEffect, useState } from "react";
import { useOpenRouterKey } from "../hooks/useOpenRouterKey";
import { SettingsToggle } from "./SettingsToggle";
import "./ProjectSettings.css";

export interface ProjectSettingsProps {
  enabled: boolean;
  onEnabled: (enabled: boolean) => void;
  semantic: boolean;
  onSemantic: (enabled: boolean) => void;
  onBackfill: () => void;
  remaining: number;
}

export function ProjectSettings({
  enabled, onEnabled, semantic, onSemantic, remaining, onBackfill, onOpenAi,
}: ProjectSettingsProps & { onOpenAi?: () => void }) {
  const [backfill, setBackfill] = useState<"idle" | "confirm" | "queued">("idle");
  const { status: keyStatus } = useOpenRouterKey();

  useEffect(() => {
    if (!enabled || !remaining) setBackfill("idle");
  }, [enabled, remaining]);

  const count = remaining.toLocaleString();
  const canToggle = keyStatus === "saved" || semantic;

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
        {keyStatus !== "saved" && keyStatus !== "checking" && (
          <div className="settings-row project-setting-controls">
            <span className="settings-copy">
              <strong>OpenRouter API key</strong>
              <span>Search by meaning needs an OpenRouter API key. Add one in Settings &gt; AI.</span>
            </span>
            {onOpenAi && (
              <button type="button" className="settings-inline-button" onClick={onOpenAi}>
                Open AI settings
              </button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
