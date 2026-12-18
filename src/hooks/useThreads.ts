import { useEffect, useMemo, useReducer } from "react";
import * as agents from "../lib/agents/session";
import { waitingForBackgroundWork } from "../lib/agents/activity";
import { hasActiveSubagents } from "../lib/agents/subagents";
import { leaves } from "../lib/layout";
import * as terminals from "../lib/terminals";
import { threadActivity } from "../lib/threadActivity";
import { projectKey, threadTitle, type Thread } from "../lib/threads";
import type { ScheduledSend, TimedSend } from "../lib/scheduledSend";
import type { Tab } from "../lib/types";
import { workspaceRecovery } from "../lib/workspaceRecovery";

export interface ThreadSource {
  tabs: Tab[];
  unread: ReadonlySet<string>;
  reviews?: ReadonlyMap<string, number>;
  working: ReadonlySet<string>;
  scheduled: ReadonlyMap<string, ScheduledSend>;
  timed: ReadonlyMap<string, TimedSend[]>;
}

function readThreads({ tabs, unread, reviews, working, scheduled, timed }: ThreadSource): Thread[] {
  const occurrences = new Map<string, number>();
  return tabs.flatMap(tab => leaves(tab.root).map((node): Thread => {
    const term = node.term;
    const liveSession = agents.get(term);
    const savedSession = liveSession ? null : agents.hibernatedState(term);
    const session = liveSession ?? savedSession;
    const meta = terminals.getMeta(term);
    const savedPane = !meta && !session ? workspaceRecovery.get(term) : undefined;
    const shellLabel = meta?.shellLabel || savedPane?.shell || undefined;
    const first = session?.items.find(item => item.kind === "user");
    const title = threadTitle(tab, first?.text, session?.label ?? meta?.agent, shellLabel);
    // Several fresh shells or agents often have identical automatic labels.
    // Keep their rows distinct until a prompt or a manual name takes over.
    const key = projectKey(tab.project?.path ?? "") + "\0" + title;
    const number = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, number);
    const status = liveSession?.status === "idle" && hasActiveSubagents(liveSession.items) ? "working" :
      liveSession?.status ?? (meta?.exited ? "exited" : working.has(term) || (meta?.busy && !meta.agent) ? "working" : "idle");
    const sleeping = !liveSession && (Boolean(savedSession) || !meta);
    return {
      term, leaf: node.id, tab, title: number > 1 ? `${title} (${number})` : title, project: tab.project?.path ?? "",
      program: session?.program,
      agent: session?.agent ?? meta?.agentUi ?? null,
      rawAgent: meta?.agent,
      label: session?.label ?? meta?.agent ?? shellLabel ?? "Terminal",
      status: liveSession?.authenticationRequired ? "waiting" : status,
      unread: unread.has(term),
      reviewed: reviews?.has(term),
      backgroundWait: waitingForBackgroundWork(liveSession),
      at: session?.items.at(-1)?.at ?? meta?.processStartedAt ?? 0,
      activeAt: threadActivity(term, node.id),
      sessionId: session?.sessionId ?? null,
      draftThreadId: session?.draftThreadId,
      draft: session ? agents.hasDraft(term) : terminals.hasDraft(term),
      scheduled: timed.get(term) ?? [],
      after: scheduled.get(term) ?? null,
      pending: session?.pending.length ?? 0,
      hasContext: !!first,
      sleeping,
    };
  }));
}

// Keep streaming tokens out of the application render loop. Only this
// projection of the terminal and agent registries is used by navigation.
export function useThreads(source: ThreadSource) {
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const key = source.tabs.flatMap(tab => leaves(tab.root).map(node => node.term)).join("\0");
  useEffect(() => {
    let timer = 0;
    const invalidate = () => {
      if (!timer) timer = window.setTimeout(() => { timer = 0; refresh(); }, 160);
    };
    const off = key.split("\0").map(id => terminals.subscribeSession(id, invalidate));
    off.push(agents.subscribeAll(invalidate));
    const clock = window.setInterval(refresh, 30_000);
    invalidate();
    return () => {
      off.forEach(stop => stop());
      window.clearTimeout(timer);
      window.clearInterval(clock);
    };
  }, [key]);
  return useMemo(() => readThreads(source), [
    source.tabs, source.unread, source.reviews, source.working, source.scheduled, source.timed, revision,
  ]);
}
