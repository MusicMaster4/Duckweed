import type { SubagentSummary } from "./subagents";
import type { AgentItem, SubagentMessage, ToolItem } from "./types";

export interface SubagentInteraction {
  id: string;
  from: string;
  to: string;
  at: number;
  text: string;
  kind: "message" | "assignment" | "result";
}

/** Claude Code and ACP providers use different names for the same fields. */
export function readSubagentMessage(
  name: string,
  input: Record<string, unknown> | null,
): SubagentMessage | undefined {
  if (!input || !/^(?:run\s+)?send_?message\b/i.test(name)) return;
  if (input.type !== undefined && input.type !== "message") return;
  const recipient = input.to ?? input.recipient ?? input.Recipient;
  const text = input.message ?? input.content ?? input.Message;
  if (typeof recipient !== "string" || !recipient.trim() || recipient.trim() === "*") return;
  if (typeof text !== "string" || !text.trim()) return;
  return { recipients: [recipient.trim()], text: text.trim() };
}

// Older Codex transcripts kept the routing information only in the fixed
// output template. Never search arbitrary assistant or tool text for sends.
function legacyMessage(item: ToolItem): SubagentMessage | undefined {
  if (item.name === "collab/message") {
    const path = /^Messaged (\/root\/\S+)$/.exec(item.title)?.[1];
    if (path) return { recipients: [path], text: "" };
  }
  if (!/^collab\/(sendInput|sendMessage|followupTask)$/.test(item.name)) return;
  const match = /^(?:Model: [^\r\n]+\r?\n)?Threads: ([^\r\n]+)\r?\nPrompt: ([\s\S]+)/.exec(item.output);
  if (!match) return;
  const recipients = match[1].split(", ");
  const lines = match[2].split(/\r?\n/);
  while (lines.length > 1 && recipients.some(id => lines.at(-1)!.startsWith(id + " \u00b7 "))) lines.pop();
  return { recipients, text: lines.join("\n").trim() };
}

function resultFor(worker: SubagentSummary) {
  let last: AgentItem | undefined;
  for (let index = worker.items.length - 1; index >= 0; index--) {
    const item = worker.items[index];
    if (item.kind === "notice" || item.kind === "plan") continue;
    last = item;
    break;
  }
  const final = last?.kind === "assistant" && !last.streaming ? last : undefined;
  const log = worker.item.name.startsWith("collab/") || worker.item.name === "subagent";
  const output = worker.output.trim();
  const launched = /^(?:Async agent launched successfully|Agent launched in background|Created the following subagent:)/i.test(output);
  return {
    text: worker.item.subagent?.result?.trim() || (!log && !launched && output) || final?.text.trim(),
    at: worker.item.completedAt ?? final?.at ?? worker.startedAt,
  };
}

/**
 * Project protocol evidence onto the current graph. Both endpoints are call
 * IDs, or "root" for the main agent. A shared display label is never an ID.
 */
export function subagentInteractions(
  items: AgentItem[],
  fleet: SubagentSummary[],
): SubagentInteraction[] {
  if (!fleet.length) return [];
  const aliases = new Map<string, string | null>();
  const parents = new Map<string, string>();
  function register(alias: string | null | undefined, callId: string) {
    if (!alias) return;
    aliases.set(alias, aliases.has(alias) && aliases.get(alias) !== callId ? null : callId);
  }
  for (const alias of ["root", "/root", "/", "team-lead"]) register(alias, "root");
  for (const worker of fleet) {
    const meta = worker.item.subagent;
    register(worker.callId, worker.callId);
    register(worker.threadId, worker.callId);
    register(meta?.taskId, worker.callId);
    register(meta?.agentPath, worker.callId);
    if (worker.role?.startsWith("/root/")) register(worker.role, worker.callId);
    for (const child of worker.items) {
      if (child.kind === "tool" && child.tool === "task") parents.set(child.callId, worker.callId);
    }
  }

  const interactions = new Map<string, SubagentInteraction>();
  function messages(transcript: AgentItem[], owner: string) {
    for (const item of transcript) {
      if (item.kind !== "tool" || item.status !== "done") continue;
      const sent = item.subagentMessage ?? legacyMessage(item);
      if (!sent) continue;
      const from = sent.sender ? aliases.get(sent.sender) : owner;
      if (!from) continue;
      for (const recipient of sent.recipients) {
        const to = aliases.get(recipient);
        if (!to || from === to) continue;
        const id = JSON.stringify(["message", from, item.callId, to]);
        interactions.set(id, { id, from, to, at: item.at, kind: "message", text: sent.text });
      }
    }
  }

  for (const worker of fleet) {
    const child = worker.callId;
    const parent = aliases.get(worker.parentCallId ?? parents.get(child) ?? "root");
    if (!parent || parent === child) continue;
    if (worker.prompt) {
      const id = "assignment:" + child;
      interactions.set(id, {
        id, from: parent, to: child, at: worker.startedAt, text: worker.prompt, kind: "assignment",
      });
    }
    if (worker.status === "done") {
      const { text, at } = resultFor(worker);
      if (text) {
        const id = "result:" + child;
        interactions.set(id, { id, from: child, to: parent, at, text, kind: "result" });
      }
    }
  }
  messages(items, "root");
  for (const worker of fleet) messages(worker.items, worker.callId);
  const order = { assignment: 0, message: 1, result: 2 };
  return [...interactions.values()].sort((a, b) => a.at - b.at || order[a.kind] - order[b.kind]);
}
