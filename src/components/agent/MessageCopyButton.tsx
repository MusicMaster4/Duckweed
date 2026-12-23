import { useEffect, useState } from "react";

import { writeClipboardText } from "../../lib/clipboard";
import { PANEL_ICONS } from "../../lib/icons";
import "./MessageCopyButton.css";

interface MessageCopyButtonProps {
  text: string;
}

export function MessageCopyButton({ text }: MessageCopyButtonProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timeout = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timeout);
  }, [copied]);

  const copy = async () => {
    if (await writeClipboardText(text)) {
      setCopied(true);
    } else {
      setCopied(false);
    }
  };

  return (
    <div className="agent-message-actions">
      <button
        type="button"
        className={`agent-message-copy${copied ? " is-copied" : ""}`}
        aria-label={copied ? "Message copied" : "Copy message"}
        title={copied ? "Copied" : "Copy message"}
        onClick={() => void copy()}
      >
        {copied ? (
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.5 8.5l3 3 6-6.5" />
          </svg>
        ) : (
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d={PANEL_ICONS.copy} />
          </svg>
        )}
      </button>
    </div>
  );
}
