import type {
  MobileConversationSnapshot,
  MobileTerminalSnapshot,
  MobileUsageQuotaSnapshot,
  MobileWorkspaceSnapshot,
} from "./ipc";
import type { AgentStatus } from "./agents/types";
import { agentModelMenu, type AgentModelCatalog } from "./agentModelMenu";
import type { MobileSlashCommandSnapshot } from "./ipc";
import type { AgentItem } from "./agents/types";
import type { MobileAgentActivitySnapshot } from "./ipc";
import type { Quota } from "./usage";

// The relay accepts up to 320,000 base64url ciphertext characters. Keeping the
// serialized workspace below this smaller budget leaves room for AES-GCM,
// base64 expansion, and the relay request envelope.
export const MOBILE_WORKSPACE_SNAPSHOT_BUDGET_BYTES = 220_000;
export const MOBILE_WORKSPACE_CONVERSATION_BUDGET_BYTES = 180_000;

/** Share the actual provider choices with mobile, including guided arguments. */
export function mobileSlashCommands(session: AgentModelCatalog | null | undefined): MobileSlashCommandSnapshot[] {
  if (!session) return [];
  const { choice, effort: selectedEffort, efforts, commands } = agentModelMenu(session);
  const priority = (name: string) => name === "/new" ? 0 : name === "/model" ? 1 : name === "/effort" ? 2 : 3;
  return [...commands]
    .sort((a, b) => priority(a.name) - priority(b.name))
    .slice(0, 64)
    .map((command) => ({
      name: command.name.slice(0, 80),
      description: command.description.slice(0, 180),
      ...(command.name === "/model" ? { options: session.models.map((model) => ({
        value: model.id,
        label: model.label || model.id,
        description: model.resolvedModel ?? (model.id !== model.label ? model.id : model.efforts.join(", ")),
        current: choice?.id === model.id,
      })) } : command.name === "/effort" ? { options: efforts.map((effort) => ({
        value: effort, label: effort, description: "Reasoning effort", current: selectedEffort === effort,
      })) } : {}),
    }));
}

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** UTF-8 width, including TextEncoder's replacement for unpaired surrogates. */
function codePointBytes(value: string, index: number): number {
  const code = value.charCodeAt(index);
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = value.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return 4;
  }
  return 3;
}

/** Truncate at a UTF-8 boundary without splitting a surrogate pair. */
export function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let end = 0;
  let bytes = 0;
  while (end < value.length) {
    const width = codePointBytes(value, end);
    if (bytes + width > maxBytes) break;
    bytes += width;
    end += width === 4 ? 2 : 1;
  }
  if (end === value.length) return value;

  // Keep the same boundary behavior for a dangling high surrogate.
  while (end > 0) {
    const last = value.charCodeAt(end - 1);
    if (last < 0xd800 || last > 0xdbff) break;
    end -= 1;
    bytes -= 3;
  }
  const prefix = value.slice(0, end);
  return bytes + 3 <= maxBytes ? `${prefix}\u2026` : prefix;
}

/** Keep the newest terminal screen/scrollback without cutting UTF-8 text. */
export function truncateUtf8Tail(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(value) <= maxBytes) return value;

  const marker = "\u2026\n";
  const markerBytes = 4;
  if (maxBytes < markerBytes) return "";
  const contentBudget = maxBytes - markerBytes;
  let start = value.length;
  let bytes = 0;
  while (start > 0) {
    const index = start - 1;
    // When extending a suffix across a surrogate pair, its low surrogate
    // already contributed three replacement bytes. The complete pair adds one.
    const pointBytes = codePointBytes(value, index);
    const width = pointBytes === 4 ? 1 : pointBytes;
    if (bytes + width > contentBudget) break;
    bytes += width;
    start = index;
  }
  const first = value.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  return `${marker}${value.slice(start)}`;
}

export interface MobileTerminalActivity {
  exited: boolean;
  agent: string | null;
  busy: boolean;
  pendingAgentTurn: boolean;
  structuredStatus: AgentStatus | null;
}

