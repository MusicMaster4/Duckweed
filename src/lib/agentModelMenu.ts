import { effortsFor, findModelChoice, type AgentSessionState } from "./agents/types";

export type AgentModelCatalog = Pick<AgentSessionState, "commands" | "models" | "model" | "nextModel" | "effort" | "nextEffort">;

/** Project the choices for the next send consistently across chips, slash completion and Android. */
export function agentModelMenu(session: AgentModelCatalog) {
  const model = session.nextModel ?? session.model;
  const choice = findModelChoice(model, session.models);
  const efforts = choice?.efforts ?? effortsFor({ model, models: session.models });
  const requested = session.nextEffort ?? session.effort;
  const effort = requested && (session.nextModel || requested === "persistent") &&
    session.models.length && !efforts.includes(requested) ? null : requested;
  // ACP can advertise a reasoning configuration without advertising a
  // corresponding slash command. Duckweed handles the command locally.
  const commands = efforts.length && !session.commands.some(row => row.name === "/effort")
    ? [...session.commands, { name: "/effort", description: "Change reasoning effort" }]
    : session.commands;
  return { model, choice, effort, efforts, commands };
}
