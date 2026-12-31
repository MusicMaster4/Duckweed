import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AgentTimeline } from "../components/agent/AgentTimeline";
import { AppErrorBoundary } from "../components/AppErrorBoundary";
import { AgentGoalIndicator } from "../components/agent/AgentGoalIndicator";
import { AgentSideChat } from "../components/agent/AgentSideQuestion";
import { PlanTracker } from "../components/agent/official/OfficialShared";
import { MobileAgentMap } from "./MobileAgentMap";
import { ThreadIcon } from "../components/ThreadIcon";
import { SubagentUiProvider } from "../components/agent/subagents/SubagentUiContext";
import { SubagentFocus } from "../components/agent/subagents/SubagentFocus";
import { subagentForCallId, subagentRosters } from "../lib/agents/subagents";
import { emptyUsage, type AgentImageAttachment, type AgentItem, type AgentSessionState } from "../lib/agents/types";
import { latestWorkflow } from "../lib/agentWorkflow";
import type { MobileAgentExperience } from "../lib/mobileExperience";
import {
  mobileConversationTimeline, mobileDeliveryNotice, RECEIVED_GRACE_MS, settledMobileSends,
  type MobileDesktopState, type MobileOutgoingMessage,
} from "../lib/mobileConversation";
import { distanceFromBottom } from "../lib/agentScroll";
import { animateWithoutFocus } from "../lib/animationActivity";
import { nextMobilePinned } from "../lib/mobileScroll";
import { mobileSideView, type MobilePendingSide } from "../lib/mobileSide";
import "../styles.css";
import "../components/agent/subagents/subagents.css";
import "./mobile.css";

interface Update {
  key: string;
  terminalKey?: string;
  experience: MobileAgentExperience;
  online: boolean;
  outgoing?: MobileOutgoingMessage[];
  /** Images this phone sent in this thread, matched to desktop messages by id. */
  localImages?: AgentImageAttachment[];
  historyItems?: AgentItem[];
}

interface DuckweedBridge {
  onReady?: () => void;
  /** Send a side chat message. False when the phone cannot send it now. */
  sendSide?: (text: string) => boolean;
  closeSide?: () => void;
  /** Whether this thread has subagents, so its menu can offer the agent map. */
  onAgents?: (terminalKey: string, available: boolean) => void;
  /** The open map takes the space of the composer, and Back belongs to it. */
  onAgentMap?: (open: boolean) => void;
  /** Sends that need no more tracking, as a JSON array of ids, so they never come back. */
  onSettled?: (ids: string) => void;
}

declare global {
  interface Window {
    duckweedUpdate: (value: Update) => void;
    duckweedSetOnline: (online: boolean) => void;
    duckweedMergeHistory: (terminalKey: string, epoch: string, olderItems: AgentItem[]) => void;
    duckweedPause: () => void;
    duckweedStickToBottom: () => void;
    duckweedOpenMap: () => void;
    duckweedMapBack: () => void;
    duckweedBridge?: DuckweedBridge;
  }
}

const INITIAL_WINDOW = 48;
const WINDOW_STEP = 48;
const MAX_CACHED_CONVERSATIONS = 12;
const MAX_STORED_ITEMS = 5_000;

