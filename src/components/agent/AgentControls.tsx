import { useEffect, useMemo, useRef, useState } from "react";

import {
  accessChoicesFor,
  shortModelLabel,
  type AgentModelChoice,
  type AgentSessionState,
} from "../../lib/agents/types";
import { agentModelMenu, agentModes } from "../../lib/agentModelMenu";
import { AgentProviderIcon } from "./AgentProviderIcon";
import { ProviderChoices } from "./ProviderPicker";

interface Props {
  session: AgentSessionState;
  /** Apply a picker choice without exposing its internal slash syntax as chat. */
  onSelect: (kind: "model" | "effort" | "access", value: string) => void;
  onMode?: (kind: "fast" | "persistent", enabled: boolean) => void;
  onRefreshModels?: () => void;
  allowProviderChange?: boolean;
  /**
   * Where the menus open relative to the triggers.
   * Composer footer (T3-style) opens upward; header opens downward.
   */
  placement?: "composer" | "header";
}

type MenuKind = "model" | "effort" | "access" | null;

type MenuItem = {
  id: string;
  label: string;
  detail: string | null;
  current: boolean;
};

/** Show a filter field once the list is longer than a glanceable menu. */
const SEARCH_THRESHOLD = 8;

/**
 * Provider changes continue the conversation via the owning thread.
 * Model, effort and access changes stay on the current adapter.
 */
