import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import QRCode from "qrcode";

import duck from "../../../src-tauri/icons/32x32.png";
import { openUrl } from "../../lib/ipc";
import { companionApkUrl } from "../../lib/mobileDownloads";
import { openRouterKeyPresent, setOpenRouterKey, subscribeOpenRouterKey } from "../../lib/openrouter";
import { channelOf, type Channel } from "../../lib/version";
import type { AgentId } from "../../lib/agents/types";
import { AgentProviderIcon } from "../agent/AgentProviderIcon";
import { PaneDuck } from "../PaneDuck";
import { SettingsToggle } from "../SettingsToggle";
import { ThreadIcon } from "../ThreadIcon";
import "./Onboarding.css";

export interface OnboardingProps {
  autoNameThreads: boolean;
  onAutoNameThreads: (enabled: boolean) => void;
  /** Called exactly once, when the user finishes or skips. `tour` is true when they asked for the tutorial. */
  onFinish: (result: { tour: boolean }) => void;
}

const TAURI_RUNTIME = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const OPENROUTER_KEYS_URL = "https://openrouter.ai/keys";

const STEPS = ["Welcome", "How it works", "AI features", "Mobile", "Tour"] as const;
const AI_STEP = 2;
const LAST_STEP = STEPS.length - 1;

/** `checking` until the credential store answers; `unavailable` outside the desktop app. */
type KeyStatus = "checking" | "absent" | "present" | "unavailable";

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === "string" && error ? error : "Something went wrong.";
}

function openExternal(url: string) {
  if (TAURI_RUNTIME) void openUrl(url).catch(() => {});
  else window.open(url, "_blank", "noopener,noreferrer");
}

function isTextEntry(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || target.matches("input, textarea, select"))
  );
}

function windowAction(action: "minimize" | "maximize" | "close") {
  if (!TAURI_RUNTIME) return;
  void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
    const win = getCurrentWindow();
    if (action === "minimize") return win.minimize();
    if (action === "maximize") return win.toggleMaximize();
    return win.close();
  }).catch(() => {});
}

/**
 * First-run welcome: a handful of panels, one idea each, ending with the
 * choice to start the interactive tour. It covers the whole window, so it
 * carries its own drag strip and window buttons in place of the title bar.
 */