/** Keep the phone payload focused on limits a provider actually reported. */
export function mobileUsageLimits(quotas: readonly Quota[]): MobileUsageQuotaSnapshot[] {
  return quotas
    .filter((quota) => quota.source === "reported" && quota.limits.length > 0)
    .map((quota) => ({
      agent: quota.agent,
      label: quota.label,
      plan: quota.plan,
      limits: quota.limits.map((limit) => ({
        id: limit.id,
        label: limit.label,
        percent: Math.max(0, Math.min(100, limit.percent)),
        resetsAt: limit.resets_at,
        usageHoursLeft: limit.forecast?.usage_hours_left ?? null,
        perHour: limit.forecast?.per_hour ?? null,
        projectedPercent: limit.forecast?.projected_percent ?? null,
        runsOutAt: limit.forecast?.runs_out_at ?? null,
        basis: limit.forecast?.basis ?? null,
      })),
    }));
}

/** Rebuild the compact unified diff used when a provider sent before/after text. */
function mobileChangeDiff(change: Extract<AgentItem, { kind: "tool" }>["changes"][number]): string {
  if (change.diff?.trim()) return change.diff.trim();
  const { before, after } = change;
  if (before === null && after === null) return "";
  if (before === null) return (after ?? "").split("\n").map((line) => `+${line}`).join("\n");
  if (after === null) return before.split("\n").map((line) => `-${line}`).join("\n");

  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  let head = 0;
  while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) {
    head += 1;
  }
  let tail = 0;
  while (
    tail < oldLines.length - head &&
    tail < newLines.length - head &&
    oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]
  ) {
    tail += 1;
  }
  return [
    "@@",
    ...oldLines.slice(Math.max(0, head - 2), head).map((line) => ` ${line}`),
    ...oldLines.slice(head, oldLines.length - tail).map((line) => `-${line}`),
    ...newLines.slice(head, newLines.length - tail).map((line) => `+${line}`),
    ...oldLines.slice(oldLines.length - tail, oldLines.length - Math.max(0, tail - 2)).map((line) => ` ${line}`),
  ].join("\n");
}

/**
 * Translate desktop process state into honest mobile language.
 *
 * A persistent raw agent keeps a child process open while it waits at its
 * prompt. That is an idle terminal, not a thinking agent. Structured startup
 * is also its own state so opening an agent UI never looks like a submitted
 * turn.
 */
export function mobileTerminalStatus(
  activity: MobileTerminalActivity,
): MobileTerminalSnapshot["status"] {
  const status = activity.structuredStatus;
  if (status) {
    if (status === "starting") return "starting";
    if (status === "working") return "working";
    if (status === "waiting") return "waiting";
    if (status === "exited" || status === "error") return status;
    return "idle";
  }
  if (activity.exited) return "exited";
  if (activity.agent) return activity.pendingAgentTurn ? "working" : "idle";
  return activity.busy ? "working" : "idle";
}

/**
 * Mirror the desktop Inbox for the phone. A finished reply whose background
 * process is still running stays in Running unless Settings sends it to the
 * Inbox, exactly like the desktop sidebar.
 */
export function mobileInboxMembership(thread: {
  status: MobileTerminalSnapshot["status"];
  backgroundWait: boolean;
  unread: boolean;
  reviewed: boolean;
  backgroundWaitInInbox: boolean;
}): boolean {
  if (thread.status === "waiting" || thread.status === "error") return true;
  if (thread.status === "working" || thread.status === "starting") return false;
  if (thread.backgroundWait && thread.status !== "exited") return thread.backgroundWaitInInbox;
  return thread.unread || thread.reviewed;
}

/**
 * The desktop sidebar's Inbox countdown for one thread. `until` is null while
 * the thread is still open on the desktop, which keeps the pie full.
 */
export function mobileInboxReview(thread: {
  inbox: boolean;
  status: MobileTerminalSnapshot["status"];
  backgroundWait: boolean;
  unread: boolean;
  reviewUntil: number | undefined;
  spanMs: number;
}): MobileTerminalSnapshot["inboxReview"] {
  const { reviewUntil } = thread;
  if (!thread.inbox || thread.unread || thread.status !== "idle" || thread.backgroundWait) return undefined;
  if (reviewUntil === undefined || !(thread.spanMs > 0) || Number.isNaN(reviewUntil)) return undefined;
  return { until: Number.isFinite(reviewUntil) ? reviewUntil : null, spanMs: thread.spanMs };
}

