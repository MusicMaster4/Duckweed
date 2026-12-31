import { useEffect, useRef, useState } from "react";
import type { AgentId } from "../lib/agents/types";
import { timeAgo } from "../lib/agents/history";
import { AgentProviderIcon } from "./agent/AgentProviderIcon";
import "./InterruptedThreads.css";

export interface InterruptedThread {
  term: string;
  title: string;
  project: string;
  color?: string;
  agent: AgentId;
  program?: string;
  /** Last activity before the exit. */
  at: number;
}

interface Props {
  threads: readonly InterruptedThread[];
  onContinue: (terms: string[]) => void;
  onClose: () => void;
  /** Turn this dialog off for good. The threads still go to the Inbox. */
  onNeverAsk: () => void;
}

/** Shown once after an unexpected exit that cut threads short. */
export function InterruptedThreadsDialog({ threads, onContinue, onClose, onNeverAsk }: Props) {
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(() => new Set());
  const [neverAsk, setNeverAsk] = useState(false);
  const primary = useRef<HTMLButtonElement>(null);
  const chosen = threads.filter(thread => !skipped.has(thread.term)).map(thread => thread.term);
  const one = threads.length === 1;

  const finish = (terms: string[]) => {
    if (neverAsk) onNeverAsk();
    if (terms.length) onContinue(terms);
    onClose();
  };
  const latest = useRef(finish);
  latest.current = finish;

  useEffect(() => {
    primary.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      latest.current([]);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  return (
    <div className="confirm-backdrop" role="presentation">
      <div className="confirm-dialog interrupted-dialog" role="dialog" aria-modal="true"
        aria-labelledby="interrupted-title" aria-describedby="interrupted-body">
        <h2 id="interrupted-title" className="confirm-title">Pick up where you left off?</h2>
        <p id="interrupted-body" className="confirm-message">
          Duckweed closed unexpectedly while {one ? "this thread was" : `these ${threads.length} threads were`} still
          working.
        </p>
        <ul className="interrupted-list">
          {threads.map(thread => (
            <li key={thread.term}>
              <label>
                {!one && <input type="checkbox" checked={!skipped.has(thread.term)} onChange={() => setSkipped(prev => {
                  const next = new Set(prev);
                  if (!next.delete(thread.term)) next.add(thread.term);
                  return next;
                })} />}
                <AgentProviderIcon agent={thread.agent} program={thread.program} />
                <span className="interrupted-copy">
                  <strong title={thread.title}>{thread.title}</strong>
                  <small>
                    {thread.project && <b style={{ color: thread.color }}>{thread.project}</b>}
                    <span>Active {timeAgo(thread.at)}</span>
                  </small>
                </span>
              </label>
            </li>
          ))}
        </ul>
        <div className="confirm-actions">
          <button ref={primary} type="button" className="confirm-btn is-primary" disabled={!chosen.length}
            onClick={() => finish(chosen)}>
            {one ? "Continue thread" : chosen.length === threads.length ? `Continue ${threads.length} threads`
              : `Continue ${chosen.length} of ${threads.length}`}
          </button>
          <button type="button" className="confirm-btn" onClick={() => finish([])}>Not now</button>
        </div>
        <label className="confirm-dont-show interrupted-never">
          <input type="checkbox" checked={neverAsk} onChange={event => setNeverAsk(event.target.checked)} />
          <span>Don&apos;t ask again, just keep them in the Inbox</span>
        </label>
      </div>
    </div>
  );
}
