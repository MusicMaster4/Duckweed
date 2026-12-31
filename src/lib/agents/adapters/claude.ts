import {
  asArray,
  asRecord,
  asString,
  imagePayloadBase64,
  oneLine,
  parseJson,
  type AdapterContext,
  type AgentAdapter,
  type ClaudeSubagentSnapshot,
} from "../adapter";
import {
  goalAfterCommand,
  goalAfterProviderText,
  goalResponseFailed,
} from "../goal";
import type { AgentLaunch } from "../launch";
import { ClaudeShellWatch } from "./claudeShell";
import { promptTextWithLocalSkills } from "../localSkills";
import { fallbackModels } from "../slashCatalog";
import { readSubagentMessage } from "../subagentInteractions";
import { effortLevels, matchEffort } from "../modelCatalog";
import {
  effortsFor,
  findModelChoice,
  shortModelLabel,
  makeChange,
  toolKind,
  type AgentAccessMode,
  type AgentFileChange,
  type AgentGoal,
  type AgentItem,
  type AgentModelChoice,
  type AgentExtension,
  type AgentPrompt,
  type AgentQuestionItem,
  type AgentSideQuestion,
  type AgentPlanStep,
  type AgentRuntimeTask,
  type SubagentMeta,
  type ToolStatus,
} from "../types";

/**
 * Claude Code's `stream-json` mode.
 *
 * The CLI reads one Anthropic-shaped user message per line and writes back the
 * raw streaming events plus a few wrappers of its own. Two channels matter:
 * `stream_event` carries the partial deltas that make the UI feel live, and
 * the `assistant` / `user` messages carry the settled version of the same
 * content — tool inputs arrive complete there, which is where titles and diffs
 * come from. Permission prompts ride the control protocol on the same stream,
 * and so do the questions Claude asks the user (see {@link QUESTION_TOOL}).
 *
 * Slash commands are plain user messages: the CLI intercepts leading-`/`
 * text itself, answers with a synthetic assistant message (`model` is the
 * literal string `"<synthetic>"`), and closes with a `result` frame — no
 * model tokens involved (verified against claude 2.1). The one exception is
 * `/model <id>`, which we route through the `set_model` control request so
 * the header learns the new model from a structured ACK rather than by
 * parsing the CLI's friendly confirmation sentence. `/btw` and `/side` also use the
 * dedicated `side_question` control request so it can run without interrupting
 * or entering the main transcript. That request is one-shot, so follow-ups in
 * an open side chat carry the earlier side exchanges inside the question.
 */

interface SideConversationState {
  id: string;
  command: "/btw" | "/side";
  turns: AgentSideQuestion[];
}

/** Side exchanges replayed into a follow-up, newest kept when trimming. */
const SIDE_HISTORY_TURNS = 12;
const SIDE_HISTORY_CHARS = 24_000;

/**
 * Claude's `side_question` request has no thread of its own, so a follow-up
 * restates the earlier answered exchanges of the same side chat before the
 * new question. The first question goes out unchanged.
 */
export function sideFollowupQuestion(turns: AgentSideQuestion[], question: string): string {
  const answered = turns.filter((turn) => turn.status === "answered" && turn.answer.trim());
  if (answered.length === 0) return question;
  const blocks: string[] = [];
  let size = 0;
  for (const turn of answered.slice(-SIDE_HISTORY_TURNS).reverse()) {
    const block = `User: ${turn.question}\n\nAssistant: ${turn.answer}`;
    if (blocks.length > 0 && size + block.length > SIDE_HISTORY_CHARS) break;
    blocks.unshift(block);
    size += block.length;
  }
  return [
    "This continues an ongoing side conversation. Earlier exchanges in this side conversation:",
    blocks.join("\n\n---\n\n"),
    `Follow-up question:\n${question}`,
  ].join("\n\n");
}

interface ToolCall {
  name: string;
  /** Accumulated `input_json_delta` text, parsed once the block closes. */
  partialInput: string;
  runInBackground?: boolean;
}

interface ShellTimeout {
  callId: string;
  expectedStart: number;
}

interface TrackedTask {
  id: string;
  text: string;
  status: AgentPlanStep["status"];
}

interface TrackedWorkflow {
  callId: string;
  taskId: string | null;
  name: string;
  summary: string;
  phases: string[];
  status: "launching" | "running" | "completed" | "failed" | "stopped";
  /** Claude itself reported the end, so later frames are only stragglers. */
  ended?: boolean;
  /** Agents the script started, by the call id of their transcript row. */
  agents?: Record<string, WorkflowAgent>;
}

interface WorkflowAgent {
  /** 1-based position in `phases`, or 0 when the script named no phase. */
  phase: number;
  status: ToolStatus;
  /** What the row last showed. Every snapshot repeats all agents. */
  shown: string;
}

type GoalToolAction = "create" | "get" | "update";

const CLAUDE_TASK_TOOLS = new Set([
  "taskcreate",
  "taskupdate",
  "tasklist",
  "taskget",
]);

function isClaudeTaskTool(name: string): boolean {
  return CLAUDE_TASK_TOOLS.has(name.toLowerCase());
}

/**
 * Goal controls can arrive as bare tool names or namespaced MCP tools such as
 * `mcp__functions__create_goal`. Match the stable suffix so Claudex mirrors
 * provider-owned goal state regardless of how the tool is exposed.
 */
function goalToolAction(name: string): GoalToolAction | null {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  for (const action of ["create", "get", "update"] as const) {
    if (
      normalized === `${action}_goal` ||
      normalized.endsWith(`_${action}_goal`)
    ) {
      return action;
    }
  }
  return null;
}

function goalStatus(value: unknown): AgentGoal["status"] | null {
  const normalized = asString(value)
    ?.trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  switch (normalized) {
    case "active":
      return "active";
    case "paused":
      return "paused";
    case "blocked":
      return "blocked";
    case "complete":
    case "completed":
    case "achieved":
      return "complete";
    case "usagelimited":
      return "usageLimited";
    case "budgetlimited":
      return "budgetLimited";
    default:
      return null;
  }
}

function goalFromToolOutput(
  current: AgentGoal | null,
  output: string,
): AgentGoal | null | undefined {
  const root = asRecord(parseJson(output));
  if (root && "goal" in root && root.goal === null) return null;
  const record = asRecord(root?.goal) ?? root;
  const objective = asString(record?.objective)?.trim() || null;
  const status = goalStatus(record?.status);
  if (record && (objective || status)) {
    return {
      objective: objective ?? current?.objective ?? null,
      status: status ?? current?.status ?? "active",
    };
  }
  return goalAfterProviderText(current, output);
}

function taskStatus(value: unknown): AgentPlanStep["status"] {
  const status = asString(value)?.toLowerCase();
  if (status === "completed" || status === "done") return "done";
  if (status === "in_progress" || status === "running") return "running";
  return "pending";
}

function parseTaskList(output: string): TrackedTask[] | null {
  if (/^\s*No tasks found\s*$/i.test(output)) return [];
  const tasks: TrackedTask[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*#(\S+)\s+\[([^\]]+)\]\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    tasks.push({
      id: match[1],
      text: match[3],
      status: taskStatus(match[2]),
    });
  }
  return tasks.length ? tasks : null;
}

function parseTaskGet(output: string): TrackedTask | null {
  const heading = /^\s*Task #(\S+):\s*(.+?)\s*$/m.exec(output);
  const status = /^\s*Status:\s*(.+?)\s*$/m.exec(output);
  if (!heading) return null;
  return {
    id: heading[1],
    text: heading[2],
    status: taskStatus(status?.[1]),
  };
}

function batchTasks(input: Record<string, unknown>): Array<{
  text: string;
  status: AgentPlanStep["status"];
}> {
  const raw = input.tasks;
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  return asArray(parsed)
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) => ({
      text:
        asString(entry.subject)?.trim() ??
        asString(entry.content)?.trim() ??
        asString(entry.description)?.trim() ??
        "",
      status: taskStatus(entry.status),
    }))
    .filter((entry) => entry.text);
}