const mobileActivityCache = new WeakMap<
  readonly AgentItem[],
  Map<number, MobileAgentActivitySnapshot[]>
>();

/**
 * Flatten the provider's live transcript chrome into a compact phone-friendly
 * activity feed. Final assistant prose stays in `conversation`; this list is
 * only the step-by-step work that used to be visible on desktop alone.
 */
export function mobileAgentActivity(
  items: readonly AgentItem[],
  limit = 20,
): MobileAgentActivitySnapshot[] {
  const boundedLimit = Math.max(0, limit);
  const cachedByLimit = mobileActivityCache.get(items);
  const cached = cachedByLimit?.get(boundedLimit);
  if (cached) return cached.slice();
  const activity: MobileAgentActivitySnapshot[] = [];
  for (const item of items) {
    if (item.kind === "thinking") {
      const text = item.text.trim();
      if (text) {
        activity.push({
          id: item.id,
          at: item.at,
          kind: "thinking",
          title: "Reasoning",
          detail: truncateUtf8(text, 1_200),
          command: null,
          changes: [],
          status: item.streaming ? "running" : "done",
        });
      }
    } else if (item.kind === "tool") {
      activity.push({
        id: item.id,
        at: item.at,
        kind: "tool",
        title: truncateUtf8(item.title.trim() || item.name, 240),
        detail: truncateUtf8(item.output.trim(), 1_200) || null,
        command: truncateUtf8((item.command || "").trim(), 1_200) || null,
        changes: item.changes.slice(-3).map((change) => ({
          path: truncateUtf8(change.path, 360),
          insertions: change.insertions,
          deletions: change.deletions,
          diff: truncateUtf8(mobileChangeDiff(change), 2_400) || null,
        })),
        status:
          item.status === "error"
            ? "error"
            : item.status === "running" || item.status === "pending"
              ? item.status
              : "done",
      });
    } else if (item.kind === "plan") {
      const steps = item.steps.map((step) => ({
        text: truncateUtf8(step.text.trim(), 320),
        status: step.status,
      })).filter((step) => step.text.length > 0);
      const current = steps.find((step) => step.status === "running");
      const allDone = steps.length > 0 && steps.every((step) => step.status === "done");
      activity.push({
        id: item.id,
        at: item.at,
        kind: "plan",
        title: current?.text ?? (allDone ? "Tasks completed" : "Task plan"),
        detail: null,
        command: null,
        changes: [],
        planType: item.planType ?? "tasks",
        steps,
        status: current ? "running" : allDone ? "done" : "pending",
      });
    }
  }
  const bounded = activity.slice(-boundedLimit);
  let latestPlan: MobileAgentActivitySnapshot | undefined;
  for (let index = activity.length - 1; index >= 0; index -= 1) {
    if (activity[index].kind === "plan") {
      latestPlan = activity[index];
      break;
    }
  }
  if (
    boundedLimit > 0 &&
    latestPlan &&
    !bounded.some((item) => item.id === latestPlan.id)
  ) {
    bounded.shift();
    bounded.unshift(latestPlan);
  }
  let map = cachedByLimit;
  if (!map) {
    map = new Map();
    mobileActivityCache.set(items, map);
  }
  map.set(boundedLimit, bounded);
  return bounded.slice();
}

type ConversationRef = {
  terminal: { conversation: MobileConversationSnapshot[] };
  message: MobileConversationSnapshot;
};

function conversationRefs(snapshot: MobileWorkspaceSnapshot): ConversationRef[] {
  return snapshot.projects.flatMap((project) =>
    project.terminals.flatMap((terminal) =>
      terminal.conversation.map((message) => ({ terminal, message })),
    ),
  );
}

function terminalOutputRefs(snapshot: MobileWorkspaceSnapshot): MobileTerminalSnapshot[] {
  return snapshot.projects.flatMap((project) =>
    project.terminals.filter((terminal) => Boolean(terminal.terminalOutput)),
  );
}

function terminalMetadataRefs(snapshot: MobileWorkspaceSnapshot): MobileTerminalSnapshot[] {
  return snapshot.projects.flatMap((project) => project.terminals);
}

