import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import * as bus from "../lib/bus";
import type { CompletionFlash } from "../lib/completionHighlights";
import { matchesScheduleDestination, REPEAT_MINUTES } from "../lib/scheduledSend";
import type { AgentTarget, ScheduledSend, SubmitDelivery, TimedSend } from "../lib/scheduledSend";
import type { AgentImageAttachment } from "../lib/agents/types";
import * as agentSessions from "../lib/agents/session";
import { isSessionExited } from "../lib/processActivity";
import * as terminals from "../lib/terminals";
import type { LeafNode, ProjectInfo } from "../lib/types";
import { AgentSurface } from "./agent/AgentSurface";
import { CommandInput } from "./CommandInput";
import { PaneWelcome } from "./PaneWelcome";
import { SearchBar } from "./SearchBar";

/** Brief "Copied" chip shown at the cursor after right-click copy. */
type CopyToast = { x: number; y: number; id: number };
type ToolsMenu = { left: number; top: number };
type ToolsView = "home" | "completion" | "timed";

function localDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

interface Props {
  node: LeafNode;
  active: boolean;
  spawn: { cwd: string | null; shell: string | null; command: string | null };
  highlight: boolean;
  completionFlash: CompletionFlash | null;
  unread: boolean;
  project: ProjectInfo | null;
  recents: string[];
  onReview: () => void;
  onNewThread: () => void;
  agentTargets: readonly AgentTarget[];
  onAgentTargetHover: (termId: string | null) => void;
  scheduledSend: ScheduledSend | null;
  timedMessages: TimedSend[];
  onScheduleSend: (termId: string, target: AgentTarget) => void;
  onCancelSchedule: (termId: string) => void;
  onScheduleTimedSend: (termId: string, send: TimedSend, original?: TimedSend) => boolean;
  onCancelTimedSend: (termId: string, messageId?: string) => void;
  onBeforeSubmit: (
    termId: string,
    text: string,
    images: AgentImageAttachment[],
    delivery: SubmitDelivery,
  ) => boolean;
  onBrowseProject: () => void;
  onPickProject: (path: string) => void;
}

