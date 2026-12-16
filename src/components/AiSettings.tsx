import { useOpenRouterKey } from "../hooks/useOpenRouterKey";
import { OpenRouterKeySettings } from "./OpenRouterKeySettings";
import { SettingsToggle } from "./SettingsToggle";
import "./ProjectSettings.css";

interface Props {
  autoNameThreads: boolean;
  onAutoNameThreads: (enabled: boolean) => void;
  /** Runs after a key was saved from this section. */
  onKeySaved?: () => void;
  showKey?: boolean;
  showNaming?: boolean;
}

export function AiSettings({
  autoNameThreads, onAutoNameThreads, onKeySaved, showKey = true, showNaming = true,
}: Props) {
  const { status, retry } = useOpenRouterKey();
  const keySaved = status === "saved";
  const naming = autoNameThreads && keySaved;

  return (
    <div className="ai-settings">
      <section className="settings-section">
        <h2>OpenRouter</h2>
        {showKey && (
          <>
            <OpenRouterKeySettings
              status={status}
              onRetry={retry}
              saveLabel="Save and enable"
              onSaved={() => {
                onAutoNameThreads(true);
                onKeySaved?.();
              }}
              onRemoved={() => onAutoNameThreads(false)}
            />
            <p>
              An OpenRouter key unlocks the features below and search by meaning in Projects.
              Saving a key here turns on automatic thread names and search by meaning.
            </p>
          </>
        )}
        {showNaming && (
          <button
            type="button"
            role="switch"
            aria-checked={naming}
            aria-labelledby="ai-thread-names-label"
            aria-describedby="ai-thread-names-help"
            className="settings-row settings-action"
            disabled={!keySaved}
            onClick={() => onAutoNameThreads(!autoNameThreads)}
          >
            <span className="settings-copy">
              <strong id="ai-thread-names-label">Name threads automatically</strong>
              <span id="ai-thread-names-help">
                Replaces the default thread name with a short AI-generated one. The start of the
                first message of each new thread is sent to OpenRouter (GPT-6 Luna). Charges may apply.
                {!keySaved && status !== "checking" && " Save an OpenRouter API key to turn this on."}
              </span>
            </span>
            <SettingsToggle enabled={naming} />
          </button>
        )}
      </section>
    </div>
  );
}
