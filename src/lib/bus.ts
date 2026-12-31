/** Tiny typed event bus for cross-component nudges. */

type Events = {
  "agent:map": { termId: string; callId?: string };
  /** Focus a subagent inside its thread and show the agent list. */
  "agent:open": { termId: string; callId: string };
  "thread:open": import("./threads").ThreadRequest;
  "thread:schedule": { termId: string; right: number; bottom: number };
  "thread:provider": { termId: string; agent: import("./agents/types").AgentId };
  "thread:sent": { termId: string };
  /** Ask an interrupted thread to pick its work back up. */
  "thread:continue": { termId: string };
  "thread:search": undefined;
  /** Start editing the title of the thread shown in the header. */
  "thread:rename": { termId: string };
  "pane:search": { leafId: string };
  /** Switch to the tab that owns this terminal and select its pane. */
  "term:reveal": { termId: string };
  /** Show a local file in the popup editor, optionally at a line. */
  "file:open": { path: string; line?: number };
  /** Insert prompt-template text into one exact terminal or agent composer. */
  "term:insert-prompt": { termId: string; text: string };
  /** Clear a draft after an app-level delayed send was confirmed. */
  "term:clear-draft": { termId: string };
};

type Handler<K extends keyof Events> = (payload: Events[K]) => void;

const handlers = new Map<keyof Events, Set<(payload: never) => void>>();

export function on<K extends keyof Events>(event: K, handler: Handler<K>): () => void {
  let set = handlers.get(event);
  if (!set) {
    set = new Set();
    handlers.set(event, set);
  }
  set.add(handler as (payload: never) => void);
  return () => set.delete(handler as (payload: never) => void);
}

export function emit<K extends keyof Events>(event: K, payload: Events[K]): void {
  const set = handlers.get(event);
  if (!set) return;
  for (const handler of [...set]) (handler as Handler<K>)(payload);
}
