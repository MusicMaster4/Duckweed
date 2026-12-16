import { useEffect, useState } from "react";
import { completionTargets, type AgentTarget, type ScheduledSend } from "../lib/scheduledSend";
import { SettingsToggle } from "./SettingsToggle";

interface Props {
  targets: readonly AgentTarget[];
  scheduled: ScheduledSend | null;
  onHover: (termId: string | null) => void;
  onSchedule: (targets: AgentTarget[]) => boolean;
}

export function CompletionSchedule({ targets, scheduled, onHover, onSchedule }: Props) {
  const pending = scheduled && !scheduled.triggered ? completionTargets(scheduled) : [];
  const [multiple, setMultiple] = useState(pending.length > 1);
  const [checked, setChecked] = useState(() => pending.map(target => target.targetTermId));
  const [error, setError] = useState(false);
  const selection = targets.filter(target => checked.includes(target.termId));

  // A finished agent must not be silently reselected if it starts another turn.
  useEffect(() => {
    setChecked(ids => {
      const active = ids.filter(id => targets.some(target => target.termId === id));
      return active.length === ids.length ? ids : active;
    });
  }, [targets]);
  useEffect(() => () => onHover(null), [onHover]);

  const submit = (agents: AgentTarget[]) => {
    if (!onSchedule(agents)) setError(true);
  };

  return (
    <>
      <h3 className="pane-tools-heading">Send on agent completion</h3>
      <button type="button" role="switch" aria-checked={multiple} className="menu-item pane-tools-multiple"
        onClick={() => { setMultiple(!multiple); setError(false); }}>
        Wait for multiple
        <SettingsToggle enabled={multiple} />
      </button>
      <div className="menu-hint pane-tools-description">
        {multiple ? "Send the draft when all selected agents finish." : "Send the draft when the selected agent finishes."}
      </div>
      <div className="pane-tools-targets">
        {targets.length === 0 && <div className="menu-empty">No other agents are working.</div>}
        {targets.map(target => {
          const selected = multiple ? checked.includes(target.termId)
            : pending.some(item => item.targetTermId === target.termId);
          const row = {
            className: `menu-item pane-tools-target${selected ? " is-current" : ""}`,
            title: target.detail,
            onPointerEnter: () => onHover(target.termId),
            onPointerLeave: () => onHover(null),
            onFocus: () => onHover(target.termId),
            onBlur: () => onHover(null),
          };
          const content = (
            <span className="pane-tools-target-text">
              <span>{target.label}</span>
              <span className="menu-hint">{target.detail}</span>
            </span>
          );
          return multiple ? (
            <label key={target.termId} {...row}>
              {content}
              <input type="checkbox" checked={selected} onChange={() => {
                setError(false);
                setChecked(ids => selected ? ids.filter(id => id !== target.termId) : [...ids, target.termId]);
              }} />
            </label>
          ) : (
            <button key={target.termId} type="button" {...row} aria-current={selected} onClick={() => submit([target])}>
              {content}
            </button>
          );
        })}
      </div>
      {error && <div role="alert" className="pane-tools-form-error">Could not schedule. Check that the threads are still active.</div>}
      {multiple && targets.length > 0 && (
        <div className="pane-tools-confirm">
          <span aria-live="polite">{selection.length} selected</span>
          <button type="button" className="pane-tools-submit" disabled={!selection.length} onClick={() => submit(selection)}>
            Schedule send
          </button>
        </div>
      )}
    </>
  );
}