export const TerminalPane = memo(function TerminalPane({
  node,
  active,
  spawn,
  highlight,
  completionFlash,
  unread,
  project,
  recents,
  onReview,
  onNewThread,
  agentTargets,
  onAgentTargetHover,
  scheduledSend,
  timedMessages,
  onScheduleSend,
  onCancelSchedule,
  onScheduleTimedSend,
  onCancelTimedSend,
  onBeforeSubmit,
  onBrowseProject,
  onPickProject,
}: Props) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const toolsMenuRef = useRef<HTMLDivElement>(null);
  const copyToastTimer = useRef<number | null>(null);
  const [meta, setMeta] = useState(() => terminals.getMeta(node.term));
  const [agentStatus, setAgentStatus] = useState(() => agentSessions.get(node.term)?.status);
  useEffect(() => {
    const read = () => setAgentStatus(agentSessions.get(node.term)?.status);
    read();
    return agentSessions.subscribe(node.term, read);
  }, [node.term]);
  const sessionExited = isSessionExited(meta?.exited ?? false, agentStatus);
  const [searching, setSearching] = useState(false);
  const [inputMode, setInputMode] = useState(terminals.getInputMode);
  const [copyToast, setCopyToast] = useState<CopyToast | null>(null);
  const [toolsMenu, setToolsMenu] = useState<ToolsMenu | null>(null);
  const [toolsView, setToolsView] = useState<ToolsView>("home");
  const [timedAt, setTimedAt] = useState("");
  const [timedError, setTimedError] = useState("");
  const [messageText, setMessageText] = useState("");
  const [editingTimedMessage, setEditingTimedMessage] = useState<TimedSend | null>(null);
  const [minutes, setMinutes] = useState(0);
  const [deliveries, setDeliveries] = useState(3);
  const timedHeading = editingTimedMessage ? "Edit scheduled message" : "Schedule message";
  useEffect(() => bus.on("thread:schedule", ({ termId, ...rect }) => {
    if (node.term !== termId) return;
    setToolsView("home");
    setToolsMenu(current => current ? null : {
      left: Math.max(8, Math.min(rect.right - 292, window.innerWidth - 300)),
      top: Math.max(8, Math.min(rect.bottom + 5, window.innerHeight - 410)),
    });
  }), [node.term]);
  const openTimedMessage = (send?: TimedSend) => {
    const at = send?.at ?? Math.ceil((Date.now() + 5 * 60_000) / 60_000) * 60_000;
    setEditingTimedMessage(send ?? null);
    setMinutes(send?.repeat?.minutes ?? 0);
    setDeliveries(send?.repeat?.remaining ?? 3);
    setMessageText(send?.text ?? "");
    setTimedAt(localDateTime(at));
    setTimedError("");
    setToolsView("timed");
  };

  useEffect(
    () => () => {
      if (copyToastTimer.current != null) window.clearTimeout(copyToastTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (!toolsMenu) return;
    const dismiss = (e: KeyboardEvent) => {
      if (e.key === "Escape") setToolsMenu(null);
    };
    const dismissOutside = (e: PointerEvent) => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (toolsMenuRef.current?.contains(target) || (target instanceof Element && target.closest("[data-thread-schedule]"))) return;
      setToolsMenu(null);
    };
    window.addEventListener("keydown", dismiss, true);
    window.addEventListener("pointerdown", dismissOutside, true);
    return () => {
      window.removeEventListener("keydown", dismiss, true);
      window.removeEventListener("pointerdown", dismissOutside, true);
      onAgentTargetHover(null);
    };
  }, [toolsMenu, onAgentTargetHover]);

  const showCopyToast = (x: number, y: number) => {
    if (copyToastTimer.current != null) window.clearTimeout(copyToastTimer.current);
    setCopyToast({ x, y, id: Date.now() });
    copyToastTimer.current = window.setTimeout(() => {
      setCopyToast(null);
      copyToastTimer.current = null;
    }, 700);
  };

  // Attach before paint so the terminal never flashes an empty frame when the
  // layout changes and React remounts this pane.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    terminals.attach(node.term, body, {
      cwd: spawn.cwd,
      shell: spawn.shell,
      command: spawn.command,
    });
    setMeta(terminals.getMeta(node.term));
    return () => terminals.detach(node.term);
    // `spawn` only matters for the very first attach, which creates the shell.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.term]);

  useEffect(
    () =>
      terminals.subscribeSession(node.term, () => {
        setMeta(terminals.getMeta(node.term));
      }),
    [node.term],
  );

  useEffect(
    () =>
      terminals.subscribeSettings(() => {
        setInputMode(terminals.getInputMode());
      }),
    [],
  );

  useEffect(
    () =>
      bus.on("pane:search", (payload) => {
        if (payload.leafId === node.id) setSearching(true);
      }),
    [node.id],
  );

  useEffect(
    () =>
      bus.on("term:insert-prompt", ({ termId, text }) => {
        if (termId !== node.term) return;
        terminals.paste(node.term, text);
        terminals.focus(node.term);
      }),
    [node.term],
  );

  // The grid owns the keyboard when the app is set to raw input, while a child
  // process is running, or once the shell is gone.
  const busy = meta?.busy ?? false;
  const agentUi = meta?.agentUi ?? null;
  const effectiveRaw = inputMode === "raw" || busy || !!meta?.exited;
  const terminalEditorMode = !effectiveRaw && !agentUi;

  // Agent surfaces cover the xterm grid, but command-block separators used to
  // paint above that surface. Disable the terminal's editor chrome before
  // paint so stale shell hairlines cannot leak through the agent transcript
  // (setEditorMode also hides the visual caret while agentUi is set). Closing
  // the agent restores editor mode for an idle shell.
  useLayoutEffect(() => {
    terminals.setEditorMode(node.term, terminalEditorMode);
  }, [node.term, terminalEditorMode]);

  // Hand keyboard to the grid while a child is running; reclaim the editor
  // after. An agent surface has its own composer and focuses itself.
  useEffect(() => {
    if (!active || meta?.exited || agentUi) return;
    const id = window.setTimeout(
      () => (effectiveRaw ? terminals.focusTerminal(node.term) : terminals.focus(node.term)),
      0,
    );
    return () => window.clearTimeout(id);
  }, [effectiveRaw, active, meta?.exited, agentUi, node.term]);

  /**
   * A running CLI owns the pane: the composer is unmounted so the program gets
   * every row, and nothing below it competes for the keyboard. An exited shell
   * keeps the bar — it is the only thing left saying what happened. No project
   * yet means no composer either: pick a folder before any command runs.
   */
  const showComposer = inputMode === "editor" && !busy && !!project && !agentUi;
  /** Nothing has been run — hide the shell's lone prompt behind the empty state. */
  const blank = !!meta && !meta.ran && !effectiveRaw;
  const compatible = (send: ScheduledSend | TimedSend) =>
    matchesScheduleDestination(send, agentSessions.get(node.term), meta?.agent);
  const availableAgentTargets = agentTargets.filter((target) => target.termId !== node.term);

  return (
    <div
      className={[
        "pane",
        active ? "is-active" : "",
        meta?.exited ? "is-exited" : "",
        sessionExited ? "has-exited" : "",
        effectiveRaw ? "is-raw" : "is-editor",
        blank ? "is-blank" : "",
        unread ? "is-unread" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-pane-id={node.id}
      data-term-id={node.term}
      onPointerDownCapture={unread ? onReview : undefined}
    >
      {completionFlash !== null && (
        <span
          key={completionFlash.key}
          className={`pane-completion-flash is-${completionFlash.kind}`}
          aria-hidden="true"
        />
      )}
      <div
        className="pane-body"
        ref={bodyRef}
        onPointerDown={() => {
          // Unclaimed tabs have no composer — clicks stay on the empty state.
          if (blank && !project) return;
          // Nothing has been run, so there is no output to select — a click on
          // the empty state means "let me type", not "let me grab the grid".
          if (blank) {
            terminals.focus(node.term);
            return;
          }
          // Clicking the grid: allow selection; if the user wants raw typing,
          // switch modes. Selecting text still works in editor mode.
          if (!meta?.exited && !busy) {
            // Soft raw: focus terminal for selection without permanently
            // leaving editor mode unless they start typing there.
            terminals.focusTerminal(node.term);
          }
        }}
        onClick={() => {
          // A press focuses the grid so a drag can select; a click that
          // selected nothing was the user asking to type, so the composer
          // takes the keyboard back rather than making them click it too.
          if (blank || busy || meta?.exited || agentUi) return;
          if (terminals.selection(node.term)) return;
          terminals.focus(node.term);
        }}
        onContextMenu={(e) => {
          // Terminal convention: right-click copies a selection, else pastes.
          e.preventDefault();
          const selected = terminals.selection(node.term);
          if (selected) {
            void navigator.clipboard.writeText(selected);
            showCopyToast(e.clientX, e.clientY);
            return;
          }
          void navigator.clipboard.readText().then((text) => {
            if (text) terminals.paste(node.term, text);
          });
        }}
      >
        {blank && (
          <PaneWelcome
            termId={node.term}
            active={active}
            project={project}
            recents={recents}
            onBrowse={onBrowseProject}
            onPickRecent={onPickProject}
          />
        )}
      </div>

      {agentUi && (
        <AgentSurface
          termId={node.term}
          active={active && !searching}
          onBeforeSubmit={(text, images, delivery) =>
            onBeforeSubmit(node.term, text, images, delivery)
          }
          onClose={() => terminals.closeAgentUi(node.term)}
          onNewThread={onNewThread}
          onSelectionCopied={showCopyToast}
        />
      )}

      {showComposer && (
        <CommandInput
          termId={node.term}
          active={active && !searching}
          exited={!!meta?.exited}
          highlight={highlight}
          onBeforeSubmit={(text) => onBeforeSubmit(node.term, text, [], "default")}
        />
      )}

      {searching && <SearchBar termId={node.term} onClose={() => setSearching(false)} />}


      {copyToast &&
        createPortal(
          <div
            key={copyToast.id}
            className="copy-toast"
            style={{ left: copyToast.x, top: copyToast.y }}
            role="status"
            aria-live="polite"
          >
            Copied
          </div>,
          document.body,
        )}

      {toolsMenu &&
        createPortal(
          <div
            ref={toolsMenuRef}
            className="menu pane-tools-menu"
            role={toolsView === "timed" ? "dialog" : "menu"}
            aria-label={toolsView === "timed" ? timedHeading : undefined}
            style={{ left: toolsMenu.left, top: toolsMenu.top, maxHeight: Math.min(400, window.innerHeight - toolsMenu.top - 8) }}
          >
            {toolsView === "home" ? (
              <>
                {scheduledSend && (
                  <div className="pane-tools-scheduled" role="status">
                    <span className="pane-tools-scheduled-mark" aria-hidden="true" />
                    <span>{!compatible(scheduledSend) ? "Paused until the original thread resumes" :
                      scheduledSend.triggered ? "Waiting to send" :
                      <>Send {scheduledSend.payload ? "message" : "draft"} when <strong>{scheduledSend.targetLabel}</strong> finishes</>}</span>
                    <button type="button" className="pane-tools-cancel" onClick={() => onCancelSchedule(node.term)}>Cancel</button>
                  </div>
                )}
                {timedMessages.length > 0 && (
                  <div className="pane-tools-message-list" aria-label="Scheduled messages">
                    {timedMessages.map((send, index) => (
                      <div className="pane-tools-scheduled" key={send.id ?? index}>
                        <button
                          type="button"
                          role="menuitem"
                          className="pane-tools-message-edit"
                          disabled={!compatible(send)}
                          title={compatible(send) ? "Edit scheduled message" : "Paused until the original thread resumes"}
                          aria-label={`Edit message scheduled for ${new Date(send.at).toLocaleString("en-US")}`}
                          onClick={() => openTimedMessage(send)}
                        >
                          <span className="pane-tools-scheduled-mark" aria-hidden="true" />
                          <span className="pane-tools-message-summary">
                            <strong>{new Date(send.at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}{send.repeat && ` · ${send.repeat.remaining} left`}</strong>
                            {!compatible(send) && <span>Paused until the original thread resumes</span>}
                            <span className="pane-tools-message-preview" title={send.text}>{send.text || (send.images?.length ? "Image attachment" : "Terminal draft")}</span>
                          </span>
                        </button>
                        <button type="button" className="pane-tools-cancel" aria-label={`Cancel message scheduled for ${new Date(send.at).toLocaleString("en-US")}`} onClick={() => onCancelTimedSend(node.term, send.id)}>Cancel</button>
                      </div>
                    ))}
                  </div>
                )}
                <button type="button" role="menuitem" className="menu-item pane-tools-option" onClick={() => setToolsView("completion")}>
                  <span>Send on agent completion</span>
                  <span className="menu-hint">Send the current draft when another agent finishes.</span>
                </button>
                <button type="button" role="menuitem" className="menu-item pane-tools-option" onClick={() => openTimedMessage()}>
                  <span>{timedMessages.length ? "Add scheduled message" : "Schedule message"}</span>
                  <span className="menu-hint">Choose a message and a time to send it.</span>
                </button>
              </>
            ) : toolsView === "completion" ? (
              <>
                <button type="button" className="pane-tools-back" onClick={() => setToolsView("home")}>‹ Scheduling</button>
                <div className="menu-section-label">Send on agent completion</div>
                <div className="menu-hint pane-tools-description">Send the current draft after another working agent finishes.</div>
                {availableAgentTargets.length === 0 ? (
                  <div className="menu-empty">No other agents are working.</div>
                ) : availableAgentTargets.map((target) => {
                  const selected = scheduledSend?.targetTermId === target.termId;
                  return (
                    <button
                      key={target.termId}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={`menu-item pane-tools-target${selected ? " is-current" : ""}`}
                      onPointerEnter={() => onAgentTargetHover(target.termId)}
                      onPointerLeave={() => onAgentTargetHover(null)}
                      onFocus={() => onAgentTargetHover(target.termId)}
                      onBlur={() => onAgentTargetHover(null)}
                      onClick={() => {
                        onAgentTargetHover(null);
                        onScheduleSend(node.term, target);
                        setToolsMenu(null);
                      }}
                    >
                      <span>{target.label}</span>
                      <span className="menu-hint">{target.detail}</span>
                    </button>
                  );
                })}
              </>
            ) : (
              <>
                <button type="button" className="pane-tools-back" onClick={() => setToolsView("home")}>‹ Scheduling</button>
                <h3 className="pane-tools-heading">{timedHeading}</h3>
                <form noValidate className="pane-tools-form" onSubmit={(event) => {
                  event.preventDefault();
                  const at = editingTimedMessage && timedAt === localDateTime(editingTimedMessage.at)
                    ? editingTimedMessage.at
                    : new Date(timedAt).getTime();
                  if (!Number.isFinite(at) || at <= Date.now()) {
                    setTimedError("Choose a future date and time.");
                    return;
                  }
                  const session = agentSessions.get(node.term);
                  if (minutes && (!session?.sessionId || !messageText.trim() || !Number.isInteger(deliveries) ||
                    deliveries < 1 || deliveries > 24)) {
                    setTimedError("Enter a message and choose 1 to 24 sends in an established agent thread.");
                    return;
                  }
                  const repeat = minutes && session?.sessionId
                    ? { minutes, remaining: deliveries, agent: session.agent, sessionId: session.sessionId }
                    : undefined;
                  if (!onScheduleTimedSend(node.term, { at, text: messageText, repeat }, editingTimedMessage ?? undefined)) {
                    setTimedError(at <= Date.now() ? "Choose a future date and time." : "This message is no longer pending.");
                    return;
                  }
                  setToolsView("home");
                }}>
                  <label htmlFor={`timed-message-${node.id}`}>Message</label>
                  <textarea id={`timed-message-${node.id}`} rows={3} value={messageText} placeholder="Leave blank to send the draft in the terminal" onChange={event => { setMessageText(event.target.value); setTimedError(""); }} />
                  <label htmlFor={`timed-at-${node.id}`}>Send at</label>
                  <input
                    id={`timed-at-${node.id}`}
                    type="datetime-local"
                    autoFocus
                    value={timedAt}
                    min={localDateTime(Date.now())}
                    onChange={(event) => { setTimedAt(event.target.value); setTimedError(""); }}
                  />
                  {(agentUi || editingTimedMessage?.repeat) && (
                    <div className="thread-repeat">
                      <label>Repeat
                        <select value={minutes} onChange={e => setMinutes(Number(e.target.value))}>
                          <option value={0}>Once</option>
                          {REPEAT_MINUTES.map(m =>
                            <option key={m} value={m}>Every {m < 60 ? `${m} min` : `${m / 60} h`}</option>)}
                        </select>
                      </label>
                      {minutes > 0 && <label>Total sends
                        <input type="number" min="1" max="24" value={deliveries || ""}
                          onChange={e => setDeliveries(Number(e.target.value))} />
                      </label>}
                    </div>
                  )}
                  {timedError && <div className="pane-tools-form-error" role="alert">{timedError}</div>}
                  <div className="pane-tools-form-hint">{minutes
                    ? "Sends only when this thread is idle. Keep Duckweed open."
                    : "Duckweed must stay open to send scheduled messages."}</div>
                  <button
                    type="submit"
                    className="pane-tools-submit"
                  >
                    {editingTimedMessage ? "Save changes" : "Add scheduled message"}
                  </button>
                </form>
              </>
            )}
          </div>,
          document.body,
        )}

    </div>
  );
});