function decodedJsString(value: string): string {
  return value
    .replace(/\\(['"`\\])/g, "$1")
    .replace(/\\n/g, " ")
    .trim();
}

/**
 * Dynamic workflows carry their display metadata in the JavaScript passed to
 * the Workflow tool. Read only the small `meta` prelude, never evaluate it.
 */
function workflowMeta(input: Record<string, unknown>): {
  name: string;
  summary: string;
  phases: string[];
} {
  const script = asString(input.script) ?? "";
  const metaStart = script.search(/\bexport\s+const\s+meta\s*=/);
  const afterMeta = metaStart >= 0 ? script.slice(metaStart) : script;
  const metaEnd = afterMeta.search(/\n\s*}\s*\n/);
  const meta = metaEnd >= 0 ? afterMeta.slice(0, metaEnd + 2) : afterMeta.slice(0, 8_000);
  const capture = (key: string): string => {
    const match = new RegExp(`\\b${key}\\s*:\\s*(['"\`])([\\s\\S]*?)\\1`).exec(meta);
    return match ? decodedJsString(match[2]) : "";
  };
  const phases = [
    ...meta.matchAll(/\btitle\s*:\s*(['"`])([\s\S]*?)\1/g),
  ]
    .map((match) => decodedJsString(match[2]))
    .filter(Boolean);

  // Older scripts may omit `meta.phases` but still call phase("...").
  if (!phases.length) {
    for (const match of script.matchAll(/\bphase\s*\(\s*(['"`])([\s\S]*?)\1\s*\)/g)) {
      const title = decodedJsString(match[2]);
      if (title && !phases.includes(title)) phases.push(title);
    }
  }

  return {
    name: capture("name") || "Workflow",
    summary: capture("description"),
    phases,
  };
}

function workflowSteps(
  workflow: TrackedWorkflow,
  status: "running" | "completed",
): AgentPlanStep[] {
  const phases = workflow.phases.length ? workflow.phases : [workflow.summary || workflow.name];
  const agents = Object.values(workflow.agents ?? {});
  // Scripts only create a phase's agents on reaching it. Phases can overlap,
  // so an earlier one with a working agent is still running.
  const current = agents.reduce((latest, agent) => Math.max(latest, agent.phase), 1);
  return phases.map((text, index) => {
    const phase = index + 1;
    const active = agents.some((agent) =>
      agent.phase === phase && (agent.status === "running" || agent.status === "pending"));
    return {
      text,
      status:
        status === "completed" || (phase < current && !active)
          ? ("done" as const)
          : phase <= current
            ? ("running" as const)
            : ("pending" as const),
    };
  });
}

/**
 * A readable version of an agent's result preview. Agents with a schema return
 * JSON that Claude cuts short, so take the first text field without parsing it.
 */
function workflowResultText(preview: string): string {
  const field = /^\s*\{\s*"[^"]+"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(preview)?.[1];
  const text = field ? asString(parseJson(`{"text":"${field}"}`)?.text) : null;
  return text?.trim() ? text : preview;
}

function workflowAgentRow(entry: Record<string, unknown>): {
  status: ToolStatus;
  output: string;
  subagent: SubagentMeta;
} {
  const state = asString(entry.state)?.toLowerCase() ?? "";
  const status: ToolStatus =
    state === "done" || state === "completed"
      ? "done"
      : /^(?:error|failed|stopped|killed|cancell?ed|skipped)$/.test(state)
        ? "error"
        : typeof entry.startedAt === "number"
          ? "running"
          : "pending";
  const output =
    status === "done"
      ? workflowResultText(asString(entry.resultPreview) ?? "")
      : status === "error"
        ? asString(entry.error) ?? ""
        : "";
  const lastTool = asString(entry.lastToolName);
  const lastToolSummary = asString(entry.lastToolSummary);
  const activity =
    status === "pending"
      ? "Waiting to start"
      : status === "running"
        ? lastTool
          ? oneLine(lastToolSummary ? `${lastTool}: ${lastToolSummary}` : `Using ${lastTool}`)
          : "Working"
        : oneLine(output.split(/\r?\n/).find((line) => line.trim()) ?? "") ||
          (status === "done" ? "Delegated work completed" : "Delegated work failed");
  const role = asString(entry.agentType);
  const model = asString(entry.model);
  const prompt = asString(entry.promptPreview);
  return {
    status,
    output,
    subagent: {
      label: asString(entry.label)?.trim() || `Agent ${entry.index}`,
      activity,
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      ...(prompt ? { prompt } : {}),
    },
  };
}

function workflowLaunch(
  frame: Record<string, unknown>,
  output: string,
): {
  taskId: string;
  name: string;
  summary: string;
} | null {
  const result =
    asRecord(frame.toolUseResult) ??
    asRecord(frame.tool_use_result) ??
    asRecord(frame.tool_result);
  const status = asString(result?.status);
  const taskType = asString(result?.taskType) ?? asString(result?.task_type);
  const launched =
    status === "async_launched" ||
    taskType === "local_workflow" ||
    /Workflow launched in background/i.test(output);
  if (!launched) return null;
  const taskId =
    asString(result?.taskId) ??
    asString(result?.task_id) ??
    /Task ID:\s*(\S+)/i.exec(output)?.[1] ??
    "";
  if (!taskId) return null;
  return {
    taskId,
    name:
      asString(result?.workflowName) ??
      asString(result?.workflow_name) ??
      "",
    summary: asString(result?.summary) ?? "",
  };
}

function backgroundAgentId(
  frame: Record<string, unknown>,
  output: string,
  runInBackground = false,
): string | null | undefined {
  const result =
    asRecord(frame.toolUseResult) ??
    asRecord(frame.tool_use_result) ??
    asRecord(frame.tool_result);
  const resultStatus = asString(result?.status);
  const explicitAsync =
    resultStatus === "async_launched" ||
    resultStatus === "teammate_spawned" ||
    result?.isAsync === true ||
    result?.is_async === true ||
    /Async agent launched successfully|Agent launched in background|Background agent (?:started|launched)/i.test(
      output,
    ) ||
    (runInBackground && resultStatus !== "completed" && !result?.content);
  if (!explicitAsync) return undefined;
  const parsedFromOutput = /(?:agent[_ ]?id|task[_ ]?id):\s*([A-Za-z0-9_.:-]+)/i
    .exec(output)?.[1]
    ?.replace(/[.,;:!?)\]]+$/, "");
  return (
    asString(result?.agentId) ??
    asString(result?.agent_id) ??
    asString(result?.taskId) ??
    asString(result?.task_id) ??
    (parsedFromOutput || null)
  );
}

const ORPHANED_AGENT_OUTPUT =
  "Stopped before reporting back. The process that ran it has ended.";
/** How often background agents marked running are checked against disk. */
const RECONCILE_INTERVAL_MS = 15_000;
// Each transcript tail requires a file read and can return a sizable report.
// Stay below the native command's 64-agent limit and visit every candidate.
const RECONCILE_BATCH_SIZE = 16;
/** Late progress from a finished agent is checked sooner. */
const REVIVAL_CHECK_MS = 3_000;
/** Claude's notification usually lands right after the sidecar is marked finished. */
const FINISHED_GRACE_MS = 20_000;
/** Without a readable sidecar, a final answer must stay final for longer. */
const ENDED_GRACE_MS = 90_000;
/** Quiet time before a turn held open for vanished background work is released. */
const IDLE_TURN_GRACE_MS = 30_000;

/** Claude reports its background timeout as "killed" in the task notification. */
function terminalTaskStatus(value: unknown): "completed" | "failed" | "stopped" | null {
  const status = asString(value)?.trim().toLowerCase();
  if (status === "killed" || status === "cancelled" || status === "canceled") return "stopped";
  return status === "completed" || status === "failed" || status === "stopped" ? status : null;
}

function taskNotification(text: string): {
  taskId: string;
  toolUseId?: string;
  status: "completed" | "failed" | "stopped";
  summary: string;
  result: string;
} | null {
  if (!text.includes("<task-notification>")) return null;
  const taskId = /<task-id>([^<]+)<\/task-id>/i.exec(text)?.[1]?.trim() ?? "";
  const status = terminalTaskStatus(/<status>([^<]+)<\/status>/i.exec(text)?.[1]);
  if (!taskId || !status) return null;
  return {
    taskId,
    toolUseId: /<tool-use-id>([^<]+)<\/tool-use-id>/i.exec(text)?.[1]?.trim(),
    status,
    summary: /<summary>([\s\S]*?)<\/summary>/i.exec(text)?.[1]?.trim() ?? "",
    result: /<result>([\s\S]*?)<\/result>/i.exec(text)?.[1]?.trim() ?? "",
  };
}

/**
 * `AskUserQuestion` is Claude asking the user to decide something, not a tool
 * that needs approving.
 *
 * The CLI routes it through the same `can_use_tool` channel as every other
 * call, and expects the client's permission UI to collect the choices and hand
 * them back on the allowed input. Answering it with a bare "Allow" is what
 * makes the prompt look like it does nothing: the tool runs with no answers in
 * it and Claude learns nothing.
 */
const QUESTION_TOOL = "askuserquestion";

/** Turn a tool's input into the one line that names the call. */
function describeTool(name: string, input: Record<string, unknown>): string {
  // A question reads as the question, not as the name of the tool carrying it.
  if (name.toLowerCase() === QUESTION_TOOL) {
    const questions = asArray(input.questions)
      .map((raw) => asRecord(raw))
      .map((question) => asString(question?.question))
      .filter((text): text is string => text !== null && text.trim() !== "");
    if (questions.length === 1) return oneLine(questions[0]);
    if (questions.length > 1) return `${questions.length} questions for you`;
    return "A question for you";
  }
  const first = (...keys: string[]): string | null => {
    for (const key of keys) {
      const value = input[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    return null;
  };
  if (toolKind(name) === "task") {
    const label = first("description", "subagent_type", "name", "prompt");
    return label ? oneLine(label) : "Subagent";
  }
  if (isClaudeTaskTool(name)) {
    const lower = name.toLowerCase();
    if (lower === "taskcreate") {
      const subject = asString(input.subject)?.trim();
      return subject ? `Create task: ${oneLine(subject)}` : "Create tasks";
    }
    if (lower === "taskupdate") {
      const id = asString(input.taskId)?.trim();
      const status = asString(input.status)?.trim();
      return id
        ? `Update task #${id}${status ? `: ${status.replaceAll("_", " ")}` : ""}`
        : "Update task";
    }
    if (lower === "taskget") {
      const id = asString(input.taskId)?.trim();
      return id ? `Read task #${id}` : "Read task";
    }
    return "Check task list";
  }
  if (name.toLowerCase() === "workflow") {
    const meta = workflowMeta(input);
    return meta.name === "Workflow" ? meta.name : `Workflow · ${meta.name}`;
  }
  const detail =
    first("command", "file_path", "path", "pattern", "query", "url", "description", "prompt") ??
    "";
  return detail ? `${name} · ${oneLine(detail)}` : name;
}

function subagentForTool(
  name: string,
  input: Record<string, unknown>,
): SubagentMeta | undefined {
  if (toolKind(name) !== "task") return undefined;
  const description = asString(input.description)?.trim();
  const role = asString(input.subagent_type)?.trim();
  const prompt = asString(input.prompt)?.trim();
  const label = description || role || asString(input.name)?.trim() || prompt;
  const model = asString(input.model)?.trim();
  const parentCallId = asString(input.parent_tool_use_id)?.trim();
  const agentPath = asString(input.name)?.trim();
  const cwd = asString(input.cwd)?.trim();
  return {
    ...(agentPath ? { agentPath } : {}),
    ...(cwd ? { cwd } : {}),
    ...(label ? { label: oneLine(label, 80) } : {}),
    ...(role ? { role } : {}),
    ...(prompt ? { prompt } : {}),
    ...(model ? { model } : {}),
    ...(parentCallId ? { parentCallId } : {}),
  };
}

/** File edits a tool call is making, as far as its input reveals them. */
function changesFor(name: string, input: Record<string, unknown>): AgentFileChange[] {
  const path = asString(input.file_path) ?? asString(input.path);
  if (!path) return [];
  const lower = name.toLowerCase();

  if (lower === "write") {
    return [makeChange(path, null, asString(input.content) ?? "")];
  }
  if (lower === "edit") {
    const before = asString(input.old_string);
    const after = asString(input.new_string);
    if (before === null && after === null) return [];
    return [makeChange(path, before, after)];
  }
  if (lower === "multiedit") {
    return asArray(input.edits)
      .map((raw) => asRecord(raw))
      .filter((edit): edit is Record<string, unknown> => edit !== null)
      .map((edit) => makeChange(path, asString(edit.old_string), asString(edit.new_string)));
  }
  return [];
}

/** Read the questions out of an `AskUserQuestion` input. */
function questionsFrom(input: Record<string, unknown>): AgentQuestionItem[] {
  return asArray(input.questions)
    .map((raw) => asRecord(raw))
    .filter((question): question is Record<string, unknown> => question !== null)
    .map((question, index) => ({
      id: `q${index}`,
      header: asString(question.header) ?? "",
      question: asString(question.question) ?? "",
      multiSelect: question.multiSelect === true,
      options: asArray(question.options)
        .map((raw) => asRecord(raw))
        .filter((option): option is Record<string, unknown> => option !== null)
        .map((option, optionIndex) => ({
          id: `o${optionIndex}`,
          label: asString(option.label) ?? `Option ${optionIndex + 1}`,
          description: asString(option.description) ?? "",
          preview: asString(option.preview),
        }))
        .filter((option) => option.label),
    }))
    .filter((question) => question.question && question.options.length > 0);
}

/** `TodoWrite` is Claude's plan; lift it out of the tool list into the plan row. */
function planFrom(input: Record<string, unknown>) {
  return asArray(input.todos)
    .map((raw) => asRecord(raw))
    .filter((todo): todo is Record<string, unknown> => todo !== null)
    .map((todo) => ({
      text: asString(todo.content) ?? asString(todo.activeForm) ?? "",
      status:
        todo.status === "completed"
          ? ("done" as const)
          : todo.status === "in_progress"
            ? ("running" as const)
            : ("pending" as const),
    }))
    .filter((step) => step.text);
}

/** Tool results arrive as text, or as blocks that each hold some. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  return asArray(content)
    .map((raw) => {
      const block = asRecord(raw);
      if (!block) return "";
      return asString(block.text) ?? "";
    })
    .filter(Boolean)
    .join("\n");
}

export function createClaudeAdapter(): AgentAdapter {
  /** Content-block index → the item id the deltas belong to. */
  const blocks = new Map<number, { kind: "text" | "thinking" | "tool"; id: string }>();
  const tools = new Map<string, ToolCall>();
  const nestedTools = new Map<
    string,
    {
      name: string;
      title: string;
      command: string | null;
      changes: AgentFileChange[];
    }
  >();
  /** Claude's current task list, independently tracked for the parent and each child. */
  const taskScopes = new Map<string, Map<string, TrackedTask>>();
  /** Provisional rows created before TaskCreate returns the provider task id. */
  const taskCreateKeys = new Map<string, string[]>();
  /** Optimistic TaskUpdate snapshots, restored if Claude reports an error. */
  const taskUpdateUndo = new Map<string, { scope: string; tasks: Map<string, TrackedTask> }>();
  /** Background dynamic workflows remain running after their launch tool returns. */
  const workflowsByCallId = new Map<string, TrackedWorkflow>();
  const workflowCallByTaskId = new Map<string, string>();
  const backgroundAgentCallByTaskId = new Map<string, string>();
  /** Async launch results are acknowledgements, not completed Agent calls. */
  const backgroundAgents = new Map<string, ToolStatus>();
  // Unlike a delegated agent, a shell job can outlive a completed foreground
  // turn. Track it independently so the reply reaches the Inbox immediately.
  const shellTasks = new Map<string, AgentRuntimeTask & { timeout?: ShellTimeout; inferredExit?: boolean }>();
  const shellWatches = new Map<string, ClaudeShellWatch>();
  let foregroundReturned = false;
  /** Root tool calls waiting for a tool_result; settled on turn end or interrupt. */
  const openSyncTools = new Set<string>();
  let latestWorkflowCallId: string | null = null;
  /** Goal state before an optimistic create/update, restored if the tool fails. */
  const goalToolUndo = new Map<string, AgentGoal | null>();
  /** The foreground result arrived, but delegated work still owns the turn. */
  let turnResultPending = false;
  let interruptRequested = false;
  let messageSeq = 0;
  let settledMessageSeq = 0;
  let controlSeq = 0;
  let initializeRequestId: string | null = null;
  let lateInitializeId: string | null = null;
  let initializedAt = 0;
  let catalog: AgentModelChoice[] = [];
  let activeModel: string | null = null;
  let fastMode: "on" | "off" | "cooldown" | null = null;
  let pendingFast: { id: string; enabled: boolean } | null = null;

  function readFastMode(frame: Record<string, unknown>, ctx: AdapterContext) {
    const state = frame.fast_mode_state;
    if (state !== "on" && state !== "off" && state !== "cooldown") return;
    // The SDK requires an explicit session flag to opt in. Other restrictions
    // (e.g. account or organization limits) cannot be lifted by the picker.
    const reason = asString(frame.fast_mode_disabled_reason);
    fastMode = state === "off" && reason && reason !== "sdk_opt_in_required" ? null : state;
    ctx.emit({ type: "session", fastMode });
  }
  let catalogRequest: { id: string; sentAt: number } | null = null;
  /** Claude's own session id, which names its on-disk agent records. */
  let claudeSessionId: string | null = null;
  /** Finished agents that sent progress since, waiting for a disk check. */
  const revivalSuspects = new Set<string>();
  /** When each background agent was last settled, to spot later activity. */
  const settledAt = new Map<string, number>();
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  let reconcileDueAt = 0;
  let reconciling = false;
  let reconcileAgain = false;
  let lastFrameAt = Date.now();
  /** The reconciler settled agents while the parent turn waited on them. */
  let healedHeldTurn = false;
  let disposed = false;

  function backgroundWorkRunning(): boolean {
    return [...backgroundAgents.values()].some((status) => status === "running") ||
      [...workflowsByCallId.values()].some(
        (workflow) => workflow.taskId !== null && workflow.status === "running",
      );
  }

  /**
   * Mirror a Workflow's agents as delegated work.
   *
   * They run inside the script and never appear as Agent calls or nested
   * messages. These snapshots, sent about every ten seconds and whenever an
   * agent starts or ends, are the only live record of them.
   */
  function trackWorkflowAgents(
    workflow: TrackedWorkflow,
    progress: unknown,
    ctx: AdapterContext,
  ): void {
    if (workflow.ended) return;
    const entries = asArray(progress)
      .map(asRecord)
      .filter((entry): entry is Record<string, unknown> => entry !== null);
    if (!entries.length) return;
    const stepsBefore = JSON.stringify(workflowSteps(workflow, "running"));
    const phases = entries
      .filter((entry) => entry.type === "workflow_phase")
      .map((entry) => asString(entry.title)?.trim() ?? "");
    if (phases.length && phases.every(Boolean)) workflow.phases = phases;

    const agents = (workflow.agents ??= {});
    let active = false;
    for (const entry of entries) {
      if (entry.type !== "workflow_agent" || typeof entry.index !== "number") continue;
      const callId = `${workflow.callId}:agent-${entry.index}`;
      const row = workflowAgentRow(entry);
      if (row.status === "running" || row.status === "pending") active = true;
      const shown = JSON.stringify(row);
      const known = agents[callId];
      agents[callId] = {
        phase: typeof entry.phaseIndex === "number" ? entry.phaseIndex : 0,
        status: row.status,
        shown,
      };
      if (known?.shown === shown) continue;
      ctx.emit({
        type: "tool",
        callId,
        ...(known ? {} : { name: "Agent", tool: "task" as const }),
        title: row.subagent.label,
        ...row,
      });
    }

    // A failed or interrupted parent turn does not always end its workflow.
    if (active && workflow.status !== "running") {
      workflow.status = "running";
      emitRuntimeTasks(ctx);
      ctx.emit({ type: "tool", callId: workflow.callId, status: "running" });
    }
    const steps = workflowSteps(workflow, "running");
    if (latestWorkflowCallId === workflow.callId && JSON.stringify(steps) !== stepsBefore) {
      ctx.emit({ type: "plan", planType: "workflow", steps });
    }
  }

  /** The workflow is over, so no agent of it can still be working. */
  function settleWorkflowAgents(workflow: TrackedWorkflow, ctx: AdapterContext): void {
    const completed = workflow.status === "completed";
    for (const [callId, agent] of Object.entries(workflow.agents ?? {})) {
      if (agent.status !== "running" && agent.status !== "pending") continue;
      agent.status = completed ? "done" : "error";
      agent.shown = "";
      ctx.emit({
        type: "tool",
        callId,
        status: agent.status,
        subagent: { activity: completed ? "Delegated work completed" : "Delegated work stopped" },
      });
    }
  }

  /** A row whose workflow this process still tracks as running. */
  function isLiveWorkflowAgent(callId: string): boolean {
    return [...workflowsByCallId.values()].some((workflow) =>
      workflow.status === "running" && workflow.agents?.[callId] !== undefined);
  }

  function settleRunningWork(
    ctx: AdapterContext,
    outcome: "done" | "error",
    includeBackground: boolean,
  ): void {
    if (includeBackground) {
      let workflowChanged = false;
      for (const [callId, status] of backgroundAgents) {
        if (status !== "running") continue;
        backgroundAgents.set(callId, "error");
        ctx.emit({
          type: "tool",
          callId,
          status: "error",
          subagent: { activity: "Delegated work stopped" },
        });
      }
      for (const [callId, workflow] of workflowsByCallId) {
        if (workflow.status !== "running" && workflow.status !== "launching") continue;
        workflow.status = "stopped";
        workflowChanged = true;
        ctx.emit({ type: "tool", callId, status: "error" });
        settleWorkflowAgents(workflow, ctx);
      }
      if (workflowChanged) emitRuntimeTasks(ctx);
    }
    for (const callId of [...openSyncTools]) {
      openSyncTools.delete(callId);
      if (backgroundAgents.get(callId) === "running") continue;
      const wf = workflowsByCallId.get(callId);
      if (wf && (wf.status === "running" || wf.status === "launching")) continue;
      const known = tools.get(callId);
      const isTask = known ? toolKind(known.name) === "task" : false;
      ctx.emit({
        type: "tool",
        callId,
        status: outcome,
        ...(isTask
          ? {
              subagent: {
                activity:
                  outcome === "error"
                    ? "Delegated work stopped"
                    : "Delegated work completed",
              },
            }
          : {}),
      });
    }
  }

  /**
   * Self-healing for background agents.
   *
   * A `<task-notification>` is the only live signal that a background agent
   * ended, and it can go missing. Claude also records every run's end on disk,
   * so agents still marked running are checked against that record. Agents
   * marked finished that show signs of life (late progress frames) are checked
   * the same way before they are reopened.
   */
  function reconcileCandidates(): Map<string, string> {
    const candidates = new Map<string, string>();
    const seen = new Set<string>();
    for (const [agentId, callId] of backgroundAgentCallByTaskId) {
      if (seen.has(callId)) continue;
      if (backgroundAgents.get(callId) !== "running" && !revivalSuspects.has(callId)) continue;
      seen.add(callId);
      candidates.set(agentId, callId);
    }
    return candidates;
  }

  /** A turn held open for agents Claude never reported, now all settled. */
  function heldTurnAwaitingRelease(): boolean {
    return turnResultPending && healedHeldTurn && !backgroundWorkRunning();
  }

  function scheduleReconcile(ctx: AdapterContext, delay = RECONCILE_INTERVAL_MS): void {
    if (disposed || !ctx.readClaudeSubagents) return;
    if (reconciling) {
      reconcileAgain = true;
      return;
    }
    if (reconcileTimer !== undefined && reconcileDueAt <= Date.now() + delay) return;
    if (!reconcileCandidates().size && !heldTurnAwaitingRelease()) return;
    clearTimeout(reconcileTimer);
    reconcileDueAt = Date.now() + delay;
    reconcileTimer = setTimeout(() => {
      reconcileTimer = undefined;
      void reconcile(ctx);
    }, delay);
    (reconcileTimer as { unref?: () => void }).unref?.();
  }

  function settleFromDisk(
    callId: string,
    snapshot: ClaudeSubagentSnapshot,
    ctx: AdapterContext,
  ): void {
    const completed = !snapshot.stoppedByUser && snapshot.transcriptEnded;
    const status: ToolStatus = completed ? "done" : "error";
    backgroundAgents.set(callId, status);
    settledAt.set(callId, Date.now());
    openSyncTools.delete(callId);
    if (turnResultPending) healedHeldTurn = true;
    const report = snapshot.finalText?.trim() ?? "";
    ctx.emit({
      type: "tool",
      callId,
      status,
      ...(report ? { output: report } : {}),
      subagent: {
        activity: report
          ? oneLine(report.split(/\r?\n/).find((line) => line.trim()) ?? report)
          : snapshot.stoppedByUser
            ? "Delegated work stopped"
            : completed
              ? "Delegated work completed"
              : "Delegated work ended without a report",
      },
    });
  }

  async function reconcile(ctx: AdapterContext): Promise<void> {
    const read = ctx.readClaudeSubagents;
    const sessionId = claudeSessionId ?? ctx.launch.resumeId;
    const candidates = reconcileCandidates();
    if (disposed || !read || !sessionId) return;
    if (!candidates.size && !heldTurnAwaitingRelease()) return;
    reconciling = true;
    try {
      const snapshots: ClaudeSubagentSnapshot[] = [];
      const ids = [...candidates.keys()];
      for (let offset = 0; offset < ids.length; offset += RECONCILE_BATCH_SIZE) {
        try {
          snapshots.push(...await read(sessionId, ids.slice(offset, offset + RECONCILE_BATCH_SIZE)));
        } catch {
          // A failed read is not evidence of completion. Still check later batches.
        }
        if (disposed || sessionId !== (claudeSessionId ?? ctx.launch.resumeId)) return;
      }
      const now = Date.now();
      for (const snapshot of snapshots) {
        const callId = candidates.get(snapshot.agentId);
        if (!callId || !snapshot.found) continue;
        const quietFor = now - snapshot.updatedAt;
        if (backgroundAgents.get(callId) === "running") {
          // Give Claude's own notification the first chance to arrive.
          const ended =
            (snapshot.metaReadable && snapshot.finished && quietFor >= FINISHED_GRACE_MS) ||
            // A crash can zero the sidecar. A final answer that has stayed
            // final for a while is then the only record of the end.
            (!snapshot.metaReadable && snapshot.transcriptEnded && quietFor >= ENDED_GRACE_MS);
          if (ended) settleFromDisk(callId, snapshot, ctx);
          continue;
        }
        if (!revivalSuspects.has(callId)) continue;
        revivalSuspects.delete(callId);
        const revived =
          snapshot.metaReadable &&
          !snapshot.finished &&
          !snapshot.transcriptEnded &&
          snapshot.updatedAt > (settledAt.get(callId) ?? 0) + 1_000;
        if (!revived) continue;
        backgroundAgents.set(callId, "running");
        ctx.emit({ type: "tool", callId, status: "running", subagent: { activity: "Working" } });
      }
      // The parent turn was held open for background work Claude never
      // reported. Release it once nothing runs and Claude has gone quiet. A
      // foreground tool still running means the parent is busy, not stuck.
      if (
        heldTurnAwaitingRelease() &&
        openSyncTools.size === 0 &&
        Date.now() - lastFrameAt >= IDLE_TURN_GRACE_MS
      ) {
        turnResultPending = false;
        healedHeldTurn = false;
        settleRunningWork(ctx, "done", false);
        ctx.emit({ type: "turn-end" });
      }
    } finally {
      reconciling = false;
      const again = reconcileAgain;
      reconcileAgain = false;
      scheduleReconcile(ctx, again || revivalSuspects.size ? REVIVAL_CHECK_MS : RECONCILE_INTERVAL_MS);
    }
  }

  function availableEfforts(ctx: AdapterContext): string[] {
    const model = ctx.modelSelection?.().model ?? activeModel ?? ctx.launch.model;
    const choice = findModelChoice(model ?? "default", catalog);
    // Legacy Claude versions can list models without reporting which effort
    // levels they support. Keep typed commands usable until the CLI tells us.
    if (!catalog.length || choice?.reportsEfforts === false ||
        (!choice && catalog.every(row => row.reportsEfforts === false))) {
      return fallbackModels("claude", ctx.launch.program)[0]?.efforts ?? [];
    }
    return effortsFor({ models: catalog, model });
  }

  function refreshModels(ctx: AdapterContext): void {
    if (disposed || ctx.launch.program === "claudex") return;
    // Slow initialization can still deliver native commands after a newer
    // list_models query has taken over discovery of model choices.
    if (initializeRequestId) {
      if (Date.now() - initializedAt < 10_000) return;
      lateInitializeId = initializeRequestId;
      initializeRequestId = null;
    }
    // Coalesce picker opens while a request is in flight. A lost reply must
    // not prevent discovery the next time the user opens the picker.
    if (catalogRequest && Date.now() - catalogRequest.sentAt < 10_000) return;
    const id = `dw-models-${++controlSeq}`;
    catalogRequest = { id, sentAt: Date.now() };
    void Promise.resolve(ctx.send({
      type: "control_request",
      request_id: id,
      request: { subtype: "list_models" },
    })).catch(() => {
      if (catalogRequest?.id === id) catalogRequest = null;
    });
  }
  /** Control request ids Claude is waiting on, keyed by our permission id. */
  const pendingPermissions = new Map<
    string,
    {
      requestId: string;
      input: Record<string, unknown>;
      /** Set for `AskUserQuestion`, so answers can be mapped back to it. */
      questions: AgentQuestionItem[] | null;
    }
  >();
  /** Our outbound `set_model` requests, keyed by the id we gave them. */
  const pendingModelChanges = new Map<
    string,
    {
      model: string;
      announce: boolean;
      resolve?: () => void;
      reject?: (error: Error) => void;
    }
  >();
  /** Our outbound `set_permission_mode` requests, keyed by request id. */
  const pendingAccessChanges = new Map<
    string,
    { mode: AgentAccessMode; announce: boolean }
  >();
  /** Outbound one-shot `/btw` and `/side` requests, separate from the main turn. */
  const pendingSideQuestions = new Map<
    string,
    { sideQuestion: AgentSideQuestion }
  >();
  let activeSideQuestionRequestId: string | null = null;
  /** Open side chat. Follow-ups replay its answered turns as context. */
  let sideConversation: SideConversationState | null = null;
  /**
   * Claude can report one API failure through several protocol frames: a
   * synthetic assistant message, a forwarded child-agent message, and the
   * final result. Keep one visible error for the submitted turn.
   */
  const seenTurnErrors = new Set<string>();
  let currentGoal: AgentGoal | null = null;
  let extensions: AgentExtension[] = [];
  let goalBeforeCommand: AgentGoal | null = null;
  let goalResponsePending = false;

  // A relaunched CLI keeps the transcript but starts these counters from zero.
  // An attached stream still uses the existing block IDs from its checkpoint.
  const messageIdPrefix = crypto.randomUUID();
  const blockId = (index: number) => `${messageIdPrefix}-m${messageSeq}-b${index}`;
  const nextSettledMessageId = () => `${messageIdPrefix}-settled-${++settledMessageSeq}`;
  const ROOT_TASK_SCOPE = "";

  function tasksFor(scope: string): Map<string, TrackedTask> {
    let tasks = taskScopes.get(scope);
    if (!tasks) {
      tasks = new Map();
      taskScopes.set(scope, tasks);
    }
    return tasks;
  }

  function emitTaskPlan(scope: string, ctx: AdapterContext): void {
    const steps = [...tasksFor(scope).values()].map(({ text, status }) => ({
      text,
      status,
    }));
    if (scope === ROOT_TASK_SCOPE) {
      ctx.emit({ type: "plan", planType: "tasks", steps });
      emitRuntimeTasks(ctx);
      return;
    }
    ctx.emit({
      type: "tool",
      callId: scope,
      subagentItem: {
        kind: "plan",
        id: `child-plan-${scope}`,
        at: Date.now(),
        planType: "tasks",
        steps,
      },
    });
  }

  function startShellTask(taskId: string, title: string | null, ctx: AdapterContext, timeout?: ShellTimeout) {
    // task_started can precede the result containing the automatic timeout.
    const existing = shellTasks.get(taskId);
    if (existing) {
      if (existing.status === "running" && timeout) existing.timeout ??= timeout;
      return;
    }
    shellTasks.set(taskId, {
      id: taskId, kind: "terminal", status: "running", timeout,
      title: title ? oneLine(title, 100) : "Background command",
    });
    emitRuntimeTasks(ctx);
  }

  function finishShellTask(taskId: string, status: "done" | "error" | "stopped", ctx: AdapterContext, inferredExit = false) {
    const task = shellTasks.get(taskId);
    // An authoritative result can arrive after the OS already observed exit.
    if (task && task.status !== "running" && !task.inferredExit) return;
    shellWatches.delete(taskId);
    shellTasks.set(taskId, {
      id: taskId, kind: "terminal", title: task?.title ?? "Background command", status, inferredExit,
    });
    emitRuntimeTasks(ctx);
  }

  function runtimeTaskRows(): AgentRuntimeTask[] {
    const tasks: AgentRuntimeTask[] = [...tasksFor(ROOT_TASK_SCOPE).values()].map((task) => ({
      id: `task:${task.id}`,
      kind: "task",
      title: task.text,
      status: task.status === "done" ? "done" : task.status === "running" ? "running" : "pending",
    }));
    for (const workflow of workflowsByCallId.values()) {
      tasks.push({
        id: `workflow:${workflow.taskId ?? workflow.callId}`,
        kind: "workflow",
        title: workflow.name,
        status:
          workflow.status === "completed"
            ? "done"
            : workflow.status === "failed"
              ? "error"
              : workflow.status === "stopped"
                ? "stopped"
                : "running",
        detail: workflow.summary || undefined,
      });
    }
    for (const { timeout: _, inferredExit: _inferred, ...task } of shellTasks.values()) {
      if (task.stalledPid) task.detail = "Timed out. Shell still open without recent activity.";
      tasks.push(task);
    }
    return tasks;
  }

  function emitRuntimeTasks(ctx: AdapterContext): void {
    ctx.emit({ type: "runtime-tasks", tasks: runtimeTaskRows() });
  }

  function replaceTaskId(
    tasks: Map<string, TrackedTask>,
    oldId: string,
    task: TrackedTask,
  ): void {
    const replaced = new Map<string, TrackedTask>();
    let found = false;
    for (const [id, current] of tasks) {
      if (id === oldId) {
        replaced.set(task.id, task);
        found = true;
      } else {
        replaced.set(id, current);
      }
    }
    if (!found) replaced.set(task.id, task);
    tasks.clear();
    for (const [id, current] of replaced) tasks.set(id, current);
  }

  function trackTaskUse(
    scope: string,
    callId: string,
    name: string,
    input: Record<string, unknown>,
    ctx: AdapterContext,
  ): void {
    const lower = name.toLowerCase();
    if (!CLAUDE_TASK_TOOLS.has(lower)) return;
    const tasks = tasksFor(scope);

    if (lower === "taskcreate") {
      const entries = batchTasks(input);
      const subject = asString(input.subject)?.trim();
      if (subject) entries.unshift({ text: subject, status: "pending" });
      if (!entries.length) return;
      const keys = entries.map((entry, index) => {
        const key = `create:${callId}:${index}`;
        tasks.set(key, { id: key, ...entry });
        return key;
      });
      taskCreateKeys.set(callId, keys);
      emitTaskPlan(scope, ctx);
      return;
    }

    if (lower !== "taskupdate") return;
    const id = asString(input.taskId)?.trim();
    const rawStatus = asString(input.status)?.toLowerCase();
    if (!id || (!rawStatus && !tasks.has(id))) return;
    if (!taskUpdateUndo.has(callId)) {
      taskUpdateUndo.set(callId, { scope, tasks: new Map(tasks) });
    }
    if (rawStatus === "deleted") {
      tasks.delete(id);
    } else {
      const current = tasks.get(id);
      tasks.set(id, {
        id,
        text:
          current?.text ??
          asString(input.activeForm)?.trim() ??
          `Task #${id}`,
        status: rawStatus ? taskStatus(rawStatus) : current?.status ?? "pending",
      });
    }
    emitTaskPlan(scope, ctx);
  }

  function trackTaskResult(
    scope: string,
    callId: string,
    name: string,
    output: string,
    failed: boolean,
    ctx: AdapterContext,
  ): void {
    const lower = name.toLowerCase();
    if (!CLAUDE_TASK_TOOLS.has(lower)) return;
    const tasks = tasksFor(scope);

    if (lower === "taskcreate") {
      const keys = taskCreateKeys.get(callId) ?? [];
      taskCreateKeys.delete(callId);
      if (failed) {
        for (const key of keys) tasks.delete(key);
        emitTaskPlan(scope, ctx);
        return;
      }
      const created = [
        ...output.matchAll(/Task #(\S+) created successfully:\s*(.+?)(?:\r?\n|$)/gi),
      ];
      for (const [index, match] of created.entries()) {
        const oldId = keys[index];
        if (!oldId) break;
        const current = tasks.get(oldId);
        replaceTaskId(tasks, oldId, {
          id: match[1],
          text: match[2].trim() || current?.text || `Task #${match[1]}`,
          status: current?.status ?? "pending",
        });
      }
      emitTaskPlan(scope, ctx);
      return;
    }

    if (lower === "taskupdate") {
      const undo = taskUpdateUndo.get(callId);
      taskUpdateUndo.delete(callId);
      if (failed && undo) {
        taskScopes.set(undo.scope, new Map(undo.tasks));
        emitTaskPlan(undo.scope, ctx);
      }
      return;
    }

    if (failed) return;
    if (lower === "tasklist") {
      const listed = parseTaskList(output);
      if (listed === null) return;
      taskScopes.set(scope, new Map(listed.map((task) => [task.id, task])));
      emitTaskPlan(scope, ctx);
      return;
    }
    if (lower === "taskget") {
      const task = parseTaskGet(output);
      if (!task) return;
      tasks.set(task.id, task);
      emitTaskPlan(scope, ctx);
    }
  }

  function emitTurnError(text: string, ctx: AdapterContext) {
    if (seenTurnErrors.has(text)) return;
    seenTurnErrors.add(text);
    ctx.emit({ type: "notice", tone: "error", text });
  }

  function trackGoalUse(
    callId: string,
    name: string,
    input: Record<string, unknown>,
    ctx: AdapterContext,
  ): void {
    const action = goalToolAction(name);
    if (!action || action === "get" || goalToolUndo.has(callId)) return;
    goalToolUndo.set(callId, currentGoal);

    if (action === "create") {
      const objective = asString(input.objective)?.trim();
      if (!objective) return;
      currentGoal = { objective, status: "active" };
    } else {
      const status = goalStatus(input.status);
      if (!status) return;
      currentGoal = { objective: currentGoal?.objective ?? null, status };
    }
    ctx.emit({ type: "goal", goal: currentGoal });
  }

  function trackGoalResult(
    callId: string,
    name: string,
    output: string,
    failed: boolean,
    ctx: AdapterContext,
  ): void {
    const action = goalToolAction(name);
    if (!action) return;

    if (failed) {
      if (goalToolUndo.has(callId)) {
        currentGoal = goalToolUndo.get(callId) ?? null;
        ctx.emit({ type: "goal", goal: currentGoal });
      }
      goalToolUndo.delete(callId);
      return;
    }

    const reported = goalFromToolOutput(currentGoal, output);
    if (reported !== undefined) {
      currentGoal = reported;
      ctx.emit({ type: "goal", goal: currentGoal });
    }
    goalToolUndo.delete(callId);
  }

  /** Apply a settled tool input: title, command, diffs, and plans. */
  function settleTool(callId: string, name: string, input: Record<string, unknown>, ctx: AdapterContext) {
    trackGoalUse(callId, name, input, ctx);
    if (name.toLowerCase() === "todowrite") {
      const steps = planFrom(input);
      if (steps.length) ctx.emit({ type: "plan", planType: "tasks", steps });
    }
    if (name.toLowerCase() === "workflow") {
      const meta = workflowMeta(input);
      const workflow: TrackedWorkflow = {
        callId,
        taskId: null,
        name: meta.name,
        summary: meta.summary,
        phases: meta.phases,
        status: "launching",
      };
      workflowsByCallId.set(callId, workflow);
      latestWorkflowCallId = callId;
      emitRuntimeTasks(ctx);
      ctx.emit({
        type: "plan",
        planType: "workflow",
        steps: workflowSteps(workflow, "running"),
      });
    }
    const existingTool = tools.get(callId);
    const runInBackground =
      input.run_in_background === true || existingTool?.runInBackground === true;
    tools.set(callId, {
      name,
      partialInput: existingTool?.partialInput ?? "",
      ...(runInBackground ? { runInBackground: true } : {}),
    });
    if (backgroundAgents.get(callId) !== "done" && backgroundAgents.get(callId) !== "error") {
      openSyncTools.add(callId);
    }
    trackTaskUse(ROOT_TASK_SCOPE, callId, name, input, ctx);
    const subagent = subagentForTool(name, input);
    ctx.emit({
      type: "tool",
      callId,
      name,
      tool: toolKind(name),
      title: describeTool(name, input),
      command: asString(input.command),
      changes: changesFor(name, input),
      subagentMessage: readSubagentMessage(name, input),
      ...(subagent ? { subagent } : {}),
    });
  }

  // The CLI can start another response on its own. It may omit both the
  // streaming prelude and a second result, leaving end_turn as the only end.
  function resumeForeground(ctx: AdapterContext) {
    if (!foregroundReturned || interruptRequested) return;
    foregroundReturned = false;
    turnResultPending = true;
    ctx.emit({ type: "status", status: "working", continuation: true });
  }

  function handleStreamEvent(event: Record<string, unknown>, ctx: AdapterContext) {
    const type = asString(event.type);

    if (type === "message_start") {
      messageSeq += 1;
      blocks.clear();
      if (foregroundReturned) resumeForeground(ctx);
      else ctx.emit({ type: "status", status: "working" });
      return;
    }

    if (type === "content_block_start") {
      const index = typeof event.index === "number" ? event.index : 0;
      const block = asRecord(event.content_block);
      const blockType = asString(block?.type);
      if (blockType === "thinking" || blockType === "redacted_thinking") {
        blocks.set(index, { kind: "thinking", id: blockId(index) });
      } else if (blockType === "text") {
        blocks.set(index, { kind: "text", id: blockId(index) });
      } else if (blockType === "tool_use" && block) {
        const callId = asString(block.id) ?? blockId(index);
        const name = asString(block.name) ?? "tool";
        blocks.set(index, { kind: "tool", id: callId });
        tools.set(callId, { name, partialInput: "" });
        openSyncTools.add(callId);
        ctx.emit({
          type: "tool",
          callId,
          name,
          tool: toolKind(name),
          title: name,
          status: "running",
        });
      }
      return;
    }

    if (type === "content_block_delta") {
      const index = typeof event.index === "number" ? event.index : 0;
      const target = blocks.get(index);
      if (!target) return;
      const delta = asRecord(event.delta);
      const deltaType = asString(delta?.type);
      if (deltaType === "thinking_delta") {
        const text = asString(delta?.thinking);
        if (text) ctx.emit({ type: "thinking-delta", id: target.id, text });
      } else if (deltaType === "text_delta") {
        const text = asString(delta?.text);
        if (text) ctx.emit({ type: "assistant-delta", id: target.id, text });
      } else if (deltaType === "input_json_delta") {
        const call = tools.get(target.id);
        const fragment = asString(delta?.partial_json);
        if (call && fragment) call.partialInput = (call.partialInput + fragment).slice(0, 4 * 1024 * 1024);
      }
      return;
    }

    if (type === "content_block_stop") {
      const index = typeof event.index === "number" ? event.index : 0;
      const target = blocks.get(index);
      if (!target) return;
      if (target.kind === "thinking") ctx.emit({ type: "thinking-end", id: target.id });
      if (target.kind === "text") ctx.emit({ type: "assistant-end", id: target.id });
      if (target.kind === "tool") {
        // The settled `assistant` message also carries this input, but it can
        // land after the tool has already started running. Parsing the streamed
        // fragments means the title appears the moment the call is made.
        const call = tools.get(target.id);
        if (call?.partialInput) {
          const input = asRecord(parseJson(call.partialInput));
          call.partialInput = "";
          if (input) settleTool(target.id, call.name, input, ctx);
        }
      }
      return;
    }

    if (type === "message_delta") {
      const usage = asRecord(event.usage);
      if (usage) emitUsage(usage, ctx);
    }
  }

  function emitUsage(usage: Record<string, unknown>, ctx: AdapterContext) {
    const number = (value: unknown) => (typeof value === "number" ? value : 0);
    ctx.emit({
      type: "usage",
      usage: {
        inputTokens:
          number(usage.input_tokens) +
          number(usage.cache_creation_input_tokens) +
          number(usage.cache_read_input_tokens),
        outputTokens: number(usage.output_tokens),
      },
    });
  }

  /** The settled assistant message: authoritative tool inputs and text. */
  function handleAssistant(
    message: Record<string, unknown>,
    frame: Record<string, unknown>,
    ctx: AdapterContext,
  ) {
    // Slash command answers arrive as a synthetic assistant message — "Set
    // effort level to high (this session only)", "Unknown command: /foo".
    // That feedback is the whole point of the command, so it must render.
    if (asString(message.model) === "<synthetic>") {
      const text = asArray(message.content)
        .map((raw) => asRecord(raw))
        .filter((block): block is Record<string, unknown> => block !== null)
        .map((block) => asString(block.text) ?? "")
        .filter(Boolean)
        .join("\n")
        .trim();
      if (text) {
        if (goalResponsePending) {
          const goal = goalAfterProviderText(currentGoal, text);
          if (goal !== undefined) {
            currentGoal = goal;
            ctx.emit({ type: "goal", goal });
          } else if (goalResponseFailed(text)) {
            currentGoal = goalBeforeCommand;
            ctx.emit({ type: "goal", goal: currentGoal });
          }
          goalResponsePending = false;
        }
        // Keep the header in sync when the CLI confirms an effort change
        // (or refuses ultracode / a bad level).
        const setEffort = /Set effort level to ([^\r\n]+?)(?:\s+\(|[.!]?$)/im.exec(text);
        if (setEffort) {
          const confirmed = setEffort[1].trim();
          const effort = matchEffort(availableEfforts(ctx), confirmed) ?? confirmed;
          ctx.emit({ type: "session", effort });
          ctx.emit({ type: "notice", tone: "info", text: `Effort set to ${effort}.` });
          return;
        }
        const failed =
          asString(frame.error) !== null ||
          frame.is_api_error_message === true ||
          frame.isApiErrorMessage === true;
        const refused =
          goalResponseFailed(text) ||
          /needs dynamic workflows|Invalid argument|Valid options are/i.test(text);
        if (failed) emitTurnError(text, ctx);
        else ctx.emit({ type: "notice", tone: refused ? "error" : "info", text });
      }
      return;
    }
    if (goalResponsePending) {
      const responseText = asArray(message.content)
        .map((raw) => asRecord(raw))
        .filter((block): block is Record<string, unknown> => block !== null)
        .filter((block) => asString(block.type) === "text")
        .map((block) => asString(block.text) ?? "")
        .filter(Boolean)
        .join("\n")
        .trim();
      if (responseText) {
        const goal = goalAfterProviderText(currentGoal, responseText);
        if (goal !== undefined) {
          currentGoal = goal;
          ctx.emit({ type: "goal", goal });
        } else if (goalResponseFailed(responseText)) {
          currentGoal = goalBeforeCommand;
          ctx.emit({ type: "goal", goal: currentGoal });
        }
        goalResponsePending = false;
      }
    }
    resumeForeground(ctx);
    const fallbackMessageId = asString(message.id) ?? nextSettledMessageId();
    // The settled message can omit thinking blocks that were present in the
    // raw stream. Match text by its ordinal among text blocks, not by the
    // absolute content index, so the authoritative copy updates the streamed
    // item instead of creating a duplicate beside it.
    const streamedBlocks = [...blocks.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, block]) => block);
    const streamedTextBlocks = streamedBlocks.filter((block) => block.kind === "text");
    const streamedThinkingBlocks = streamedBlocks.filter((block) => block.kind === "thinking");
    let textIndex = 0;
    let thinkingIndex = 0;
    for (const [index, raw] of asArray(message.content).entries()) {
      const block = asRecord(raw);
      if (!block) continue;
      const blockType = asString(block.type);
      if (blockType === "text") {
        const streamed = streamedTextBlocks[textIndex];
        textIndex += 1;
        const text = asString(block.text);
        if (!text) continue;
        const id = streamed?.id ?? `${fallbackMessageId}-b${index}`;
        ctx.emit({ type: "assistant-snapshot", id, text });
        continue;
      }
      if (blockType === "thinking") {
        const streamed = streamedThinkingBlocks[thinkingIndex];
        thinkingIndex += 1;
        const text = asString(block.thinking);
        if (!text) continue;
        const id = streamed?.id ?? `${fallbackMessageId}-b${index}`;
        ctx.emit({ type: "thinking-snapshot", id, text });
        continue;
      }
      if (blockType !== "tool_use") continue;
      const callId = asString(block.id);
      const name = asString(block.name) ?? "tool";
      const input = asRecord(block.input) ?? {};
      if (!callId) continue;
      const existing = tools.get(callId);
      tools.set(callId, {
        name,
        partialInput: "",
        ...(existing?.runInBackground || input.run_in_background === true
          ? { runInBackground: true }
          : {}),
      });
      settleTool(callId, name, input, ctx);
    }
    // A later settled message may arrive without stream events. Never match it
    // against the previous message's content-block ids.
    blocks.clear();

    if (
      turnResultPending &&
      !backgroundWorkRunning() &&
      asString(message.stop_reason) === "end_turn"
    ) {
      turnResultPending = false;
      foregroundReturned = true;
      settleRunningWork(ctx, "done", false);
      ctx.emit({ type: "turn-end" });
    }
  }

  function handleSubagentAssistant(
    message: Record<string, unknown>,
    parentCallId: string,
    ctx: AdapterContext,
  ) {
    const messageId = asString(message.id) ?? nextSettledMessageId();
    for (const [index, raw] of asArray(message.content).entries()) {
      const block = asRecord(raw);
      if (!block) continue;
      const blockType = asString(block.type);
      if (blockType === "thinking") {
        const text = asString(block.thinking)?.trim();
        if (!text) continue;
        ctx.emit({
          type: "tool",
          callId: parentCallId,
          subagent: { activity: oneLine(text.split(/\r?\n/).filter(Boolean).at(-1) ?? text) },
        });
        continue;
      }
      if (blockType === "text") {
        const text = asString(block.text)?.trim();
        if (!text) continue;
        ctx.emit({
          type: "tool",
          callId: parentCallId,
          subagent: { activity: oneLine(text.split(/\r?\n/).filter(Boolean).at(-1) ?? text) },
          subagentItem: {
            kind: "assistant",
            id: `child-${parentCallId}-${messageId}-b${index}`,
            at: Date.now(),
            text,
            streaming: false,
          },
        });
        continue;
      }
      if (blockType !== "tool_use") continue;
      const callId = asString(block.id);
      if (!callId) continue;
      const name = asString(block.name) ?? "tool";
      const input = asRecord(block.input) ?? {};
      const title = describeTool(name, input);
      const command = asString(input.command);
      const changes = changesFor(name, input);
      const subagent = subagentForTool(name, input);
      nestedTools.set(callId, { name, title, command, changes });
      trackTaskUse(parentCallId, callId, name, input, ctx);
      ctx.emit({
        type: "tool",
        callId: parentCallId,
        subagent: { activity: `Using ${oneLine(title, 100)}` },
        subagentItem: {
          kind: "tool",
          id: `child-tool-${callId}`,
          at: Date.now(),
          callId,
          name,
          tool: toolKind(name),
          title,
          status: "running",
          command,
          output: "",
          changes,
          subagentMessage: readSubagentMessage(name, input),
          ...(subagent ? { subagent: { ...subagent, parentCallId } } : {}),
        },
      });
    }
  }

  function handleSubagentToolResults(
    message: Record<string, unknown>,
    parentCallId: string,
    ctx: AdapterContext,
  ) {
    for (const raw of asArray(message.content)) {
      const block = asRecord(raw);
      if (!block || asString(block.type) !== "tool_result") continue;
      const callId = asString(block.tool_use_id);
      if (!callId) continue;
      const failed = block.is_error === true;
      const known = nestedTools.get(callId);
      const output = resultText(block.content);
      const name = known?.name ?? "tool";
      const title = known?.title ?? name;
      trackTaskResult(
        parentCallId,
        callId,
        name,
        output,
        failed,
        ctx,
      );
      ctx.emit({
        type: "tool",
        callId: parentCallId,
        subagent: {
          activity: failed
            ? `Failed: ${oneLine(title, 100)}`
            : output.trim()
              ? oneLine(output.split(/\r?\n/).filter(Boolean).at(-1) ?? output)
              : `Completed ${oneLine(title, 100)}`,
        },
        subagentItem: {
          kind: "tool",
          id: `child-tool-${callId}`,
          at: Date.now(),
          callId,
          name,
          tool: toolKind(name),
          title,
          status: failed ? "error" : "done",
          command: known?.command ?? null,
          output,
          changes: known?.changes ?? [],
        },
      });
      nestedTools.delete(callId);
    }
  }

  /** Tool results come back wrapped in a synthetic user message. */
  function handleToolResults(
    message: Record<string, unknown>,
    frame: Record<string, unknown>,
    ctx: AdapterContext,
  ) {
    for (const raw of asArray(message.content)) {
      const block = asRecord(raw);
      if (!block || asString(block.type) !== "tool_result") continue;
      const callId = asString(block.tool_use_id);
      if (!callId) continue;
      const failed = block.is_error === true;
      const known = tools.get(callId);
      openSyncTools.delete(callId);
      const output = resultText(block.content);
      const resultRecord =
        asRecord(frame.toolUseResult) ??
        asRecord(frame.tool_use_result) ??
        asRecord(frame.tool_result);
      const workflow = workflowsByCallId.get(callId);
      const launch = workflow ? workflowLaunch(frame, output) : null;
      if (known && toolKind(known.name) === "task") {
        const cwd = asString(resultRecord?.worktreePath) ?? asString(resultRecord?.worktree_path);
        if (cwd) ctx.emit({ type: "tool", callId, subagent: { cwd } });
      }
      if (workflow && launch && !failed) {
        // A very short workflow can end before its launch result arrives.
        if (workflow.ended) continue;
        workflow.taskId = launch.taskId;
        if (launch.name) workflow.name = launch.name;
        if (launch.summary) workflow.summary = launch.summary;
        workflow.status = "running";
        workflowCallByTaskId.set(launch.taskId, callId);
        ctx.emit({
          type: "tool",
          callId,
          status: "running",
          title:
            workflow.name === "Workflow"
              ? workflow.name
              : `Workflow · ${workflow.name}`,
          output,
        });
        if (latestWorkflowCallId === callId) {
          ctx.emit({
            type: "plan",
            planType: "workflow",
            steps: workflowSteps(workflow, "running"),
          });
        }
        continue;
      }
      if (!failed && known && toolKind(known.name) === "execute") {
        const moved = /(?:^|\n)Command did not complete within its ([\d.]+)s timeout and was moved to the background \(ID: ([\w-]+)\)/i.exec(output);
        const taskId = asString(resultRecord?.backgroundTaskId) ??
          asString(resultRecord?.background_task_id) ??
          /^Command running in background with ID:\s*([\w-]+)/i.exec(output.trim())?.[1] ?? moved?.[2];
        const elapsed = Number(resultRecord?.timedOutAfterMs ?? resultRecord?.timed_out_after_ms ??
          (moved && moved[2] === taskId ? Number(moved[1]) * 1000 : 0));
        const timeout = !known.runInBackground && known.name.toLowerCase() === "bash" && elapsed > 0 && Number.isFinite(elapsed)
          ? { callId, expectedStart: Date.now() - elapsed } : undefined;
        if (taskId) startShellTask(taskId, null, ctx, timeout);
      }
      if (!failed && known?.name.toLowerCase() === "taskoutput") {
        const task = asRecord(resultRecord?.task);
        const id = asString(task?.task_id) ?? asString(task?.taskId);
        const status = terminalTaskStatus(task?.status);
        if (id && shellTasks.has(id) && status) {
          finishShellTask(id, status === "completed" ? "done" : status === "failed" ? "error" : "stopped", ctx);
        }
      }
      if (!failed && known && known.name.toLowerCase() === "taskstop") {
        const stoppedId =
          asString(resultRecord?.task_id) ??
          asString(resultRecord?.taskId) ??
          asString(resultRecord?.agent_id) ??
          asString(resultRecord?.agentId);
        if (stoppedId) {
          if (shellTasks.has(stoppedId)) finishShellTask(stoppedId, "stopped", ctx);
          const stoppedAgentCallId = backgroundAgentCallByTaskId.get(stoppedId);
          if (stoppedAgentCallId) {
            backgroundAgents.set(stoppedAgentCallId, "error");
            ctx.emit({
              type: "tool",
              callId: stoppedAgentCallId,
              status: "error",
              subagent: { activity: "Delegated work stopped" },
            });
          }
          const stoppedWorkflowCallId = workflowCallByTaskId.get(stoppedId);
          const stoppedWorkflow = stoppedWorkflowCallId
            ? workflowsByCallId.get(stoppedWorkflowCallId)
            : undefined;
          if (stoppedWorkflowCallId && stoppedWorkflow) {
            stoppedWorkflow.status = "stopped";
            stoppedWorkflow.ended = true;
            emitRuntimeTasks(ctx);
            ctx.emit({ type: "tool", callId: stoppedWorkflowCallId, status: "error" });
            settleWorkflowAgents(stoppedWorkflow, ctx);
          }
        }
      }
      if (!failed && known && known.name.toLowerCase() === "sendmessage") {
        const resumedId =
          asString(resultRecord?.resumedAgentId) ??
          asString(resultRecord?.revivedAgentId) ??
          asString(resultRecord?.resumed_agent_id) ??
          asString(resultRecord?.revived_agent_id);
        if (resumedId) {
          const resumedCallId = backgroundAgentCallByTaskId.get(resumedId);
          if (resumedCallId) {
            backgroundAgents.set(resumedCallId, "running");
            ctx.emit({
              type: "tool",
              callId: resumedCallId,
              status: "running",
              subagent: { activity: "Working" },
            });
          }
        }
      }
      if (!failed && known && toolKind(known.name) === "task") {
        const agentId = backgroundAgentId(frame, output, Boolean(known.runInBackground));
        if (agentId !== undefined) {
          if (agentId) backgroundAgentCallByTaskId.set(agentId, callId);
          // A structured completion can race ahead of the launch result.
          const status = backgroundAgents.get(callId);
          if (status === "done" || status === "error") continue;
          backgroundAgents.set(callId, "running");
          ctx.emit({
            type: "tool",
            callId,
            status: "running",
            output,
            subagent: { activity: "Working", ...(agentId ? { taskId: agentId } : {}) },
          });
          continue;
        }
      }
      if (known && toolKind(known.name) === "task" && backgroundAgents.has(callId)) {
        backgroundAgents.set(callId, failed ? "error" : "done");
      }
      trackTaskResult(
        ROOT_TASK_SCOPE,
        callId,
        known?.name ?? "tool",
        output,
        failed,
        ctx,
      );
      trackGoalResult(
        callId,
        known?.name ?? "tool",
        output,
        failed,
        ctx,
      );
      ctx.emit({
        type: "tool",
        callId,
        status: failed ? ("error" as ToolStatus) : ("done" as ToolStatus),
        output,
      });
      // Release completed non-background tools so checkpoint serialization stays bounded.
      if (
        known &&
        toolKind(known.name) !== "task" &&
        toolKind(known.name) !== "execute" &&
        !workflowsByCallId.has(callId)
      ) {
        tools.delete(callId);
      }
    }
  }

  function handleTaskNotification(
    notification: NonNullable<ReturnType<typeof taskNotification>>,
    ctx: AdapterContext,
  ): void {
    if (shellTasks.has(notification.taskId) ||
        (notification.toolUseId && toolKind(tools.get(notification.toolUseId)?.name ?? "") === "execute")) {
      const status = notification.status === "completed" ? "done" : notification.status === "failed" ? "error" : "stopped";
      finishShellTask(notification.taskId, status, ctx);
      return;
    }
    const agentCallId = backgroundAgentCallByTaskId.get(notification.taskId) ??
      (notification.toolUseId && toolKind(tools.get(notification.toolUseId)?.name ?? "") === "task"
        ? notification.toolUseId : undefined);
    if (agentCallId) {
      backgroundAgentCallByTaskId.set(notification.taskId, agentCallId);
      backgroundAgents.set(agentCallId, notification.status === "completed" ? "done" : "error");
      settledAt.set(agentCallId, Date.now());
      revivalSuspects.delete(agentCallId);
      openSyncTools.delete(agentCallId);
      const output = notification.result || notification.summary;
      const fallbackActivity =
        notification.status === "completed"
          ? "Delegated work completed"
          : notification.status === "stopped"
            ? "Delegated work stopped"
            : "Delegated work failed";
      ctx.emit({
        type: "tool",
        callId: agentCallId,
        status: notification.status === "completed" ? "done" : "error",
        ...(output ? { output } : {}),
        subagent: {
          taskId: notification.taskId,
          activity:
            notification.summary ||
            (notification.result
              ? oneLine(
                  notification.result.split(/\r?\n/).find((line) => line.trim()) ??
                    notification.result,
                )
              : fallbackActivity),
        },
      });
      return;
    }
    const callId = workflowCallByTaskId.get(notification.taskId);
    if (!callId) return;
    const workflow = workflowsByCallId.get(callId);
    if (!workflow) return;
    const completed = notification.status === "completed";
    workflow.status = notification.status;
    workflow.ended = true;
    emitRuntimeTasks(ctx);
    settleWorkflowAgents(workflow, ctx);
    ctx.emit({
      type: "tool",
      callId,
      status: completed ? "done" : "error",
      output: notification.summary,
    });
    if (latestWorkflowCallId === callId && completed) {
      ctx.emit({
        type: "plan",
        planType: "workflow",
        steps: workflowSteps(workflow, "completed"),
      });
    }
    if (!completed) {
      ctx.emit({
        type: "notice",
        tone: "error",
        text:
          notification.summary ||
          `${workflow.name} ${notification.status}.`,
      });
    }
    // The task notification becomes a new, provider-initiated turn. Claude
    // normally follows it with a final assistant message, but it does not send
    // another top-level result frame for that automatic continuation. Keep the
    // original turn open until that message reports stop_reason=end_turn.
  }

  function handleNotificationFrame(
    frame: Record<string, unknown>,
    message: Record<string, unknown> | null,
    ctx: AdapterContext,
  ): void {
    const subtype = asString(frame.subtype);
    if (
      frame.type === "system" &&
      (subtype === "task_started" || subtype === "task_progress" || subtype === "task_notification")
    ) {
      const taskId = asString(frame.task_id);
      const toolUseId = asString(frame.tool_use_id);
      // Progress can precede the launch result that names the task.
      const workflow = workflowsByCallId.get(
        (taskId ? workflowCallByTaskId.get(taskId) : undefined) ?? toolUseId ?? "",
      );
      if (workflow) {
        if (taskId && !workflow.taskId) {
          workflow.taskId = taskId;
          workflowCallByTaskId.set(taskId, workflow.callId);
        }
        // The notification carries the last snapshot, with the final results.
        trackWorkflowAgents(workflow, frame.workflow_progress, ctx);
      }
      if (taskId && subtype === "task_notification") {
        const status = terminalTaskStatus(frame.status);
        if (status) {
          handleTaskNotification({
            taskId,
            toolUseId: toolUseId ?? undefined,
            status,
            summary: asString(frame.summary) ?? "",
            result: asString(frame.result) ?? "",
          }, ctx);
        }
      } else if (taskId) {
        const callId = backgroundAgentCallByTaskId.get(taskId) ?? toolUseId;
        if (frame.task_type === "local_bash" || frame.task_type === "local_shell" ||
            (callId && toolKind(tools.get(callId)?.name ?? "") === "execute")) {
          startShellTask(taskId, asString(frame.description), ctx);
        } else if (callId && toolKind(tools.get(callId)?.name ?? "") === "task") {
          backgroundAgentCallByTaskId.set(taskId, callId);
          const status = backgroundAgents.get(callId);
          // `SendMessage` resumes a finished agent under its original task id.
          // Only a fresh start may reopen it; late progress must not.
          if (subtype === "task_started" || (status !== "done" && status !== "error")) {
            revivalSuspects.delete(callId);
            backgroundAgents.set(callId, "running");
            const lastTool = asString(frame.last_tool_name);
            const activity =
              asString(frame.summary) ??
              (lastTool ? oneLine(`Using ${lastTool}`) : null) ??
              asString(frame.description) ??
              "Working";
            ctx.emit({
              type: "tool",
              callId,
              status: "running",
              subagent: { activity, taskId },
            });
          } else {
            // Usually a late frame from the run that just ended. It can also
            // be a revival Claude did not announce; the disk record decides.
            revivalSuspects.add(callId);
            scheduleReconcile(ctx, REVIVAL_CHECK_MS);
          }
        }
      }
    }
    const candidates = [
      asString(frame.content),
      asString(frame.prompt),
      asString(asRecord(frame.attachment)?.prompt),
      asString(message?.content),
      ...asArray(message?.content).map((raw) => {
        if (typeof raw === "string") return raw;
        const block = asRecord(raw);
        return asString(block?.text) ?? asString(block?.content);
      }),
    ];
    for (const candidate of candidates) {
      for (const match of candidate?.matchAll(/<task-notification>[\s\S]*?<\/task-notification>/gi) ?? []) {
        const notification = taskNotification(match[0]);
        if (notification) handleTaskNotification(notification, ctx);
      }
    }
  }

  /** Claude asking whether a tool may run. */
  function handleControlRequest(frame: Record<string, unknown>, ctx: AdapterContext) {
    const requestId = asString(frame.request_id);
    const request = asRecord(frame.request);
    const subtype = asString(request?.subtype);
    if (!requestId || !request) return;

    if (subtype !== "can_use_tool") {
      // Anything else is Claude asking for a capability we do not implement.
      // Answering "unsupported" is better than leaving it waiting forever.
      ctx.send({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: requestId,
          error: `Duckweed does not support ${subtype ?? "this request"}`,
        },
      });
      return;
    }

    const name = asString(request.tool_name) ?? "tool";
    const input = asRecord(request.input) ?? {};
    const permissionId = `perm-${requestId}`;

    const questions = name.toLowerCase() === QUESTION_TOOL ? questionsFrom(input) : [];
    if (questions.length > 0) {
      pendingPermissions.set(permissionId, { requestId, input, questions });
      ctx.emit({
        type: "permission",
        permission: {
          id: permissionId,
          kind: "question",
          title:
            questions.length === 1
              ? questions[0].question
              : `${questions.length} questions for you`,
          detail: null,
          command: null,
          changes: [],
          // The card draws its own answer controls; the only fixed action is
          // walking away from the question without answering it.
          options: [{ id: "deny", label: "Skip", kind: "reject" }],
          questions,
        },
      });
      return;
    }

    pendingPermissions.set(permissionId, { requestId, input, questions: null });
    ctx.emit({
      type: "permission",
      permission: {
        id: permissionId,
        kind: "approval",
        title: `${name} wants to run`,
        detail: describeTool(name, input),
        command: asString(input.command),
        changes: changesFor(name, input),
        options: [
          { id: "allow", label: "Allow", kind: "allow" },
          { id: "deny", label: "Deny", kind: "reject" },
        ],
      },
    });
  }

  function handleResult(frame: Record<string, unknown>, ctx: AdapterContext) {
    const usage = asRecord(frame.usage);
    if (usage) emitUsage(usage, ctx);
    const cost = frame.total_cost_usd;
    if (typeof cost === "number") ctx.emit({ type: "usage", usage: { costUsd: cost } });
    if (frame.is_error === true) {
      if (goalResponsePending) {
        currentGoal = goalBeforeCommand;
        ctx.emit({ type: "goal", goal: currentGoal });
      }
      emitTurnError(asString(frame.result) ?? "The turn failed.", ctx);
    }
    goalResponsePending = false;
    // A successful result after launching an asynchronous Agent or Workflow only means
    // Claude's foreground response returned. The provider remains responsible
    // for the background job, so keep the turn open through its task
    // notification and the automatic final response that follows. Otherwise
    // this intermediate result produces a false completion sound and highlight
    // while the workflow is visibly still running.
    if (backgroundWorkRunning() && frame.is_error !== true && !interruptRequested) {
      turnResultPending = true;
      return;
    }
    const failed = frame.is_error === true || interruptRequested;
    foregroundReturned = !failed;
    settleRunningWork(ctx, failed ? "error" : "done", failed);
    turnResultPending = false;
    ctx.emit({ type: "turn-end" });
  }

  /** The CLI answering one of our control requests. */
  function handleControlResponse(frame: Record<string, unknown>, ctx: AdapterContext) {
    const response = asRecord(frame.response);
    const requestId = asString(response?.request_id);
    if (!requestId) return;
    ctx.acknowledgeSend?.(requestId);
    if (requestId === pendingFast?.id) {
      const { enabled } = pendingFast;
      pendingFast = null;
      if (response?.subtype === "success") {
        fastMode = enabled ? "on" : "off";
        ctx.emit({ type: "session", fastMode, fastModePending: false });
      } else {
        ctx.emit({ type: "session", fastModePending: false });
        ctx.emit({ type: "notice", tone: "error", text: asString(response?.error) ?? "Claude could not change Fast Mode." });
      }
      return;
    }
    const initialized = requestId === initializeRequestId;
    const commandsOnly = requestId === lateInitializeId;
    if (initialized || commandsOnly || requestId === catalogRequest?.id) {
      if (initialized) initializeRequestId = null;
      else if (commandsOnly) lateInitializeId = null;
      else catalogRequest = null;
      if (response?.subtype !== "success" || ctx.launch.program === "claudex") return;
      const payload = asRecord(response.response);
      if (payload && (initialized || commandsOnly)) readFastMode(payload, ctx);
      const fallbackEfforts = fallbackModels("claude")[0]?.efforts ?? [];
      const models: AgentModelChoice[] = [];
      for (const raw of commandsOnly ? [] : asArray(payload?.models)) {
        const row = asRecord(raw);
        const id = (asString(row?.value) ?? asString(row?.id))?.trim();
        if (!id || row?.disabled === true || row?.hidden === true || models.some((model) => model.id === id)) continue;
        const levels = row?.supportedEffortLevels ?? row?.supportedReasoningEfforts;
        const reportsEfforts = row?.supportsEffort === false || Array.isArray(levels);
        const efforts = row?.supportsEffort === false ? []
          : Array.isArray(levels) ? effortLevels(levels)
          : row?.supportsEffort === true ? [...fallbackEfforts] : [];
        const resolved = asString(row?.resolvedModel)?.trim();
        const resolvedModel = resolved && id.toLowerCase().includes("[1m]") && !resolved.toLowerCase().includes("[1m]") ? `${resolved}[1m]` : resolved;
        const label = asString(row?.displayName)?.trim() || id;
        models.push({
          id,
          label: resolvedModel ? (id === "default" ? `Default (${shortModelLabel(resolvedModel)})` : shortModelLabel(resolvedModel)) : label,
          ...(resolvedModel ? { resolvedModel } : {}),
          ...(typeof row?.supportsFastMode === "boolean" ? { supportsFastMode: row.supportsFastMode } : {}),
          ...(reportsEfforts ? {} : { reportsEfforts: false }),
          efforts,
        });
      }
      // Keep the last successful catalog for validation if a refresh fails.
      if (models.length) catalog = models;
      const commands = asArray(payload?.commands).flatMap(raw => {
        const command = asRecord(raw);
        const name = asString(command?.name)?.trim();
        return name && !name.startsWith("__") ? [{ name: name.startsWith("/") ? name : `/${name}`, description: asString(command?.description) ?? "" }] : [];
      });
      if (models.length || commands.length) ctx.emit({ type: "session", ...(models.length ? { models } : {}), ...(commands.length ? { commands } : {}) });
      // initialize can precede remote model settings. Use the dedicated
      // catalog query for subsequent updates instead of reinitializing.
      if (initialized) refreshModels(ctx);
      return;
    }
    const side = pendingSideQuestions.get(requestId);
    if (side !== undefined) {
      pendingSideQuestions.delete(requestId);
      if (activeSideQuestionRequestId === requestId) activeSideQuestionRequestId = null;
      const payload = asRecord(response?.response);
      const answer = asString(payload?.response);
      const succeeded = asString(response?.subtype) === "success" && answer !== null;
      const settled: AgentSideQuestion = {
        ...side.sideQuestion,
        answer:
          answer ??
          asString(response?.error) ??
          "Claude did not return a side-question response.",
        status: succeeded ? "answered" : "error",
      };
      if (sideConversation && sideConversation.id === settled.conversationId) {
        sideConversation.turns = sideConversation.turns.map((turn) =>
          turn.id === settled.id ? settled : turn,
        );
      }
      ctx.emit({ type: "side-question", sideQuestion: settled });
      return;
    }
    const modelChange = pendingModelChanges.get(requestId);
    if (modelChange !== undefined) {
      pendingModelChanges.delete(requestId);
      if (asString(response?.subtype) === "success") {
        activeModel = modelChange.model;
        const selected = findModelChoice(activeModel, catalog);
        const effort = ctx.modelSelection?.().effort ?? ctx.launch.effort;
        ctx.emit({
          type: "session",
          model: activeModel,
          ...(selected && selected.reportsEfforts !== false && effort && !matchEffort(selected.efforts, effort)
            ? { effort: null } : {}),
        });
        if (modelChange.announce) {
          ctx.emit({
            type: "notice",
            tone: "info",
            text: `Model set to ${modelChange.model}.`,
          });
        }
        modelChange.resolve?.();
      } else {
        const message =
          asString(response?.error) ?? `Claude refused model "${modelChange.model}".`;
        if (modelChange.announce) {
          ctx.emit({ type: "notice", tone: "error", text: message });
        }
        modelChange.reject?.(new Error(message));
      }
      return;
    }

    const accessChange = pendingAccessChanges.get(requestId);
    if (accessChange === undefined) return;
    pendingAccessChanges.delete(requestId);
    if (asString(response?.subtype) === "success") {
      ctx.emit({ type: "session", accessMode: accessChange.mode });
      const label =
        accessChange.mode === "default"
          ? "Agent default"
          : accessChange.mode === "read-only"
            ? "Read only"
            : accessChange.mode === "workspace"
              ? "Workspace"
              : "Full access";
      if (accessChange.announce) {
        ctx.emit({ type: "notice", tone: "info", text: `Access set to ${label}.` });
      }
      return;
    }
    ctx.emit({
      type: "notice",
      tone: "error",
      text: asString(response?.error) ?? "Claude refused the requested access level.",
    });
  }

  function setAccessMode(
    mode: AgentAccessMode,
    ctx: AdapterContext,
    announce: boolean,
  ): void {
    const nativeMode =
      mode === "read-only"
        ? "plan"
        : mode === "workspace"
          ? "acceptEdits"
          : mode === "full-access"
            ? "bypassPermissions"
            : "default";
    controlSeq += 1;
    const requestId = `dw-access-${controlSeq}`;
    pendingAccessChanges.set(requestId, { mode, announce });
    ctx.send({
      type: "control_request",
      request_id: requestId,
      request: { subtype: "set_permission_mode", mode: nativeMode },
    });
  }

  function handleCommand(text: string, ctx: AdapterContext): "handled" | "prompt" {
    const space = text.search(/\s/);
    const name = (space < 0 ? text : text.slice(0, space)).toLowerCase();
    const arg = space < 0 ? "" : text.slice(space + 1).trim();

    if (name === "/fast" && fastMode && /^(on|off)?$/i.test(arg)) {
      if (pendingFast) return "handled";
      const enabled = arg ? arg.toLowerCase() === "on" : fastMode === "off";
      const model = ctx.modelSelection?.().model ?? activeModel ?? ctx.launch.model ?? "default";
      // Keep Claude's native slash behavior (including model promotion)
      // when this model cannot use the session flag directly.
      if (enabled && catalog.some(row => row.supportsFastMode !== undefined) &&
          !findModelChoice(model, catalog)?.supportsFastMode) return "prompt";
      const id = `dw-fast-${++controlSeq}`;
      pendingFast = { id, enabled };
      ctx.emit({ type: "user", text });
      ctx.emit({ type: "session", fastModePending: true });
      void Promise.resolve(ctx.send({
        type: "control_request",
        request_id: id,
        request: { subtype: "apply_flag_settings", settings: { fastMode: enabled } },
      })).catch(() => {
        if (pendingFast?.id !== id) return;
        pendingFast = null;
        ctx.emit({ type: "session", fastModePending: false });
        ctx.emit({ type: "notice", tone: "error", text: "Claude could not change Fast Mode." });
      });
      return "handled";
    }

    if (name === "/btw" || name === "/side") {
      if (!sideConversation) {
        controlSeq += 1;
        sideConversation = { id: `dw-side-chat-${controlSeq}`, command: name, turns: [] };
        if (!arg) ctx.emit({ type: "side-open", conversationId: sideConversation.id, command: name });
      }
      if (!arg) return "handled";
      if (activeSideQuestionRequestId) {
        ctx.emit({
          type: "notice",
          tone: "error",
          text: "A side question is already in progress.",
        });
        return "handled";
      }
      controlSeq += 1;
      const requestId = `dw-side-${controlSeq}`;
      const sideQuestion: AgentSideQuestion = {
        id: requestId,
        conversationId: sideConversation.id,
        command: name,
        question: arg,
        answer: "",
        status: "asking",
      };
      const question = sideFollowupQuestion(sideConversation.turns, arg);
      sideConversation.turns = [...sideConversation.turns, sideQuestion];
      activeSideQuestionRequestId = requestId;
      pendingSideQuestions.set(requestId, { sideQuestion });
      ctx.emit({ type: "side-question", sideQuestion });
      ctx.send({
        type: "control_request",
        request_id: requestId,
        request: { subtype: "side_question", question },
      });
      return "handled";
    }

    if (name === "/goal") {
      goalBeforeCommand = currentGoal;
      goalResponsePending = true;
      const goal = goalAfterCommand(currentGoal, text);
      if (goal !== undefined) {
        currentGoal = goal;
        ctx.emit({ type: "goal", goal });
      }
      return "prompt";
    }

    if (name === "/workflows" && workflowsByCallId.size > 0) {
      const running = [...workflowsByCallId.values()].filter(
        (workflow) =>
          workflow.status === "launching" || workflow.status === "running",
      ).length;
      ctx.emit({
        type: "notice",
        tone: "info",
        text:
          running > 0
            ? `Workflow progress is shown above the composer. ${running} ${
                running === 1 ? "workflow is" : "workflows are"
              } still running.`
            : "Workflow progress is shown above the composer.",
      });
      return "handled";
    }

    if (name === "/model" && arg) {
      // A structured switch, so the header can trust what it shows. The CLI
      // would also accept this as plain slash text, but its confirmation
      // sentence names a display label, not the id we were given.
      controlSeq += 1;
      const requestId = `dw-model-${controlSeq}`;
      pendingModelChanges.set(requestId, { model: arg, announce: true });
      ctx.emit({ type: "user", text });
      ctx.send({
        type: "control_request",
        request_id: requestId,
        request: { subtype: "set_model", model: arg },
      });
      return "handled";
    }

    if (name === "/effort" && arg) {
      // Claude also accepts two slash-only controls which do not appear
      // among the model's reasoning levels. The CLI checks their availability.
      const levels = [...new Set([...availableEfforts(ctx), "auto", "ultracode"])];
      const level = matchEffort(levels, arg);
      if (!level) {
        ctx.emit({ type: "user", text });
        ctx.emit({
          type: "notice",
          tone: "error",
          text: `Unknown effort "${arg}". Pick ${levels.slice(0, -1).join(", ")}, or ${levels.at(-1)}.`,
        });
        return "handled";
      }
      // Validated against the same set the CLI enforces, so the header can
      // move now; the CLI's own confirmation lands right behind it.
      ctx.emit({ type: "session", effort: level });
      return "prompt";
    }

    // Everything else — /compact, /clear, bare /model or /effort, and any
    // skill — the CLI interprets slash text itself, including answering
    // unknown commands with a synthetic "Unknown command" message.
    return "prompt";
  }

  function sendUserMessage(prompt: AgentPrompt, ctx: AdapterContext): void {
    const providerText = promptTextWithLocalSkills(prompt);
    ctx.send({
      type: "user",
      message: {
        role: "user",
        content: [
          ...prompt.images.map((image) => ({
            type: "image",
            source: {
              type: "base64",
              media_type: image.mimeType,
              data: imagePayloadBase64(image),
            },
          })),
          ...(providerText ? [{ type: "text", text: providerText }] : []),
        ],
      },
    });
  }

  /** One line from Claude's stdout. */
  function receiveFrame(line: string, ctx: AdapterContext): void {
    // Fast path: Claude emits every subagent token delta as a stream_event
    // carrying a string parent_tool_use_id. Only content_block_start tool_use
    // events are surfaced for subagents, so skip JSON.parse for ignored deltas.
    if (
      (line.startsWith('{"type":"stream_event",') ||
        line.startsWith('{"type": "stream_event",')) &&
      line.includes('"parent_tool_use_id":"') &&
      !line.includes('"content_block_start"')
    ) {
      return;
    }
    const frame = parseJson(line);
    if (!frame) return;
    const type = asString(frame.type);
    if (type === "system" || type === "result") readFastMode(frame, ctx);

    switch (type) {
      case "system": {
        if (asString(frame.subtype) !== "init") {
          const subtype = asString(frame.subtype) ?? "hook";
          if (subtype.includes("hook")) {
            const callId = asString(frame.hook_id) ?? asString(frame.uuid) ?? `hook-${++controlSeq}`;
            const failed = frame.error != null || subtype.includes("error");
            ctx.emit({
              type: "tool",
              callId,
              name: asString(frame.hook_name) ?? asString(frame.hook_event) ?? "hook",
              tool: "other",
              title: asString(frame.hook_name) ?? asString(frame.hook_event) ?? "Claude hook",
              status: failed ? "error" : subtype.includes("start") ? "running" : "done",
              output: asString(frame.output) ?? asString(frame.message) ?? "",
            });
          }
          handleNotificationFrame(frame, null, ctx);
          return;
        }
        const commands = asArray(frame.slash_commands)
          .map((name) => asString(name))
          .filter((name): name is string => name !== null)
          .map((name) => ({ name: `/${name}`, description: "" }));
        const skillRows: AgentExtension[] = commands.map((command) => ({
          id: `skill:${command.name.slice(1)}`,
          kind: "skill",
          name: command.name,
          description: command.description,
          enabled: true,
          callable: true,
          status: "ready",
          source: "Claude Code",
        }));
        const mcpRows: AgentExtension[] = asArray(frame.mcp_servers)
          .map((raw) => asRecord(raw))
          .filter((server): server is Record<string, unknown> => server !== null)
          .map((server) => {
            const status = asString(server.status) ?? "connected";
            return {
              id: `mcp:${asString(server.name) ?? "server"}`,
              kind: "mcp" as const,
              name: asString(server.name) ?? "MCP server",
              description: asString(server.description) ?? `Status: ${status}`,
              enabled: status !== "disabled",
              callable: false,
              status: status.includes("fail") ? ("error" as const) : status === "disabled" ? ("disabled" as const) : ("ready" as const),
              source: "Claude Code",
            };
          });
        const pluginRows: AgentExtension[] = asArray(frame.plugins)
          .map((raw) => asRecord(raw))
          .filter((plugin): plugin is Record<string, unknown> => plugin !== null)
          .map((plugin) => ({
            id: `plugin:${asString(plugin.id) ?? asString(plugin.name) ?? "plugin"}`,
            kind: "plugin",
            name: asString(plugin.name) ?? asString(plugin.id) ?? "Plugin",
            description: asString(plugin.description) ?? "",
            enabled: plugin.enabled !== false,
            callable: false,
            status: plugin.enabled === false ? "disabled" : "ready",
            source: asString(plugin.path) ?? "Claude Code",
          }));
        claudeSessionId = asString(frame.session_id) ?? claudeSessionId;
        activeModel = asString(frame.model) ?? activeModel;
        extensions = [...skillRows, ...mcpRows, ...pluginRows];
        ctx.emit({ type: "extensions", extensions, loading: false, error: null });
        // Prefer the raw model id from init (`claude-opus-5[1m]`); the
        // session already seeded the alias list for the picker.
        ctx.emit({
          type: "session",
          sessionId: asString(frame.session_id) ?? undefined,
          model: asString(frame.model) ?? undefined,
          cwd: asString(frame.cwd) ?? undefined,
          commands,
        });
        return;
      }
      case "stream_event": {
        const event = asRecord(frame.event);
        if (!event) return;
        const parentCallId =
          asString(frame.parent_tool_use_id) ?? asString(event.parent_tool_use_id);
        if (parentCallId) {
          // Subagent stream events belong to the child, never to root blocks/tools.
          const bgStatus = backgroundAgents.get(parentCallId);
          if (
            bgStatus !== "done" &&
            bgStatus !== "error" &&
            asString(event.type) === "content_block_start"
          ) {
            const block = asRecord(event.content_block);
            if (asString(block?.type) === "tool_use") {
              const toolName = asString(block?.name);
              if (toolName) {
                ctx.emit({
                  type: "tool",
                  callId: parentCallId,
                  subagent: { activity: `Using ${oneLine(toolName, 100)}` },
                });
              }
            }
          }
          return;
        }
        handleStreamEvent(event, ctx);
        return;
      }
      case "assistant": {
        const message = asRecord(frame.message);
        if (!message) return;
        const parentCallId =
          asString(frame.parent_tool_use_id) ??
          asString(message.parent_tool_use_id);
        if (parentCallId) {
          handleSubagentAssistant(message, parentCallId, ctx);
        } else {
          handleAssistant(message, frame, ctx);
        }
        return;
      }
      case "user": {
        const message = asRecord(frame.message);
        if (!message) return;
        handleNotificationFrame(frame, message, ctx);
        const parentCallId =
          asString(frame.parent_tool_use_id) ??
          asString(message.parent_tool_use_id);
        if (parentCallId) {
          handleSubagentToolResults(message, parentCallId, ctx);
        } else {
          handleToolResults(message, frame, ctx);
        }
        return;
      }
      case "queue-operation":
      case "attachment":
        handleNotificationFrame(frame, null, ctx);
        return;
      case "control_request":
        handleControlRequest(frame, ctx);
        return;
      case "control_response":
        handleControlResponse(frame, ctx);
        return;
      case "result":
        handleResult(frame, ctx);
        return;
      default:
        return;
    }
  }

  function checkpoint() {
    const state = structuredClone({
      version: 1, blocks: [...blocks], tools: [...tools], nestedTools: [...nestedTools],
      taskScopes: [...taskScopes].map(([scope, tasks]) => [scope, [...tasks]] as const),
      taskCreateKeys: [...taskCreateKeys],
      taskUpdateUndo: [...taskUpdateUndo].map(([id, undo]) => [id, { scope: undo.scope, tasks: [...undo.tasks] }] as const),
      workflowsByCallId: [...workflowsByCallId], workflowCallByTaskId: [...workflowCallByTaskId],
      backgroundAgentCallByTaskId: [...backgroundAgentCallByTaskId], backgroundAgents: [...backgroundAgents],
      shellTasks: [...shellTasks], foregroundReturned,
      latestWorkflowCallId, goalToolUndo: [...goalToolUndo], turnResultPending, interruptRequested,
      messageSeq, settledMessageSeq, controlSeq, initializeRequestId, lateInitializeId, initializedAt,
      catalogRequest, activeModel, fastMode, pendingFast,
      pendingPermissions: [...pendingPermissions],
      pendingModelChanges: [...pendingModelChanges].map(([id, entry]) => [id, { model: entry.model, announce: entry.announce }] as const),
      pendingAccessChanges: [...pendingAccessChanges], pendingSideQuestions: [...pendingSideQuestions],
      activeSideQuestionRequestId, sideConversation, seenTurnErrors: [...seenTurnErrors],
      currentGoal, goalBeforeCommand, goalResponsePending,
      claudeSessionId, revivalSuspects: [...revivalSuspects], settledAt: [...settledAt], healedHeldTurn,
    });
    return {
      ...state,
      // `catalog` and `extensions` are replaced immutably on updates.
      catalog: catalog.slice(),
      extensions: extensions.slice(),
    };
  }

  function restore(value: unknown): boolean {
    if (asRecord(value)?.version !== 1) return false;
    try {
      const saved = structuredClone(value) as ReturnType<typeof checkpoint>;
      const load = <K, V>(target: Map<K, V>, entries: ReadonlyArray<readonly [K, V]>) => {
        target.clear();
        for (const [key, entry] of entries) target.set(key, entry);
      };
      load(blocks, saved.blocks); load(tools, saved.tools); load(nestedTools, saved.nestedTools);
      load(taskScopes, saved.taskScopes.map(([scope, tasks]) => [scope, new Map(tasks)] as const));
      load(taskCreateKeys, saved.taskCreateKeys);
      load(taskUpdateUndo, saved.taskUpdateUndo.map(([id, undo]) => [id, { scope: undo.scope, tasks: new Map(undo.tasks) }] as const));
      load(workflowsByCallId, saved.workflowsByCallId); load(workflowCallByTaskId, saved.workflowCallByTaskId);
      load(backgroundAgentCallByTaskId, saved.backgroundAgentCallByTaskId); load(backgroundAgents, saved.backgroundAgents);
      load(shellTasks, saved.shellTasks ?? []);
      shellWatches.clear();
      for (const task of shellTasks.values()) delete task.stalledPid;
      foregroundReturned = saved.foregroundReturned ?? false;
      load(goalToolUndo, saved.goalToolUndo); load(pendingPermissions, saved.pendingPermissions);
      load(pendingModelChanges, saved.pendingModelChanges); load(pendingAccessChanges, saved.pendingAccessChanges);
      load(pendingSideQuestions, saved.pendingSideQuestions);
      seenTurnErrors.clear();
      for (const error of saved.seenTurnErrors) seenTurnErrors.add(error);
      ({ latestWorkflowCallId, turnResultPending, interruptRequested, messageSeq, settledMessageSeq,
        controlSeq, initializeRequestId, catalogRequest, activeSideQuestionRequestId,
        currentGoal, extensions, goalBeforeCommand, goalResponsePending } = saved);
      lateInitializeId = saved.lateInitializeId ?? null;
      initializedAt = saved.initializedAt ?? 0;
      catalog = saved.catalog ?? [];
      activeModel = saved.activeModel ?? null;
      fastMode = saved.fastMode ?? null;
      pendingFast = saved.pendingFast ?? null;
      sideConversation = saved.sideConversation ?? null;
      // Older checkpoints predate disk reconciliation.
      claudeSessionId = saved.claudeSessionId ?? null;
      revivalSuspects.clear();
      for (const callId of saved.revivalSuspects ?? []) revivalSuspects.add(callId);
      load(settledAt, saved.settledAt ?? []);
      healedHeldTurn = saved.healedHeldTurn ?? false;
      return true;
    } catch { return false; }
  }

  /**
   * A relaunched CLI keeps the conversation but not this bookkeeping. Agents
   * from the restored rows can still report back, or be resumed by
   * `SendMessage`, and those frames must find their original row.
   */
  function adoptTranscript(items: AgentItem[]): void {
    for (const item of items) {
      if (item.kind !== "tool" || toolKind(item.name) !== "task") continue;
      if (!tools.has(item.callId)) tools.set(item.callId, { name: item.name, partialInput: "" });
      const taskId = item.subagent?.taskId?.trim();
      if (taskId && !backgroundAgentCallByTaskId.has(taskId)) {
        backgroundAgentCallByTaskId.set(taskId, item.callId);
      }
    }
  }

  return {
    checkpoint,
    restore,
    adoptTranscript,
    canResume: () => true,
    endsOnStdinClose: true,
    // Background agents live inside the CLI. `--resume` does not revive them.
    backgroundWorkEndsWithProcess: true,

    // No `resume` here on purpose: `stream-json` has no method for swapping
    // conversations, so the session store relaunches the CLI with the flags
    // below. That is also what `claude --resume <id>` does interactively.
    args: (launch: AgentLaunch) => {
      const extra: string[] = [];
      if (launch.model) extra.push("--model", launch.model);
      if (launch.effort) extra.push("--effort", launch.effort);
      if (launch.resumeId) extra.push("--resume", launch.resumeId);
      else if (launch.resume) extra.push("--continue");
      return extra;
    },

    start: (ctx) => {
      // Discover the CLI's account-specific catalog before the first turn.
      // system/init only reports the active model, not the available choices.
      const accessMode = ctx.launch.accessMode ?? "default";
      if (accessMode !== "default") setAccessMode(accessMode, ctx, false);
      if (ctx.launch.program !== "claudex") {
        initializedAt = Date.now();
        initializeRequestId = `dw-initialize-${++controlSeq}`;
        ctx.send({
          type: "control_request",
          request_id: initializeRequestId,
          request: { subtype: "initialize" },
        });
      }
      ctx.emit({
        type: "session",
        capabilities: {
          inputs: {
            text: true,
            image: true,
            file: true,
            embeddedContext: true,
            skill: true,
            appMention: false,
          },
          interactions: { approvals: true, questions: true, forms: true, links: false },
          extensions: {
            skills: true,
            apps: false,
            plugins: true,
            mcp: true,
            hooks: true,
            workflows: true,
          },
          runtime: {
            backgroundTasks: true,
            terminals: true,
            worktrees: true,
            checkpointing: true,
            nativeFallback: true,
          },
        },
      });
      ctx.emit({ type: "status", status: "idle" });
    },

    receive: (line, ctx) => {
      lastFrameAt = Date.now();
      receiveFrame(line, ctx);
      scheduleReconcile(ctx);
    },

    observeProcesses: (state, snapshot, ctx) => {
      for (const task of shellTasks.values()) {
        if (task.status !== "running" || !task.timeout) continue;
        let watch = shellWatches.get(task.id);
        if (!watch) {
          // Read the existing tool row so checkpoints never duplicate shell input.
          const { callId, expectedStart } = task.timeout;
          const tool = state.items.find(item => item.kind === "tool" && item.callId === callId);
          if (tool?.kind !== "tool" || !tool.command) continue;
          watch = new ClaudeShellWatch(tool.command, expectedStart);
          shellWatches.set(task.id, watch);
        }
        const observed = watch.observe(state.termId, snapshot);
        if (observed === "missing") continue;
        if (observed === "exited") {
          finishShellTask(task.id, "stopped", ctx, true);
        } else if (task.stalledPid !== observed) {
          task.stalledPid = observed;
          emitRuntimeTasks(ctx);
        }
      }
    },

    reattached: (ctx, items) => {
      if (catalog.length) ctx.emit({ type: "session", models: catalog });
      refreshModels(ctx);
      // This process never tracked these running agents, so an earlier
      // process, now gone, left them. Nothing will ever report on them.
      for (const item of items) {
        if (item.kind !== "tool" || item.tool !== "task") continue;
        if (item.status !== "running" && item.status !== "pending") continue;
        if (backgroundAgents.get(item.callId) === "running" || openSyncTools.has(item.callId)) continue;
        if (isLiveWorkflowAgent(item.callId)) continue;
        ctx.emit({
          type: "tool",
          callId: item.callId,
          status: "error",
          ...(item.output.trim() ? {} : { output: ORPHANED_AGENT_OUTPUT }),
          subagent: { activity: "Stopped before reporting back", statusUnavailable: false },
        });
      }
      // The checkpoint can hold agents marked running while Claude itself is
      // idle and sends nothing that would start the disk check.
      scheduleReconcile(ctx, REVIVAL_CHECK_MS);
    },

    dispose: () => {
      disposed = true;
      clearTimeout(reconcileTimer);
      reconcileTimer = undefined;
    },

    prompt: (prompt, ctx) => {
      seenTurnErrors.clear();
      foregroundReturned = false;
      turnResultPending = false;
      healedHeldTurn = false;
      interruptRequested = false;
      ctx.emit({ type: "user", text: prompt.text, images: prompt.images });
      ctx.emit({ type: "status", status: "working" });
      sendUserMessage(prompt, ctx);
    },

    // Stream-json keeps stdin open while Claude is working. A user message
    // written during that time is applied to the active conversation at the
    // next safe processing boundary, which is Claude Code's steering path.
    steer: (prompt, ctx) => {
      ctx.emit({
        type: "user",
        text: prompt.text,
        images: prompt.images,
        sameTurn: true,
      });
      sendUserMessage(prompt, ctx);
      return true;
    },

    command: handleCommand,

    commandAvailableDuringTurn: (text) => /^\/(?:btw|side)(?:\s|$)/i.test(text.trim()),

    closeSide: () => {
      // A request still in flight settles into a closed conversation, which
      // the session drops, so a new side chat can start right away.
      sideConversation = null;
      activeSideQuestionRequestId = null;
    },

    configure: (kind, value, ctx) => {
      if (kind !== "model") return false;
      // A picker selection can outlive its catalog while a turn is running.
      // Explicit /model commands still go to Claude, including custom IDs.
      if (catalog.length && !catalog.some(model => model.id === value || model.resolvedModel === value)) {
        throw new Error(`Claude no longer offers "${value}". Choose a model before retrying.`);
      }
      return new Promise<boolean>((resolve, reject) => {
        controlSeq += 1;
        const requestId = `dw-model-${controlSeq}`;
        pendingModelChanges.set(requestId, {
          model: value,
          announce: false,
          resolve: () => resolve(true),
          reject,
        });
        ctx.send({
          type: "control_request",
          request_id: requestId,
          request: { subtype: "set_model", model: value },
        });
      }).then((accepted) => {
        ctx.emit({ type: "notice", tone: "info", text: `Model set to ${value}.` });
        return accepted;
      });
    },

    configureAccess: (mode, ctx) => {
      setAccessMode(mode, ctx, true);
      return true;
    },

    interrupt: (ctx) => {
      interruptRequested = true;
      turnResultPending = false;
      settleRunningWork(ctx, "error", true);
      controlSeq += 1;
      ctx.send({
        type: "control_request",
        request_id: `dw-int-${controlSeq}`,
        request: { subtype: "interrupt" },
      });
    },

    respond: (permissionId, optionId, ctx) => {
      const pending = pendingPermissions.get(permissionId);
      if (!pending) return;
      pendingPermissions.delete(permissionId);
      const allowed = optionId === "allow";
      ctx.send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: pending.requestId,
          response: allowed
            ? { behavior: "allow", updatedInput: pending.input }
            : {
                behavior: "deny",
                // A skipped question is not a refused tool. Saying which one
                // happened is the difference between Claude asking again in a
                // better way and Claude assuming it is not allowed to ask.
                message: pending.questions
                  ? "The user skipped the question without answering. Continue with your own best judgement, or ask again if you truly cannot proceed."
                  : "Denied in Duckweed",
              },
        },
      });
      ctx.emit({ type: "permission", permission: null });
      ctx.emit({ type: "status", status: "working" });
    },

    /**
     * Hand the user's choices back as the tool's own input.
     *
     * Claude Code's `AskUserQuestion` takes its result from an `answers` map
     * the client fills in: question text to answer text, several choices
     * comma-separated, with anything the user typed alongside a choice carried
     * as an annotation note. Allowing the call with those filled in is what
     * actually answers the question. Verified against claude 2.1.220, which
     * replies "The user answered: …" and reads it back correctly.
     */
    answer: (permissionId, answers, ctx) => {
      const pending = pendingPermissions.get(permissionId);
      if (!pending?.questions) return;
      pendingPermissions.delete(permissionId);

      const asked = new Map(pending.questions.map((question) => [question.id, question]));
      const collected: Record<string, string> = {};
      const annotations: Record<string, { notes: string }> = {};
      for (const reply of answers) {
        const question = asked.get(reply.questionId);
        if (!question) continue;
        const custom = reply.custom?.trim() ?? "";
        // Text on its own is the answer; text beside a choice is a note about
        // that choice, which is exactly the distinction the tool draws.
        const text = reply.labels.length ? reply.labels.join(", ") : custom;
        if (!text) continue;
        collected[question.question] = text;
        if (custom && reply.labels.length) annotations[question.question] = { notes: custom };
      }

      ctx.send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: pending.requestId,
          response: {
            behavior: "allow",
            updatedInput: {
              ...pending.input,
              answers: collected,
              ...(Object.keys(annotations).length ? { annotations } : {}),
            },
          },
        },
      });
      ctx.emit({ type: "permission", permission: null });
      ctx.emit({ type: "status", status: "working" });
    },
    refreshModels,
    refreshExtensions: () => extensions.map((extension) => ({ ...extension })),
    refreshTasks: () => runtimeTaskRows(),
  };
}
