import { effortsFor, findModelChoice, type AgentSessionState } from "./agents/types";

export type AgentModelCatalog = Pick<AgentSessionState, "commands" | "models" | "model" | "nextModel" | "effort" | "nextEffort"> &
  Partial<Pick<AgentSessionState, "agent">>;

// Codex uses a single wire value for the mode and ordinary effort levels.
// Keep the full provider catalog for validation, but separate the controls.
function pickerLevels(agent: AgentModelCatalog["agent"], levels: string[]) {
  return agent === "codex" ? levels.filter(level => level !== "persistent") : levels;
}

export function modelDescription(session: AgentModelCatalog, model: AgentModelCatalog["models"][number]) {
  return model.resolvedModel ?? (model.id !== model.label ? model.id : pickerLevels(session.agent, model.efforts).join(", "));
}

/** Project the choices for the next send consistently across chips, slash completion and Android. */
export function agentModelMenu(session: AgentModelCatalog) {
  const model = session.nextModel ?? session.model;
  const choice = findModelChoice(model, session.models);
  const levels = choice?.efforts ?? effortsFor({ model, models: session.models });
  const requested = session.nextEffort ?? session.effort;
  const selected = requested && (session.nextModel || requested === "persistent") &&
    session.models.length && !levels.includes(requested) ? null : requested;
  const persistent = session.agent === "codex" && selected === "persistent";
  const efforts = persistent ? [] : pickerLevels(session.agent, levels);
  const effort = persistent ? null : selected;
  // ACP can advertise a reasoning configuration without advertising a
  // corresponding slash command. Duckweed handles the command locally.
  const commands = persistent ? session.commands.filter(row => row.name !== "/effort")
    : efforts.length && !session.commands.some(row => row.name === "/effort")
    ? [...session.commands, { name: "/effort", description: "Change reasoning effort" }]
    : session.commands;
  return { model, choice, effort, efforts, commands, persistent };
}

/** null hides an unavailable toggle. The effort picker and the infinity
 * button always target the same model, including a staged selection. */
export function agentModes(session: AgentSessionState) {
  const selected = findModelChoice(session.nextModel ?? session.model ?? "default", session.models);
  const efforts = selected?.efforts ?? [];
  const effort = session.nextEffort ?? session.effort;
  const slash = session.commands?.some(row => row.name === "/fast");
  let fast: boolean | null = null;
  if (session.agent === "codex") {
    if (selected?.supportsFastMode) fast = session.serviceTier === "priority";
  } else if (session.agent === "claude") {
    // Claude omits supportsFastMode on incompatible models. Older catalogs
    // without any speed metadata may still advertise the session flag.
    const legacy = slash && !session.models.some(row => row.supportsFastMode !== undefined);
    if (session.fastMode && (selected?.supportsFastMode || legacy)) fast = session.fastMode !== "off";
  } else if (!session.nextModel && (session.fastMode != null || slash)) {
    fast = session.fastMode === "on";
  }
  const previous = session.agent === "codex" && efforts.includes("persistent")
    ? [session.effortBeforePersistent, session.effort, selected?.defaultEffort, "ultra", ...efforts]
        .find(level => level && level !== "persistent" && efforts.includes(level))
    : undefined;
  const persistent = previous ? effort === "persistent" : null;
  const unavailable = !!session.loadingHistory || !!session.authenticationRequired ||
    ["starting", "error", "exited"].includes(session.status);
  return {
    fast, persistent, previous,
    fastDisabled: unavailable || session.status !== "idle" || !!session.fastModePending,
    persistentDisabled: unavailable,
  };
}
