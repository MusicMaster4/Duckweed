import { useEffect, useMemo, useReducer } from "react";
import * as agents from "../lib/agents/session";
import { leaves, uidTime } from "../lib/layout";
import * as terminals from "../lib/terminals";
import { agentRowFields, sameAgentRow } from "../lib/agents/sidebar";
import { projectKey, threadTitle, type Thread } from "../lib/threads";
import type { ScheduledSend, TimedSend } from "../lib/scheduledSend";
import type { Tab } from "../lib/types";
import { workspaceRecovery } from "../lib/workspaceRecovery";

export interface ThreadSource {
  tabs: Tab[];
  unread: ReadonlySet<string>;
  /** Threads an unexpected exit cut short. */
  interrupted?: ReadonlyMap<string, number>;
  reviews?: ReadonlyMap<string, number>;
  working: ReadonlySet<string>;
  scheduled: ReadonlyMap<string, ScheduledSend>;
  timed: ReadonlyMap<string, TimedSend[]>;
}

export function agentRow(term: string) {
  const state = agents.get(term) ?? agents.hibernatedState(term);
  return state ? agentRowFields(state, agents.listedStatus(term), agents.hasDraft(term)) : null;
}

function readThreads({ tabs, unread, reviews, interrupted, working, scheduled, timed }: ThreadSource): Thread[] {
  const occurrences = new Map<string, number>();
  return tabs.flatMap(tab => leaves(tab.root).map((node): Thread => {
    const term = node.term;
    const session = agentRow(term);
    const meta = terminals.getMeta(term);
    const savedPane = !meta && !session ? workspaceRecovery.get(term) : undefined;
    const shellLabel = meta?.shellLabel || savedPane?.shell || undefined;
    const title = threadTitle(tab, session?.firstPrompt, session?.label ?? meta?.agent, shellLabel);
    // Several fresh shells or agents often have identical automatic labels.
    // Keep their rows distinct until a prompt or a manual name takes over.
    const key = projectKey(tab.project?.path ?? "") + "\0" + title;
    const number = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, number);
    const status = session?.status ??
      (meta?.exited ? "exited" : working.has(term) || (meta?.busy && !meta.agent) ? "working" : "idle");
    const sleeping = session?.sleeping ?? !meta;
    return {
      term, leaf: node.id, tab, title: number > 1 ? `${title} (${number})` : title, project: tab.project?.path ?? "",
      program: session?.program,
      agent: session?.agent ?? meta?.agentUi ?? null,
      rawAgent: meta?.agent,
      label: session?.label ?? meta?.agent ?? shellLabel ?? "Terminal",
      status,
      unread: unread.has(term),
      reviewed: reviews?.has(term),
      interrupted: interrupted?.has(term),
      backgroundWait: session?.backgroundWait ?? false,
      at: session?.at ?? meta?.processStartedAt ?? 0,
      activeAt: Math.max(session?.lastPromptAt ?? meta?.processStartedAt ?? 0, uidTime(node.id)),
      sessionId: session?.sessionId ?? null,
      draftThreadId: session?.draftThreadId,
      draft: session?.draft ?? terminals.hasDraft(term),
      scheduled: timed.get(term) ?? [],
      after: scheduled.get(term) ?? null,
      pending: session?.pending ?? 0,
      hasContext: session?.firstPrompt !== undefined,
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
    const off = key.split("\0").flatMap(id => {
      let previous = agentRow(id);
      return [
        terminals.subscribeSession(id, invalidate),
        agents.subscribe(id, () => {
          const next = agentRow(id);
          if (sameAgentRow(previous, next)) return;
          previous = next;
          invalidate();
        }),
      ];
    });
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