function fitTextField(
  serialized: string,
  get: () => string | null,
  set: (value: string) => void,
  snapshot: MobileWorkspaceSnapshot,
  budgetBytes: number,
): string {
  if (utf8ByteLength(serialized) <= budgetBytes) return serialized;
  const value = get();
  if (!value) return serialized;
  const excess = utf8ByteLength(serialized) - budgetBytes;
  const nextValue = truncateUtf8(value, Math.max(0, utf8ByteLength(value) - excess));
  set(nextValue);
  return JSON.stringify(snapshot);
}

/**
 * Keep the snapshot below the encrypted payload budget after JSON escaping.
 * The snapshot is freshly built by the sync effect, so trimming it in place
 * does not mutate workspace state or affect the desktop UI.
 */
export function fitMobileWorkspaceSnapshot(
  snapshot: MobileWorkspaceSnapshot,
  budgetBytes = MOBILE_WORKSPACE_SNAPSHOT_BUDGET_BYTES,
): MobileWorkspaceSnapshot {
  let serialized = JSON.stringify(snapshot);
  let totalBytes = utf8ByteLength(serialized);
  if (totalBytes <= budgetBytes) {
    return snapshot;
  }

  const remeasure = () => {
    serialized = JSON.stringify(snapshot);
    totalBytes = utf8ByteLength(serialized);
  };

  // Terminal output is a rolling tail and can be discarded from the front.
  // Preserve structured conversation history until those volatile buffers
  // have given up as much room as they can.
  for (const terminal of terminalOutputRefs(snapshot)) {
    if (totalBytes <= budgetBytes) break;
    const output = terminal.terminalOutput ?? "";
    const currentBytes = utf8ByteLength(output);
    const excess = totalBytes - budgetBytes;
    terminal.terminalOutput = truncateUtf8Tail(output, Math.max(0, currentBytes - excess));
    if (!terminal.terminalOutput) delete terminal.terminalOutput;
    remeasure();
  }

  const terminals = terminalMetadataRefs(snapshot);
  const byFocus = [...terminals].sort(
    (a, b) => Number(Boolean(a.experience?.focused)) - Number(Boolean(b.experience?.focused)),
  );

  // Drop duplicate/reconstructable activity and long slash-command catalogs on
  // unfocused panes first so the focused conversation preserves full history.
  if (totalBytes > budgetBytes) {
    for (const terminal of byFocus) {
      if (totalBytes <= budgetBytes) break;
      if (terminal.experience?.focused) continue;
      if (terminal.activity.length > 0) {
        totalBytes -= utf8ByteLength(JSON.stringify(terminal.activity));
        terminal.activity = [];
      }
      if (totalBytes <= budgetBytes) break;
      while (terminal.commands.length > 3 && totalBytes > budgetBytes) {
        const popped = terminal.commands.pop();
        if (popped) totalBytes -= utf8ByteLength(JSON.stringify(popped)) + 1;
      }
    }
    remeasure();
  }

  // Keep the selected model, even near the end of a large catalog.
  // The former 80-option cap now applies only under budget pressure.
  const trimModelOptions = (minKeep: number) => {
    if (totalBytes <= budgetBytes) return;
    for (const terminal of byFocus) {
      if (totalBytes <= budgetBytes) break;
      const models = terminal.commands.find(command => command.name === "/model")?.options;
      if (!models || models.length <= minKeep) continue;
      const current = models.findIndex(model => model.current);
      if (current >= minKeep) models.unshift(...models.splice(current, 1));
      while (models.length > minKeep && totalBytes > budgetBytes) {
        totalBytes -= utf8ByteLength(JSON.stringify(models.pop())) + 1;
      }
    }
    remeasure();
  };
  trimModelOptions(80);

  // Rich transcripts on unopened panes yield before the focused conversation.
  // Decrement bytes incrementally to avoid O(N^2) JSON.stringify during trimming.
  if (totalBytes > budgetBytes) {
    const experiences = byFocus
      .map(terminal => terminal.experience)
      .filter((value): value is NonNullable<typeof value> => !!value);
    for (const experience of experiences) {
      if (totalBytes <= budgetBytes) break;
      const minKeep = experience.focused ? 2 : 1;
      while (experience.items.length > minKeep && totalBytes > budgetBytes) {
        const removed = experience.items.shift();
        if (removed) {
          totalBytes -= utf8ByteLength(JSON.stringify(removed)) + 1;
          if (typeof experience.startIndex === "number") experience.startIndex += 1;
        }
      }
      if (totalBytes <= budgetBytes) remeasure();
    }
    if (totalBytes > budgetBytes) remeasure();
  }

  for (const ref of conversationRefs(snapshot)) {
    if (totalBytes <= budgetBytes) break;
    const currentBytes = utf8ByteLength(ref.message.text);
    const excess = totalBytes - budgetBytes;
    const nextText = truncateUtf8(ref.message.text, Math.max(0, currentBytes - excess));
    ref.message.text = nextText;
    if (!nextText) {
      ref.terminal.conversation = ref.terminal.conversation.filter(
        (message) => message !== ref.message,
      );
    }
    remeasure();
  }

  // Pending questions are part of the workspace envelope too. Preserve their
  // identities and answer labels, but let verbose previews and explanations
  // yield space so one large permission cannot block every mobile update.
  if (totalBytes > budgetBytes) {
    for (const terminal of terminals) {
      const permission = terminal.permission;
      if (!permission) continue;
      for (const question of permission.questions) {
        for (const option of question.options) {
          serialized = fitTextField(
            serialized,
            () => option.preview,
            (value) => { option.preview = value; },
            snapshot,
            budgetBytes,
          );
          serialized = fitTextField(
            serialized,
            () => option.description,
            (value) => { option.description = value; },
            snapshot,
            budgetBytes,
          );
        }
      }
    }
    totalBytes = utf8ByteLength(serialized);
  }

  // Remaining agent activity and completion catalogs are reconstructable on the
  // next publish. Trim them round-robin if the envelope is still above budget.
  if (totalBytes > budgetBytes) {
    let changed = true;
    while (changed && totalBytes > budgetBytes) {
      changed = false;
      for (const terminal of byFocus) {
        if (terminal.activity.length > 0) {
          const removed = terminal.activity.shift();
          if (removed) totalBytes -= utf8ByteLength(JSON.stringify(removed)) + 1;
          changed = true;
        }
        if (totalBytes <= budgetBytes) break;
      }
    }
    remeasure();
    changed = true;
    while (changed && totalBytes > budgetBytes) {
      changed = false;
      for (const terminal of byFocus) {
        // /new, /model, and /effort were sorted to the front by the publisher.
        if (terminal.commands.length > 3) {
          const popped = terminal.commands.pop();
          if (popped) totalBytes -= utf8ByteLength(JSON.stringify(popped)) + 1;
          changed = true;
        }
        if (totalBytes <= budgetBytes) break;
      }
    }
    remeasure();
  }

  trimModelOptions(1);

  // Keep permission controls actionable as a last resort by retaining ids,
  // labels, and option structure while shortening their remaining prose.
  if (totalBytes > budgetBytes) {
    for (const terminal of terminals) {
      const permission = terminal.permission;
      if (!permission) continue;
      serialized = fitTextField(
        serialized,
        () => permission.detail,
        (value) => { permission.detail = value; },
        snapshot,
        budgetBytes,
      );
      serialized = fitTextField(
        serialized,
        () => permission.command,
        (value) => { permission.command = value; },
        snapshot,
        budgetBytes,
      );
      serialized = fitTextField(
        serialized,
        () => permission.title,
        (value) => { permission.title = value; },
        snapshot,
        budgetBytes,
      );
      for (const question of permission.questions) {
        serialized = fitTextField(
          serialized,
          () => question.question,
          (value) => { question.question = value; },
          snapshot,
          budgetBytes,
        );
        serialized = fitTextField(
          serialized,
          () => question.header,
          (value) => { question.header = value; },
          snapshot,
          budgetBytes,
        );
      }
    }
    totalBytes = utf8ByteLength(serialized);
  }
  // If unusually large project metadata remains, drop the oldest conversation
  // rows as a final safeguard. Normal snapshots fit in the first pass.
  if (totalBytes > budgetBytes) {
    for (const ref of conversationRefs(snapshot)) {
      if (totalBytes <= budgetBytes) break;
      ref.terminal.conversation = ref.terminal.conversation.filter(
        (message) => message !== ref.message,
      );
      remeasure();
    }
  }

  return snapshot;
}
