import { useEffect, useMemo, useReducer } from "react";
import * as agents from "../lib/agents/session";
import { hasActiveSubagents } from "../lib/agents/subagents";
import { leaves } from "../lib/layout";
import * as terminals from "../lib/terminals";
import { projectKey, threadTitle, type Thread } from "../lib/threads";
import type { ScheduledSend, TimedSend } from "../lib/scheduledSend";
import type { Tab } from "../lib/types";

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
    const session = agents.get(term);
    const meta = terminals.getMeta(term);
    const first = session?.items.find(item => item.kind === "user");
    const title = threadTitle(tab, first?.text, session?.label ?? meta?.agent, meta?.shellLabel);
    // Several fresh shells or agents often have identical automatic labels.
    // Keep their rows distinct until a prompt or a manual name takes over.
    const key = projectKey(tab.project?.path ?? "") + "\0" + title;
    const number = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, number);
    const status = session?.status === "idle" && hasActiveSubagents(session.items) ? "working" :
      session?.status ?? (meta?.exited ? "exited" : working.has(term) || (meta?.busy && !meta.agent) ? "working" : "idle");
    return {
      term, leaf: node.id, tab, title: number > 1 ? `${title} (${number})` : title, project: tab.project?.path ?? "",
      program: session?.program,
      agent: session?.agent ?? meta?.agentUi ?? null,
      rawAgent: meta?.agent,
      label: session?.label ?? meta?.agent ?? meta?.shellLabel ?? "Terminal",
      status: session?.authenticationRequired ? "waiting" : status,
      unread: unread.has(term),
      reviewed: reviews?.has(term),
      at: session?.items.at(-1)?.at ?? meta?.processStartedAt ?? 0,
      sessionId: session?.sessionId ?? null,
      scheduled: timed.get(term) ?? [],
      after: scheduled.get(term) ?? null,
      pending: session?.pending.length ?? 0,
      hasContext: !!first,
      hasSubagents: session?.items.some(item => item.kind === "tool" && item.tool === "task"),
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