function mergeItems(existing: AgentItem[], incoming: AgentItem[]): AgentItem[] {
  if (incoming.length === 0) return existing;
  if (existing.length === 0) return incoming.slice(-MAX_STORED_ITEMS);
  const order = new Map<string, number>();
  const merged = new Map<string, AgentItem>();
  let seq = 0;
  for (const item of existing) {
    order.set(item.id, seq++);
    merged.set(item.id, item);
  }
  for (const item of incoming) {
    if (!order.has(item.id)) order.set(item.id, seq++);
    merged.set(item.id, item);
  }
  const values = [...merged.values()];
  values.sort((a, b) => a.at - b.at || (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  return values.length > MAX_STORED_ITEMS ? values.slice(-MAX_STORED_ITEMS) : values;
}

const MemoAgentTimeline = memo(AgentTimeline);

function Conversation() {
  const [update, setUpdate] = useState<Update | null>(null);
  const [online, setOnline] = useState(true);
  const [paused, setPaused] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);
  const [focused, setFocused] = useState<string | null>(null);
  const [jump, setJump] = useState(false);
  const [items, setItems] = useState<AgentItem[]>([]);
  const [visibleCount, setVisibleCount] = useState(INITIAL_WINDOW);
  const [pendingSide, setPendingSide] = useState<MobilePendingSide | null>(null);
  const [closedSide, setClosedSide] = useState<string | null>(null);
  const [deliveryNow, setDeliveryNow] = useState(() => Date.now());

  const scroll = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const activeTerminalKeyRef = useRef("");
  const scrollAnchorRef = useRef<{ height: number; top: number } | null>(null);
  const followFrameRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  // Touch, wheel and their momentum. Scrolls outside this window come from
  // layout changes and must not unpin the transcript.
  const touchingRef = useRef(false);
  const userScrollUntilRef = useRef(0);
  const conversationCacheRef = useRef(new Map<string, { epoch: string; items: AgentItem[] }>());

  const saveCache = useCallback((terminalKey: string, epoch: string, nextItems: AgentItem[]) => {
    const cache = conversationCacheRef.current;
    cache.delete(terminalKey);
    cache.set(terminalKey, { epoch, items: nextItems });
    while (cache.size > MAX_CACHED_CONVERSATIONS) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
      else break;
    }
  }, []);

  const scheduleFollow = useCallback(() => {
    if (!pinned.current || followFrameRef.current) return;
    followFrameRef.current = requestAnimationFrame(() => {
      followFrameRef.current = 0;
      const surface = scroll.current;
      if (surface && pinned.current) {
        surface.scrollTop = surface.scrollHeight;
        lastScrollTopRef.current = surface.scrollTop;
      }
    });
  }, []);

  useEffect(() => {
    window.duckweedPause = () => setPaused(true);
    // An explicit open always lands on the newest message, even when the
    // same conversation was last left scrolled up.
    window.duckweedStickToBottom = () => {
      pinned.current = true;
      setJump(false);
      setFocused(null);
      setMapOpen(false);
      setVisibleCount(INITIAL_WINDOW);
      scheduleFollow();
    };
    window.duckweedOpenMap = () => setMapOpen(true);
    window.duckweedSetOnline = (nextOnline: boolean) => setOnline(nextOnline);
    window.duckweedMergeHistory = (terminalKey: string, epoch: string, olderItems: AgentItem[]) => {
      if (!olderItems || olderItems.length === 0) return;
      const cache = conversationCacheRef.current;
      const existing = cache.get(terminalKey);
      const sameEpoch = !existing || existing.epoch === "empty" || epoch === "empty" || existing.epoch === epoch;
      const base = sameEpoch ? (existing?.items ?? []) : [];
      const merged = mergeItems(olderItems, base);
      const nextEpoch = epoch !== "empty" ? epoch : (existing?.epoch ?? "empty");
      saveCache(terminalKey, nextEpoch, merged);
      if (activeTerminalKeyRef.current === terminalKey) {
        const surface = scroll.current;
        if (surface && !pinned.current) {
          scrollAnchorRef.current = { height: surface.scrollHeight, top: surface.scrollTop };
        }
        setItems(merged);
      }
    };
    window.duckweedUpdate = value => {
      setPaused(false);
      setOnline(value.online);
      const terminalKey = value.terminalKey || value.key.split(":").slice(0, 2).join(":");
      const incomingEpoch = value.experience.conversationEpoch || "empty";
      const switchingTerminal = activeTerminalKeyRef.current !== terminalKey;
      const cached = conversationCacheRef.current.get(terminalKey);
      const epochReset = Boolean(
        cached &&
        cached.epoch !== "empty" &&
        incomingEpoch !== "empty" &&
        cached.epoch !== incomingEpoch,
      );
      if (switchingTerminal) {
        setPendingSide(null);
        setClosedSide(null);
      }
      if (switchingTerminal || epochReset) {
        activeTerminalKeyRef.current = terminalKey;
        pinned.current = true;
        setJump(false);
        setFocused(null);
        setMapOpen(false);
        setVisibleCount(INITIAL_WINDOW);
      }
      const nextEpoch = incomingEpoch !== "empty"
        ? incomingEpoch
        : (epochReset ? "empty" : (cached?.epoch ?? "empty"));

      let base = epochReset ? [] : (cached?.items ?? []);
      if (value.historyItems && value.historyItems.length > 0) {
        base = mergeItems(value.historyItems, base);
      }
      const nextItems = mergeItems(base, value.experience.items ?? []);
      saveCache(terminalKey, nextEpoch, nextItems);
      setItems(nextItems);
      setDeliveryNow(Date.now());
      setUpdate(value);
    };
    window.duckweedBridge?.onReady?.();
    return () => {
      if (followFrameRef.current) cancelAnimationFrame(followFrameRef.current);
      window.duckweedUpdate = () => {};
      window.duckweedSetOnline = () => {};
      window.duckweedMergeHistory = () => {};
      window.duckweedPause = () => {};
      window.duckweedStickToBottom = () => {};
      window.duckweedOpenMap = () => {};
    };
  }, [saveCache, scheduleFollow]);

  // Persistent single ResizeObserver keeps follow-scroll smooth without recreating
  // observers on every streaming token.
  // The viewport resizes too (keyboard, plan tracker, WebView layout).
  useEffect(() => {
    const target = contentRef.current;
    const surface = scroll.current;
    if (!target || !surface) return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) scheduleFollow();
    });
    observer.observe(target);
    observer.observe(surface);
    const markUserScroll = () => { userScrollUntilRef.current = performance.now() + 900; };
    const touchStart = () => { touchingRef.current = true; markUserScroll(); };
    const touchEnd = () => { touchingRef.current = false; markUserScroll(); };
    surface.addEventListener("touchstart", touchStart, { passive: true });
    surface.addEventListener("touchmove", markUserScroll, { passive: true });
    surface.addEventListener("touchend", touchEnd, { passive: true });
    surface.addEventListener("touchcancel", touchEnd, { passive: true });
    surface.addEventListener("wheel", markUserScroll, { passive: true });
    return () => {
      observer.disconnect();
      surface.removeEventListener("touchstart", touchStart);
      surface.removeEventListener("touchmove", markUserScroll);
      surface.removeEventListener("touchend", touchEnd);
      surface.removeEventListener("touchcancel", touchEnd);
      surface.removeEventListener("wheel", markUserScroll);
    };
  }, [scheduleFollow, update !== null]);

  useLayoutEffect(() => {
    const surface = scroll.current;
    if (!surface) return;
    const anchor = scrollAnchorRef.current;
    if (anchor) {
      scrollAnchorRef.current = null;
      const delta = surface.scrollHeight - anchor.height;
      if (delta > 0) surface.scrollTop = anchor.top + delta;
      lastScrollTopRef.current = surface.scrollTop;
      return;
    }
    if (pinned.current) {
      surface.scrollTop = surface.scrollHeight;
      lastScrollTopRef.current = surface.scrollTop;
      // Late Markdown and content-visibility placeholders can still grow.
      scheduleFollow();
    }
  }, [items, focused, visibleCount, scheduleFollow]);

  const desktop = useMemo<MobileDesktopState>(() => ({
    now: deliveryNow,
    online: online && !paused,
    working: update?.experience.status === "working",
    queued: update?.experience.queued,
  }), [deliveryNow, online, paused, update?.experience.status, update?.experience.queued]);
  const settled = useMemo(
    () => settledMobileSends(items, update?.outgoing ?? [], desktop),
    [items, update?.outgoing, desktop],
  );
  const settledIds = settled.length > 0 ? JSON.stringify(settled) : "";
  useEffect(() => { if (settledIds) window.duckweedBridge?.onSettled?.(settledIds); }, [settledIds]);
  const { visibleItems, outgoing } = useMemo(
    () => mobileConversationTimeline(
      items,
      (update?.outgoing ?? []).filter(message => !settled.includes(message.id)),
      update?.localImages ?? [],
    ),
    [items, update?.outgoing, update?.localImages, settled],
  );
  // An idle desktop may send nothing else, so recheck when a receipt gets old.
  useEffect(() => {
    const waits = outgoing.filter(message => message.state === "received")
      .map(message => message.at + RECEIVED_GRACE_MS - deliveryNow).filter(wait => wait > 0);
    if (waits.length === 0) return;
    const timer = window.setTimeout(() => setDeliveryNow(Date.now()), Math.min(...waits) + 50);
    return () => window.clearTimeout(timer);
  }, [outgoing, deliveryNow]);
  const plan = useMemo(() => latestWorkflow(items), [items]);
  const rosters = useMemo(() => subagentRosters(items), [items]);
  const terminalKey = update ? activeTerminalKeyRef.current : "";
  const hasAgents = rosters.length > 0;
  useEffect(() => {
    if (terminalKey) window.duckweedBridge?.onAgents?.(terminalKey, hasAgents);
  }, [terminalKey, hasAgents]);
  const showMap = mapOpen && hasAgents;
  useEffect(() => { window.duckweedBridge?.onAgentMap?.(showMap); }, [showMap]);
  const openMap = useCallback(() => setMapOpen(true), []);
  const closeMap = useCallback(() => setMapOpen(false), []);
  const child = useMemo(() => (focused ? subagentForCallId(items, focused) : null), [items, focused]);
  const timelineSource = useMemo(
    () => (plan ? visibleItems.filter(item => item.kind !== "plan") : visibleItems),
    [plan, visibleItems],
  );
  const hiddenCount = Math.max(0, timelineSource.length - visibleCount);
  const windowedItems = useMemo(
    () => (hiddenCount > 0 ? timelineSource.slice(-visibleCount) : timelineSource),
    [timelineSource, hiddenCount, visibleCount],
  );

  const revealEarlier = useCallback((step = WINDOW_STEP) => {
    const surface = scroll.current;
    if (surface) {
      scrollAnchorRef.current = { height: surface.scrollHeight, top: surface.scrollTop };
    }
    pinned.current = false;
    setVisibleCount(current => Math.min(timelineSource.length, current + step));
  }, [timelineSource.length]);

  const handleScroll = useCallback(() => {
    const surface = scroll.current;
    if (!surface) return;
    const userScrolling = touchingRef.current || performance.now() < userScrollUntilRef.current;
    const nextPinned = nextMobilePinned(pinned.current, surface, lastScrollTopRef.current, userScrolling);
    lastScrollTopRef.current = surface.scrollTop;
    pinned.current = nextPinned;
    setJump(!nextPinned);
    if (nextPinned) {
      // A layout shift moved the view off the end. Return to it, but never
      // fight a finger that is starting to scroll up.
      if (!userScrolling && distanceFromBottom(surface) > 1) scheduleFollow();
      return;
    }
    if (hiddenCount > 0 && surface.scrollTop < 320) {
      revealEarlier(WINDOW_STEP);
    }
  }, [hiddenCount, revealEarlier, scheduleFollow]);

  const side = useMemo(
    () => mobileSideView(update?.experience.sideConversation ?? null, pendingSide, closedSide, Date.now()),
    [update?.experience.sideConversation, pendingSide, closedSide],
  );
  // Drop the optimistic turn once the desktop reports it, or gives up on it.
  useEffect(() => {
    if (pendingSide && !side.pending) setPendingSide(null);
  }, [pendingSide, side.pending]);
  useEffect(() => {
    if (!pendingSide) return;
    const timer = window.setTimeout(() => setPendingSide(null), Math.max(0, pendingSide.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pendingSide]);

  const sendSide = useCallback((text: string) => {
    const bridge = window.duckweedBridge;
    if (!bridge?.sendSide || !bridge.sendSide(text)) return false;
    const current = update?.experience.sideConversation;
    setPendingSide({
      conversationId: current?.id ?? null,
      lastTurnId: current?.turns.at(-1)?.id ?? null,
      question: text,
      expiresAt: Date.now() + 45_000,
    });
    return true;
  }, [update?.experience.sideConversation]);
  const closeSide = useCallback(() => {
    const id = update?.experience.sideConversation?.id;
    window.duckweedBridge?.closeSide?.();
    setPendingSide(null);
    if (id) setClosedSide(id);
  }, [update?.experience.sideConversation?.id]);

  if (!update) return <div className="mobile-loading" role="status">Opening</div>;
  const deliveryNotice = mobileDeliveryNotice(outgoing, desktop);
  const experience = update.experience;
  const session: AgentSessionState = {
    models: [], commands: [], pending: [], permission: null,
    ...experience,
    status: online && !paused ? experience.status : "idle",
    items,
    usage: experience.usage ?? emptyUsage(),
  };
  const variant = session.agent === "codex" ? "chatgpt" : session.agent;
  const remoteOlderRemaining = Math.max(0, (experience.totalItems ?? items.length) - items.length);

  return <SubagentUiProvider onShowMap={openMap} agent={session.agent} now={Date.now()} rosters={rosters}
    peekedCallId={null} onPeek={setFocused} onOpen={setFocused}
    onClosePeek={() => setFocused(null)}>
    <main data-agent={session.agent} className="mobile-conversation" style={{ "--agent-accent": session.accent } as React.CSSProperties}>
      <div ref={scroll} className="agent-scroll mobile-scroll" onScroll={handleScroll}>
        <div ref={contentRef} className="mobile-scroll-content">
          {session.goal && <AgentGoalIndicator goal={session.goal} />}
          {!child && hiddenCount > 0 && (
            <button type="button" className="mobile-history-pill" onClick={() => revealEarlier(WINDOW_STEP * 2)}>
              {hiddenCount} earlier
            </button>
          )}
          {!child && hiddenCount === 0 && remoteOlderRemaining > 0 && (
            <div className="mobile-history-loading" role="status">
              Loading {remoteOlderRemaining} earlier
            </div>
          )}
          {child ? <>
            <button className="mobile-back" aria-label="Back to conversation" onClick={() => setFocused(null)}>
              <ThreadIcon name="back" />{session.label}</button>
            <SubagentFocus subagent={child} agent={session.agent} parentLabel={session.label} parentWorking={session.status === "working"} now={Date.now()} onBack={() => setFocused(null)} showBack={false} />
          </> : <MemoAgentTimeline session={session} items={windowedItems}
            termId={session.termId} agent={session.agent} status={session.status} started={session.started}
            label={session.label} mark={session.mark} program={session.program} cwd={session.cwd} />}
        </div>
      </div>
      {deliveryNotice && <div className={`mobile-delivery${deliveryNotice.failed ? " is-failed" : ""}`}
        role="status">{deliveryNotice.text}</div>}
      {jump && <button className="mobile-jump" aria-label="Jump to latest" onClick={() => {
        pinned.current = true; setJump(false); scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: "smooth" });
      }}><ThreadIcon name="chevron" /></button>}
      {!child && plan && <PlanTracker item={plan} variant={variant} />}
      {!child && side.conversation && <div className="mobile-side-dock">
        <AgentSideChat conversation={side.conversation} onDismiss={closeSide} onSubmit={sendSide}
          autoFocus={false} />
      </div>}
    </main>
    {showMap && <MobileAgentMap session={session} offline={!online || paused} onClose={closeMap} />}
  </SubagentUiProvider>;
}
animateWithoutFocus();
createRoot(document.getElementById("root")!).render(<AppErrorBoundary><Conversation /></AppErrorBoundary>);
