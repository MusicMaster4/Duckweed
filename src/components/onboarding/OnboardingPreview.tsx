import { useState } from "react";

import { Onboarding } from "./Onboarding";

/**
 * Development-only harness for `?onboarding-preview`. Runs in a plain browser,
 * where the key store is unavailable, and offers a restart after finishing.
 */
export function OnboardingPreview() {
  const [autoNameThreads, setAutoNameThreads] = useState(false);
  const [result, setResult] = useState<{ tour: boolean } | null>(null);
  const [run, setRun] = useState(0);

  if (result) {
    return (
      <div style={{ display: "grid", placeItems: "center", height: "100%", gap: 12, alignContent: "center" }}>
        <p style={{ margin: 0, color: "var(--text-dim)" }}>
          Finished with tour: {String(result.tour)}. Name threads automatically: {String(autoNameThreads)}.
        </p>
        <button
          type="button"
          className="onboarding-btn is-primary"
          onClick={() => {
            setResult(null);
            setRun((value) => value + 1);
          }}
        >
          Show again
        </button>
      </div>
    );
  }

  return (
    <Onboarding
      key={run}
      autoNameThreads={autoNameThreads}
      onAutoNameThreads={setAutoNameThreads}
      onFinish={setResult}
    />
  );
}