export function Onboarding({ autoNameThreads, onAutoNameThreads, onFinish }: OnboardingProps) {
  const [step, setStep] = useState(0);
  const [direction, setDirection] = useState<1 | -1>(1);
  const [keyStatus, setKeyStatus] = useState<KeyStatus>(TAURI_RUNTIME ? "checking" : "unavailable");
  const [keyDraft, setKeyDraft] = useState("");
  const [channel, setChannel] = useState<Channel>("stable");

  const rootRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const finishedRef = useRef(false);
  const headingId = useId();

  const finish = useCallback((tour: boolean) => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    onFinish({ tour });
  }, [onFinish]);

  const goTo = useCallback((next: number) => {
    const target = Math.max(0, Math.min(LAST_STEP, next));
    setStep((current) => {
      if (target !== current) setDirection(target > current ? 1 : -1);
      return target;
    });
  }, []);

  // Ask the credential store whether a key exists, and follow later changes.
  useEffect(() => {
    if (!TAURI_RUNTIME) return;
    let disposed = false;
    const refresh = () => {
      openRouterKeyPresent()
        .then((present) => {
          if (!disposed) setKeyStatus(present ? "present" : "absent");
        })
        // The command can be missing in older or partial builds. Saving may
        // still work, so offer the field rather than locking it.
        .catch(() => {
          if (!disposed) setKeyStatus((current) => (current === "present" ? current : "absent"));
        });
    };
    refresh();
    const unsubscribe = subscribeOpenRouterKey(refresh);
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  // The companion download follows this build's update channel, like Settings.
  useEffect(() => {
    if (!TAURI_RUNTIME) return;
    let disposed = false;
    void import("@tauri-apps/api/app")
      .then(({ getVersion }) => getVersion())
      .then((version) => {
        if (!disposed) setChannel(channelOf(version));
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, []);

  // Move focus to each panel's heading so screen readers announce it and the
  // keyboard starts from the top of the new panel.
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, [step]);

  const next = useCallback(() => {
    if (step === LAST_STEP) finish(true);
    else goTo(step + 1);
  }, [finish, goTo, step]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || finishedRef.current) return;
      const root = rootRef.current;
      if (!root) return;
      const modified = event.ctrlKey || event.metaKey || event.altKey;

      if (event.key === "Tab") {
        // Keep focus inside the overlay; the app underneath is not usable yet.
        const focusable = [...root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
        )].filter((el) => el.offsetParent !== null);
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        const inside = active instanceof Node && root.contains(active);
        if (event.shiftKey && (!inside || active === first || active === headingRef.current)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (!inside || active === last)) {
          event.preventDefault();
          first.focus();
        }
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        // A half-typed key is cleared first, so Esc never throws it away by surprise.
        if (isTextEntry(event.target) && (event.target as HTMLInputElement).value) {
          setKeyDraft("");
          return;
        }
        finish(false);
        return;
      }

      if (modified || isTextEntry(event.target)) return;

      if (event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        if (step < LAST_STEP) goTo(step + 1);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        goTo(step - 1);
      } else if (event.key === "Enter") {
        // Focused buttons and links handle Enter themselves.
        if (event.target instanceof Element && event.target.closest("button, a")) return;
        event.preventDefault();
        event.stopPropagation();
        next();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [finish, goTo, next, step]);

  const nextLabel = step === AI_STEP && keyStatus !== "present" ? "Not now" : "Next";

  return (
    <div
      ref={rootRef}
      className="onboarding"
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
    >
      <header className="onboarding-bar" data-tauri-drag-region>
        <div className="onboarding-brand" data-tauri-drag-region>
          <img src={duck} alt="" />
          <span data-tauri-drag-region>Duckweed</span>
        </div>
        <div className="onboarding-bar-right">
          <button type="button" className="onboarding-skip" onClick={() => finish(false)}>
            Skip setup <kbd>Esc</kbd>
          </button>
          <span className="onboarding-bar-divider" aria-hidden="true" />
          <button type="button" className="win-btn" aria-label="Minimize" onClick={() => windowAction("minimize")}>
            <svg viewBox="0 0 12 12" aria-hidden="true"><line x1="2.5" y1="6" x2="9.5" y2="6" /></svg>
          </button>
          <button type="button" className="win-btn" aria-label="Maximize or restore" onClick={() => windowAction("maximize")}>
            <svg viewBox="0 0 12 12" aria-hidden="true"><rect x="2.25" y="2.25" width="7.5" height="7.5" rx="1.2" /></svg>
          </button>
          <button type="button" className="win-btn win-close" aria-label="Close" onClick={() => windowAction("close")}>
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <line x1="3" y1="3" x2="9" y2="9" />
              <line x1="9" y1="3" x2="3" y2="9" />
            </svg>
          </button>
        </div>
      </header>

      <div className="onboarding-body">
        <div className="onboarding-pond" aria-hidden="true">
          <PaneDuck />
        </div>
        <section
          key={step}
          className={`onboarding-panel ${direction > 0 ? "is-forward" : "is-backward"}`}
          aria-roledescription="step"
          aria-label={`Step ${step + 1} of ${STEPS.length}: ${STEPS[step]}`}
        >
          {step === 0 && <WelcomePanel headingId={headingId} headingRef={headingRef} />}
          {step === 1 && <ModelPanel headingId={headingId} headingRef={headingRef} />}
          {step === 2 && (
            <AiPanel
              headingId={headingId}
              headingRef={headingRef}
              keyStatus={keyStatus}
              keyDraft={keyDraft}
              onKeyDraft={setKeyDraft}
              onKeySaved={() => {
                setKeyStatus("present");
                setKeyDraft("");
                onAutoNameThreads(true);
              }}
              onReplaceKey={() => setKeyStatus("absent")}
              autoNameThreads={autoNameThreads}
              onAutoNameThreads={onAutoNameThreads}
            />
          )}
          {step === 3 && <MobilePanel headingId={headingId} headingRef={headingRef} channel={channel} />}
          {step === 4 && (
            <TourPanel
              headingId={headingId}
              headingRef={headingRef}
              onTour={() => finish(true)}
              onDone={() => finish(false)}
            />
          )}
        </section>
      </div>

      <footer className="onboarding-foot">
        <ol className="onboarding-steps" aria-label="Setup steps">
          {STEPS.map((label, index) => (
            <li key={label}>
              <button
                type="button"
                className={index === step ? "is-current" : index < step ? "is-done" : ""}
                aria-label={`Step ${index + 1} of ${STEPS.length}: ${label}`}
                aria-current={index === step ? "step" : undefined}
                onClick={() => goTo(index)}
              >
                <span />
              </button>
            </li>
          ))}
        </ol>
        <span className="onboarding-step-count" aria-hidden="true">
          {String(step + 1).padStart(2, "0")} / {String(STEPS.length).padStart(2, "0")}
        </span>
        <div className="onboarding-nav">
          {step > 0 && (
            <button type="button" className="onboarding-btn" onClick={() => goTo(step - 1)}>
              Back
            </button>
          )}
          {step < LAST_STEP && (
            <button
              type="button"
              className={`onboarding-btn ${nextLabel === "Next" ? "is-primary" : ""}`}
              onClick={next}
            >
              {nextLabel}
            </button>
          )}
        </div>
      </footer>
    </div>
  );
}

interface PanelProps {
  headingId: string;
  headingRef: RefObject<HTMLHeadingElement>;
}

function PanelHead({ headingId, headingRef, kicker, title, children }: PanelProps & {
  kicker: string;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="onboarding-head">
      <span className="onboarding-kicker">{kicker}</span>
      <h1 id={headingId} ref={headingRef} tabIndex={-1}>{title}</h1>
      {children && <p className="onboarding-lead">{children}</p>}
    </div>
  );
}

function WelcomePanel(props: PanelProps) {
  return (
    <>
      <PanelHead {...props} kicker="Welcome" title="Welcome to Duckweed">
        Your terminals and coding agents in one window.
      </PanelHead>
    </>
  );
}

const AGENT_SAMPLES: readonly AgentId[] = ["claude", "codex", "antigravity"];

function ModelPanel(props: PanelProps) {
  return (
    <>
      <PanelHead {...props} kicker="How it works" title="Projects, threads, agents" />
      <div className="onboarding-model">
        <div className="onboarding-model-card">
          <span className="onboarding-model-icon"><ThreadIcon name="folder" /></span>
          <strong>Projects</strong>
          <p>A folder on your disk.</p>
        </div>
        <div className="onboarding-model-card">
          <span className="onboarding-model-icon"><ThreadIcon name="threads" /></span>
          <strong>Threads</strong>
          <p>A conversation or a terminal.</p>
        </div>
        <div className="onboarding-model-card">
          <span className="onboarding-model-icon is-agents">
            {AGENT_SAMPLES.map((agent) => <AgentProviderIcon key={agent} agent={agent} />)}
          </span>
          <strong>Agents</strong>
          <p>Your coding CLIs.</p>
        </div>
      </div>
    </>
  );
}

function AiPanel({
  keyStatus,
  keyDraft,
  onKeyDraft,
  onKeySaved,
  onReplaceKey,
  autoNameThreads,
  onAutoNameThreads,
  ...props
}: PanelProps & {
  keyStatus: KeyStatus;
  keyDraft: string;
  onKeyDraft: (value: string) => void;
  onKeySaved: () => void;
  onReplaceKey: () => void;
  autoNameThreads: boolean;
  onAutoNameThreads: (enabled: boolean) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const switchRef = useRef<HTMLButtonElement>(null);
  const fieldId = useId();
  const hasKey = keyStatus === "present";
  const unavailable = keyStatus === "unavailable";

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const key = keyDraft.trim();
    if (!key || saving) return;
    setSaving(true);
    setError(null);
    try {
      await setOpenRouterKey(key);
      onKeySaved();
      // The form unmounts; land on the switch that was just turned on.
      requestAnimationFrame(() => switchRef.current?.focus());
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <PanelHead {...props} kicker="Optional" title="Connect OpenRouter">
        An API key unlocks AI features. You can add it later in Settings.
      </PanelHead>

      <div className="onboarding-card">
        {hasKey ? (
          <div className="onboarding-key-saved" role="status">
            <span className="onboarding-check" aria-hidden="true">
              <svg viewBox="0 0 12 12"><path d="M2.5 6.3 5 8.6l4.5-5" /></svg>
            </span>
            <span className="onboarding-key-copy">
              <strong>OpenRouter key saved</strong>
            </span>
            <button
              type="button"
              className="settings-inline-button"
              onClick={() => {
                onReplaceKey();
                requestAnimationFrame(() => inputRef.current?.focus());
              }}
            >
              Replace
            </button>
          </div>
        ) : (
          <form className="onboarding-key-form" onSubmit={(event) => void save(event)}>
            <label htmlFor={fieldId} className="onboarding-visually-hidden">OpenRouter API key</label>
            <div className="onboarding-key-row">
              <input
                ref={inputRef}
                id={fieldId}
                type="password"
                value={keyDraft}
                placeholder={unavailable ? "Available in the desktop app" : "sk-or-..."}
                autoComplete="off"
                spellCheck={false}
                disabled={unavailable || saving}
                onChange={(event) => onKeyDraft(event.target.value)}
                aria-describedby={`${fieldId}-hint`}
              />
              <button
                type="submit"
                className="onboarding-btn is-primary"
                disabled={unavailable || saving || keyDraft.trim() === ""}
              >
                {saving ? "Saving..." : "Save key"}
              </button>
            </div>
            <span id={`${fieldId}-hint`} className={`onboarding-key-hint ${error ? "is-error" : ""}`} role={error ? "alert" : undefined}>
              {error
                ? error
                : unavailable
                  ? "Key storage is not available in this window."
                  : "Stored in your system credential store."}
            </span>
            <button type="button" className="onboarding-link" onClick={() => openExternal(OPENROUTER_KEYS_URL)}>
              Get a key
              <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.5h5v5 M9.5 2.5 3 9" /></svg>
            </button>
          </form>
        )}

        <div className="onboarding-features">
          <button
            ref={switchRef}
            type="button"
            role="switch"
            aria-checked={hasKey && autoNameThreads}
            disabled={!hasKey}
            className="onboarding-feature is-toggle"
            onClick={() => onAutoNameThreads(!autoNameThreads)}
          >
            <span className="onboarding-feature-copy">
              <strong>Name threads automatically</strong>
              <span>Sends the start of each first message to OpenRouter. Charges may apply.</span>
            </span>
            <SettingsToggle enabled={hasKey && autoNameThreads} />
          </button>
        </div>
      </div>
    </>
  );
}

function MobilePanel({ channel, ...props }: PanelProps & { channel: Channel }) {
  const download = companionApkUrl(channel);
  const [qr, setQr] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    setQr(null);
    void QRCode.toDataURL(download, {
      width: 260,
      margin: 2,
      color: { dark: "#151b16", light: "#ffffff" },
      errorCorrectionLevel: "M",
    })
      .then((url) => {
        if (!disposed) setQr(url);
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [download]);

  const build = channel === "testing" ? "beta" : "stable";

  return (
    <>
      <PanelHead {...props} kicker="Android app" title="Duckweed on your phone">
        Get notified when an agent finishes.
      </PanelHead>

      <div className="onboarding-card onboarding-mobile">
        <div className="onboarding-qr">
          {qr ? <img src={qr} alt={`QR code for the latest ${build} Android APK`} /> : <span aria-hidden="true" />}
        </div>
        <div className="onboarding-mobile-copy">
          <strong>Scan to download</strong>
          <span>Then pair it in Settings &gt; Agents.</span>
          <button type="button" className="settings-inline-button" onClick={() => openExternal(download)}>
            Open download
          </button>
        </div>
      </div>
    </>
  );
}

function TourPanel({ onTour, onDone, ...props }: PanelProps & { onTour: () => void; onDone: () => void }) {
  return (
    <>
      <PanelHead {...props} kicker="All set" title="Take a quick tour?" />
      <div className="onboarding-choices">
        <button type="button" className="onboarding-btn is-primary is-large" onClick={onTour}>
          Start the tour
        </button>
        <button type="button" className="onboarding-btn is-large" onClick={onDone}>
          Skip the tour
        </button>
      </div>
    </>
  );
}
