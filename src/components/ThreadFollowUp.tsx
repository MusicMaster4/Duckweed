import { useEffect, useRef, useState } from "react";
import { FOLLOW_UPS, type Thread } from "../lib/threads";
import { REPEAT_MINUTES, type TimedSend } from "../lib/scheduledSend";
import { AgentProviderIcon } from "./agent/AgentProviderIcon";
import { ThreadIcon } from "./ThreadIcon";
import { useBackdropDismiss } from "../lib/dialogBackdrop";

interface Props {
  projectName: (path: string) => string;
  threads: Thread[];
  active: string | null;
  schedule: (term: string, message: TimedSend) => boolean;
  onClose: () => void;
}

export function canFollowUp(row: Thread) {
  return !!row.sessionId && !!row.agent && (row.status === "working" || row.status === "idle");
}

export function ThreadFollowUp({ threads, projectName, active, schedule, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  // Freeze identities while choosing recipients. A resumed or newly opened
  // conversation must never inherit another conversation's check mark.
  const [targets] = useState(() => threads.filter(canFollowUp));
  const [selected, setSelected] = useState(() => new Set(targets.filter(t => t.term === active).map(t => t.term)));
  const [message, setMessage] = useState("");
  const [delay, setDelay] = useState(0);
  const [minutes, setMinutes] = useState(0);
  const [count, setCount] = useState(3);
  const [error, setError] = useState("");
  const backdrop = useBackdropDismiss(onClose);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector("textarea")?.focus();
    return () => el.close();
  }, []);
  const remaining = minutes ? count : 1;
  const valid = message.trim() && selected.size > 0 && Number.isInteger(remaining) && remaining >= 1 && remaining <= 24;
  function submit() {
    if (!valid) return;
    const at = Date.now() + (delay ? delay * 60_000 : 1000);
    const failed = new Set<string>();
    for (const { term, sessionId, agent } of targets) {
      if (!selected.has(term)) continue;
      if (!sessionId || !agent || !schedule(term, {
        at, text: message.trim(), repeat: { minutes: minutes || 60, remaining, agent, sessionId },
      })) failed.add(term);
    }
    if (failed.size === 0) { onClose(); return; }
    setSelected(failed);
    setError("Some threads changed. Only unscheduled threads remain selected.");
  }

  return (
    <dialog className="thread-dialog" ref={dialog} aria-labelledby="followup-heading"
      onCancel={e => { e.preventDefault(); onClose(); }} {...backdrop}>
      <div className="thread-dialog-head">
        <h2 id="followup-heading">Follow up across threads</h2>
        <button className="thread-btn" aria-label="Close" onClick={onClose}><ThreadIcon name="close" /></button>
      </div>
      <div className="thread-fields">
        <div className="thread-recipients">
          {targets.map(row => (
            <label key={row.term} title={row.project}>
              <input type="checkbox" checked={selected.has(row.term)}
                onChange={() => setSelected(prev => {
                  const next = new Set(prev);
                  if (next.has(row.term)) next.delete(row.term); else next.add(row.term);
                  return next;
                })} />
              {row.agent && <AgentProviderIcon agent={row.agent} program={row.program} />}
              <span>{row.title}</span><small>{row.project && projectName(row.project)}</small>
            </label>
          ))}
        </div>
        <div className="thread-goals">
          {Object.entries(FOLLOW_UPS).map(([name, text]) =>
            <button key={name} aria-pressed={message === text} onClick={() => setMessage(text)}>{name}</button>)}
        </div>
        <textarea rows={4} value={message} placeholder="Message for selected threads" aria-label="Follow-up message"
          onChange={e => setMessage(e.target.value)} />
        <div className="thread-repeat">
          <label>First send
            <select value={delay} onChange={e => setDelay(Number(e.target.value))}>
              <option value={0}>When idle</option>
              {REPEAT_MINUTES.map(n => <option value={n} key={n}>In {n < 60 ? n + " min" : n / 60 + " h"}</option>)}
            </select>
          </label>
          <label>Repeat
            <select value={minutes} onChange={e => setMinutes(Number(e.target.value))}>
              <option value={0}>Once</option>
              {REPEAT_MINUTES.map(n => <option value={n} key={n}>Every {n < 60 ? n + " min" : n / 60 + " h"}</option>)}
            </select>
          </label>
          {!!minutes && <label>Sends per thread
            <input type="number" min={1} max={24} value={count || ""} onChange={e => setCount(Number(e.target.value))} />
          </label>}
        </div>
        <p>Each thread waits until idle. Drafts stay in place. Keep Duckweed open.</p>
        {error && <div role="alert">{error}</div>}
        <div className="thread-dialog-actions">
          <span />
          <button className="primary" disabled={!valid} onClick={submit}>
            Schedule for {selected.size} {selected.size === 1 ? "thread" : "threads"}
          </button>
        </div>
      </div>
    </dialog>
  );
}