export function AgentControls({
  session,
  onSelect,
  onMode,
  onRefreshModels,
  allowProviderChange = false,
  placement = "composer",
}: Props) {
  const [menu, setMenu] = useState<MenuKind>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const models = session.models;
  const { model: selectedModel, effort: selectedEffort, efforts, choice, persistent } = agentModelMenu(session);
  const modes = agentModes(session);
  const accessChoices = useMemo(() => accessChoicesFor(session.agent), [session.agent]);
  const canPickModel = models.length > 0;
  const canPickEffort = efforts.length > 0;
  const canPickAccess = accessChoices.length > 0;
  const ended = session.status === "exited" || session.status === "error";
  const showSearch = menu === "model" && (models.length > SEARCH_THRESHOLD || !!query);
  const withProviders = menu === "model" && allowProviderChange;
  const optionsRef = useRef<HTMLDivElement>(null);

  const allItems: MenuItem[] = useMemo(() => {
    if (menu === "model") {
      const currentId = choice?.id;
      return models.map((model) => {
        const label = model.label || shortModelLabel(model.id);
        const detail = model.resolvedModel ?? model.id;
        return {
          id: model.id,
          label,
          detail: detail.toLowerCase() === label.toLowerCase() ? null : detail,
          current: currentId === model.id,
        };
      });
    }
    if (menu === "effort") {
      return efforts.map((effort) => ({
        id: effort,
        label: formatEffortLabel(effort),
        detail: null,
        current: selectedEffort === effort,
      }));
    }
    if (menu === "access") {
      const current = session.accessMode ?? "default";
      return accessChoices.map((choice) => ({
        id: choice.id,
        label: choice.label,
        detail: choice.description,
        current: current === choice.id,
      }));
    }
    return [];
  }, [
    menu,
    models,
    efforts,
    accessChoices,
    choice,
    selectedEffort,
    session.accessMode,
  ]);

  const items = useMemo(() => {
    if (!query.trim() || menu !== "model") return allItems;
    const q = query.trim().toLowerCase();
    return allItems.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q) ||
        (item.detail?.toLowerCase().includes(q) ?? false),
    );
  }, [allItems, query, menu]);

  // A background refresh may reorder choices while the user navigates.
  // A removed highlight must never select a different model on Enter.
  const highlighted = highlightedId !== null
    ? items.findIndex(item => item.id === highlightedId)
    : query ? 0 : Math.max(0, items.findIndex(item => item.current));

  useEffect(() => {
    setQuery("");
    setHighlightedId(null);
    if (menu !== "model" || !searchRef.current) return;
    const frame = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [menu]);

  useEffect(() => {
    if (menu === "effort" && !canPickEffort) setMenu(null);
  }, [menu, canPickEffort]);

  useEffect(() => {
    if (!menu || highlighted < 0) return;
    optionsRef.current?.children[highlighted]?.scrollIntoView({ block: "nearest" });
  }, [highlighted, menu, query]);

  useEffect(() => {
    if (!menu) return;
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setMenu(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        rootRef.current?.querySelector<HTMLButtonElement>(".agent-control-chip.is-open")?.focus();
        setMenu(null);
      }
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  if (
    !allowProviderChange &&
    !canPickModel &&
    !canPickEffort &&
    !canPickAccess &&
    !(onMode && modes.fast !== null) &&
    !session.model &&
    !session.effort
  ) {
    return null;
  }

  const pick = (kind: "model" | "effort" | "access", id: string) => {
    setMenu(null);
    setQuery("");
    onSelect(kind, id);
  };

  const onMenuKeyDown = (event: React.KeyboardEvent) => {
    if (!menu || items.length === 0) return;
    if ((event.target as Element).closest(".agent-control-chip:not(.is-open)")) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const index = highlighted < 0 ? (step > 0 ? 0 : items.length - 1)
        : (highlighted + step + items.length) % items.length;
      setHighlightedId(items[index].id);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const item = items[highlighted];
      if (item) pick(menu, item.id);
    }
  };

  const retired = session.nextModel && models.length && !models.some(model => model.id === session.nextModel);
  const modelLabel = retired ? "Choose model" : selectedModel
    ? displayModelLabel(selectedModel, choice)
    : allowProviderChange
      ? session.label
      : canPickModel
        ? "Model"
        : null;
  const modelWithoutEffort = choice?.efforts.length === 0;
  const effortLabel = persistent ? "Persistent" : modelWithoutEffort ? null : selectedEffort
    ? formatEffortLabel(selectedEffort)
    : canPickEffort
      ? "Effort"
      : null;
  const accessMode = session.accessMode ?? "default";
  const accessLabel =
    accessChoices.find((choice) => choice.id === accessMode)?.label ?? "Agent default";

  const menuTitle =
    menu === "model"
      ? "Model"
      : menu === "effort"
        ? "Reasoning effort"
        : menu === "access"
          ? "Access"
          : "";

  return (
    <div
      className={`agent-controls is-${placement}`}
      ref={rootRef}
      onKeyDown={onMenuKeyDown}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setMenu(null);
      }}
    >
      {modelLabel && (
        <ControlTrigger
          kind="model"
          label={modelLabel}
          title={
            retired ? "The selected model is no longer available. Choose a replacement." : session.nextModel
              ? `Model for next message: ${session.nextModel}`
              : session.model
                ? `Model: ${session.model}`
                : "Choose a model"
          }
          open={menu === "model"}
          provider={allowProviderChange ? session : undefined}
          interactive={(allowProviderChange || canPickModel) && !ended}
          pending={Boolean(session.nextModel)}
          onToggle={() => {
            if (menu !== "model") onRefreshModels?.();
            setMenu((current) => (current === "model" ? null : "model"));
          }}
        />
      )}
      {effortLabel && (
        <ControlTrigger
          kind="effort"
          label={effortLabel}
          title={
            persistent ? "Reasoning effort is fixed in Persistent mode." : session.nextEffort
              ? `Reasoning for next message: ${session.nextEffort}`
              : selectedEffort
                ? `Effort: ${selectedEffort}`
                : "Choose reasoning effort"
          }
          open={menu === "effort"}
          interactive={canPickEffort && !ended}
          pending={Boolean(session.nextEffort)}
          onToggle={() => {
            if (menu !== "effort") onRefreshModels?.();
            setMenu(current => current === "effort" ? null : "effort");
          }}
        />
      )}
      {onMode && (["fast", "persistent"] as const).map(kind => {
        const enabled = modes[kind];
        if (enabled === null) return null;
        const fast = kind === "fast";
        const label = fast ? "Fast Mode" : "Persistent mode";
        const cooldown = fast && session.fastMode === "cooldown";
        const title = fast && session.fastModePending ? "Updating Fast Mode..."
          : fast && session.status === "working" ? "Change Fast Mode after this turn"
          : cooldown ? "Fast Mode is cooling down. Turn off Fast Mode"
          : enabled && !fast && modes.previous ? `Turn off Persistent and restore ${formatEffortLabel(modes.previous)} effort`
          : `Turn ${enabled ? "off" : "on"} ${label}`;
        return (
          <button
            key={kind}
            type="button"
            className={`agent-control-chip agent-mode is-${kind}${cooldown ? " is-cooling" : ""}`}
            aria-label={label}
            aria-pressed={enabled}
            title={title}
            disabled={fast ? modes.fastDisabled : modes.persistentDisabled}
            onMouseDown={event => event.preventDefault()}
            onClick={() => { setMenu(null); onMode(kind, !enabled); }}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
              strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              {fast ? <path d="M14 2 4 14h7l-1 8 10-12h-7z" fill={enabled ? "currentColor" : "none"} />
                : <path d="M12 12C9 8 8 7 6 7a5 5 0 0 0 0 10c4 0 8-10 12-10a5 5 0 0 1 0 10c-2 0-3-1-6-5Z" />}
            </svg>
          </button>
        );
      })}
      {canPickAccess && (
        <ControlTrigger
          kind="access"
          label={accessLabel}
          compactAccess={accessMode === "default"}
          title={
            session.status === "starting"
              ? `Starting ${session.label}...`
              : accessMode === "default"
                ? "Access: inherit the agent's own configuration"
                : `Access: ${accessLabel}`
          }
          open={menu === "access"}
          interactive={!ended && session.status !== "starting"}
          pending={false}
          onToggle={() => setMenu((current) => (current === "access" ? null : "access"))}
        />
      )}
      {menu && (
        <div className={"agent-control-menu" + (withProviders ? " provider-menu" : "")}
          role={withProviders ? "dialog" : undefined}
          aria-label={withProviders ? "Agent and model" : undefined}>
          {withProviders && (
            <ProviderChoices termId={session.termId} current={session.agent} onClose={() => setMenu(null)} />
          )}
          {showSearch && (
            <div className="agent-control-search">
              <input
                ref={searchRef}
                type="text"
                value={query}
                spellCheck={false}
                placeholder="Search models…"
                aria-label="Search models"
                onChange={(event) => {
                  setQuery(event.target.value);
                  setHighlightedId(null);
                }}
              />
            </div>
          )}
          {(!withProviders || canPickModel) && (
            <div className="agent-control-options" ref={optionsRef} role="listbox" aria-label={menuTitle}>
              {items.length === 0 ? (
                <div className="agent-control-empty">No matches</div>
              ) : (
                items.map((item, index) => (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={item.current}
                    tabIndex={-1}
                    className={[
                      index === highlighted ? "is-active" : "",
                      item.current ? "is-current" : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    onMouseEnter={() => setHighlightedId(item.id)}
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => pick(menu, item.id)}
                  >
                    <span className="agent-control-option-main">
                      <span className="agent-control-option-label">{item.label}</span>
                      {item.detail && (
                        <span className="agent-control-option-detail">{item.detail}</span>
                      )}
                    </span>
                    {item.current && (
                      <span className="agent-control-option-check" aria-hidden="true">
                        ✓
                      </span>
                    )}
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ControlTrigger({
  kind,
  compactAccess,
  provider,
  label,
  title,
  open,
  interactive,
  pending,
  onToggle,
}: {
  kind: "model" | "effort" | "access";
  compactAccess?: boolean;
  provider?: AgentSessionState;
  label: string;
  title: string;
  open: boolean;
  interactive: boolean;
  pending: boolean;
  onToggle: () => void;
}) {
  if (!interactive) {
    return (
      <span className={`agent-control-chip is-${kind} is-static`} title={title}>
        {label}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`agent-control-chip is-${kind}${open ? " is-open" : ""}`}
      title={open ? undefined : provider ? provider.label + " · " + title : title}
      aria-label={provider
        ? (provider.label === label ? label : provider.label + ", " + label) + ", choose an agent or model"
        : undefined}
      aria-haspopup={provider ? "dialog" : "listbox"}
      aria-expanded={open}
      onClick={onToggle}
    >
      {provider && <AgentProviderIcon agent={provider.agent} program={provider.program} />}
      {compactAccess && (
        <svg className="agent-access-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none"
          stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 2 4 5v6q0 7 8 11 8-4 8-11V5zM9 12l2 2 4-4" />
        </svg>
      )}
      <span className="agent-control-chip-label">{label}</span>
      {pending && <span className="agent-control-next">Next</span>}
      <svg className="agent-control-chevron" viewBox="0 0 10 6" aria-hidden="true">
        <path
          d="M1 1l4 4 4-4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}

function displayModelLabel(current: string, match: AgentModelChoice | undefined): string {
  // A fallback alias has no authoritative version. Preserve the explicit
  // model reported by the process until discovery resolves that alias.
  if (match?.label && (match.id === current || match.resolvedModel || !/^claude-.*-\d/i.test(current))) return match.label;
  return shortModelLabel(current);
}

function formatEffortLabel(value: string): string {
  if (!value) return value;
  const lower = value.toLowerCase().replace(/[_-]/g, "");
  if (lower === "ultracode") return "Ultracode";
  if (lower === "xhigh") return "XHigh";
  return value.charAt(0).toUpperCase() + value.slice(1);
}

