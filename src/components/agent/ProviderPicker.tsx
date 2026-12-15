import { useRef, useState } from "react";

import { AGENTS, AGENT_IDS } from "../../lib/agents/catalog";
import type { AgentId } from "../../lib/agents/types";
import * as bus from "../../lib/bus";
import { ThreadIcon } from "../ThreadIcon";
import { AgentProviderIcon } from "./AgentProviderIcon";
import "./ProviderPicker.css";

const favorites: AgentId[] = ["claude", "codex", "antigravity"];
const providers = [...favorites, ...AGENT_IDS.filter(id => !favorites.includes(id))];

interface ChoicesProps {
  termId: string;
  current?: AgentId;
  onClose: () => void;
}

/** Shared by the terminal and the agent's model menu. */
export function ProviderChoices({ termId, current, onClose }: ChoicesProps) {
  return (
    <div className="provider-choices" role="group" aria-label="Agent"
      onKeyDown={event => {
        // Enter activates the focused provider, never the highlighted model below.
        if (event.key === "Enter") event.stopPropagation();
        if (!event.key.startsWith("Arrow")) return;
        event.preventDefault();
        event.stopPropagation();
        const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
        const columns = buttons[0]?.offsetTop === buttons[1]?.offsetTop ? 2 : 1;
        const step = event.key === "ArrowUp" ? -columns : event.key === "ArrowDown" ? columns
          : event.key === "ArrowLeft" ? -1 : 1;
        const i = buttons.indexOf(event.target as HTMLButtonElement);
        buttons[(i + step + buttons.length) % buttons.length]?.focus();
      }}>
      {providers.map((id, index) => (
        <button key={id} type="button" autoFocus={!current && index === 0}
          aria-pressed={id === current}
          title={current && id !== current ? "Continue with " + AGENTS[id].label : AGENTS[id].label}
          onClick={() => {
            onClose();
            if (id !== current) bus.emit("thread:provider", { termId, agent: id });
          }}>
          <AgentProviderIcon agent={id} />
          <span>{AGENTS[id].label}</span>
        </button>
      ))}
    </div>
  );
}

/** A plain shell can become an agent thread without a separate launch dialog. */
export function ProviderPicker({ termId }: { termId: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  return (
    <div className="provider-picker"
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={event => {
        if (!open || event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}>
      <button type="button" ref={trigger} className={"agent-control-chip" + (open ? " is-open" : "")}
        title={open ? undefined : "Choose an agent"} aria-label="Terminal, choose an agent"
        aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <ThreadIcon name="terminal" />
        <span className="agent-control-chip-label">Terminal</span>
        <ThreadIcon name="chevron" />
      </button>
      {open && (
        <div className="agent-control-menu provider-menu" role="dialog" aria-label="Choose an agent">
          <ProviderChoices termId={termId} onClose={close} />
        </div>
      )}
    </div>
  );
}
