import { normalizeProjectPath } from "./agents/history";
import { joinPath, skillsUnder, type SkillIo } from "./agents/localSkills";
import { homeDir, listDir, readFile } from "./ipc";

/**
 * What an agent reads before it answers in this project: instruction files,
 * local skills and MCP servers.
 *
 * Every provider keeps these in its own place and none of them shows the
 * others', so a thread can behave differently from its neighbour for reasons
 * that are invisible from the conversation. This gathers them in one list.
 */

export type ContextScope = "project" | "user";

export interface ContextFile {
  path: string;
  /** Path as the user would name it: `AGENTS.md`, `~/.claude/CLAUDE.md`. */
  label: string;
  scope: ContextScope;
  /** Which agents load the file. */
  readers: string;
  lines: number;
  /** Files pulled in with an `@path` line. */
  imports: string[];
}

export interface ContextSkill {
  name: string;
  description: string;
  path: string;
  /** Who can use it: `User` for every agent, `User (claude, codex)` otherwise. */
  source: string;
  scope: ContextScope;
}

export interface ContextServer {
  name: string;
  /** Provider whose configuration declares the server. */
  agent: string;
  scope: ContextScope;
  /** Program or host. Arguments and URL paths are left out: they hold keys. */
  target: string;
  transport: "stdio" | "http";
  /** Configuration file that declares it. */
  path: string;
}

export interface ProjectContext {
  instructions: ContextFile[];
  skills: ContextSkill[];
  servers: ContextServer[];
}

/** Search metadata only. Never read files or index server secrets. */
export function filterProjectContext(
  context: ProjectContext,
  scope: ContextScope | "all",
  query: string,
): ProjectContext {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (scope === "all" && !terms.length) return context;
  const matches = (item: ContextScope, ...fields: string[]) => {
    if (scope !== "all" && item !== scope) return false;
    const text = fields.join(" ").toLowerCase();
    return terms.every((term) => text.includes(term));
  };
  return {
    instructions: context.instructions.filter((file) =>
      matches(file.scope, file.label, file.readers, ...file.imports),
    ),
    skills: context.skills.filter((skill) =>
      matches(skill.scope, skill.name, skill.description, skill.source),
    ),
    servers: context.servers.filter((server) =>
      matches(server.scope, server.name, server.agent, server.target, server.transport),
    ),
  };
}

/** Link local imports relative to the declaring file. Keep other references as plain text. */
export function instructionImportPath(file: string, reference: string): string | null {
  if (/^[~\\/]|:/.test(reference)) return null;
  const parts = reference.split(/[\\/]+/).filter((part) => part && part !== ".");
  if (!parts.length || parts.includes("..")) return null;
  const start = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1;
  if (!start) return null;
  return file.slice(0, start) + parts.join(file[start - 1]);
}

const defaultIo: SkillIo = { homeDir, listDir, readFile };

interface InstructionSpot {
  parts: string[];
  readers: string;
}

const PROJECT_INSTRUCTIONS: InstructionSpot[] = [
  { parts: ["AGENTS.md"], readers: "Codex, Cursor, OpenCode, Grok" },
  { parts: ["CLAUDE.md"], readers: "Claude" },
  { parts: ["CLAUDE.local.md"], readers: "Claude, this machine only" },
  { parts: [".claude", "CLAUDE.md"], readers: "Claude" },
  { parts: ["GEMINI.md"], readers: "Antigravity, Gemini" },
  { parts: [".cursorrules"], readers: "Cursor" },
  { parts: [".github", "copilot-instructions.md"], readers: "Copilot" },
];

const USER_INSTRUCTIONS: InstructionSpot[] = [
  { parts: [".claude", "CLAUDE.md"], readers: "Claude" },
  { parts: [".codex", "AGENTS.md"], readers: "Codex" },
  { parts: [".gemini", "GEMINI.md"], readers: "Antigravity, Gemini" },
  { parts: [".config", "opencode", "AGENTS.md"], readers: "OpenCode" },
];

/** Every provider folder that can hold a `skills` directory. */
const SKILL_DIRS = [".agents", ".claude", ".codex", ".cursor", ".grok", ".opencode", ".agent"];

/** `@docs/rules.md` on a line of its own is an import in Claude and Codex files. */
export function instructionImports(content: string): string[] {
  const imports: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*@([^\s@]+)\s*$/.exec(line);
    if (match && !imports.includes(match[1])) imports.push(match[1]);
  }
  return imports;
}

function lineCount(content: string): number {
  if (!content) return 0;
  const lines = content.split(/\r?\n/);
  return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

async function readText(path: string, io: SkillIo): Promise<string | null> {
  try {
    const file = await io.readFile(path);
    return file.binary || file.too_large ? null : file.content;
  } catch {
    // Most candidate paths do not exist, which is the normal case.
    return null;
  }
}

async function instructionsIn(
  root: string,
  spots: InstructionSpot[],
  scope: ContextScope,
  io: SkillIo,
): Promise<ContextFile[]> {
  const found = await Promise.all(
    spots.map(async (spot): Promise<ContextFile | null> => {
      const path = joinPath(root, ...spot.parts);
      const content = await readText(path, io);
      if (content === null) return null;
      return {
        path,
        label: (scope === "user" ? "~/" : "") + spot.parts.join("/"),
        scope,
        readers: spot.readers,
        lines: lineCount(content),
        imports: instructionImports(content),
      };
    }),
  );
  return found.filter((file): file is ContextFile => file !== null);
}

/**
 * Skills of one scope, one row per name.
 *
 * The same skill is usually installed once per provider folder. Listing every
 * copy hides the list behind its own repetition, so copies fold into one row
 * that names the providers. The shared `.agents` copy reaches every agent and
 * is the one a click opens.
 */
async function skillsIn(root: string, scope: ContextScope, io: SkillIo): Promise<ContextSkill[]> {
  const prefix = scope === "user" ? "User" : "Project";
  const found = await Promise.all(
    SKILL_DIRS.map(async (dir) => ({
      provider: dir === ".agents" ? null : dir.slice(1),
      skills: await skillsUnder({ path: joinPath(root, dir, "skills"), source: prefix, priority: 0 }, io),
    })),
  );
  const merged = new Map<string, { skill: ContextSkill; shared: boolean; providers: string[] }>();
  for (const { provider, skills } of found) {
    for (const skill of skills) {
      if (!skill.path) continue;
      const key = skill.name.toLowerCase();
      const entry = merged.get(key) ?? {
        skill: { name: skill.name, description: skill.description, path: skill.path, source: prefix, scope },
        shared: false,
        providers: [],
      };
      if (provider === null) entry.shared = true;
      else if (!entry.providers.includes(provider)) entry.providers.push(provider);
      merged.set(key, entry);
    }
  }
  return [...merged.values()].map(({ skill, shared, providers }) => ({
    ...skill,
    source: shared || providers.length === 0 ? prefix : `${prefix} (${providers.join(", ")})`,
  }));
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function baseName(command: string): string {
  const name = command.trim().split(/[\\/]/).pop() ?? "";
  return name.replace(/\.(?:exe|cmd|bat)$/i, "");
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || "remote";
  } catch {
    return "remote";
  }
}

/** Reduce one declared server to what is safe and useful to show. */
function describeServer(value: unknown): Pick<ContextServer, "target" | "transport"> | null {
  const server = record(value);
  if (!server) return null;
  const url = [server.url, server.httpUrl, server.serverUrl].find(
    (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
  );
  if (url) return { target: hostOf(url), transport: "http" };
  // OpenCode writes the command as an argv array.
  const command = Array.isArray(server.command) ? server.command[0] : server.command;
  if (typeof command === "string" && command.trim()) {
    return { target: baseName(command) || "command", transport: "stdio" };
  }
  return null;
}

/** Servers in a JSON object keyed by server name. */
export function serversFromJson(
  servers: unknown,
  base: Pick<ContextServer, "agent" | "scope" | "path">,
): ContextServer[] {
  const table = record(servers);
  if (!table) return [];
  return Object.entries(table).flatMap(([name, value]) => {
    const described = describeServer(value);
    return described ? [{ name, ...base, ...described }] : [];
  });
}

/**
 * `[mcp_servers.name]` tables in a Codex `config.toml`.
 *
 * A full TOML parser is not worth carrying for two keys. Only bare tables are
 * read; a dotted child such as `[mcp_servers.name.env]` belongs to its parent
 * and is skipped, which also keeps secrets in `env` out of the result.
 */
export function serversFromToml(
  content: string,
  base: Pick<ContextServer, "agent" | "scope" | "path">,
): ContextServer[] {
  const servers: ContextServer[] = [];
  let current: { name: string; command?: string; url?: string } | null = null;
  const flush = () => {
    if (!current) return;
    if (current.url) {
      servers.push({ name: current.name, ...base, target: hostOf(current.url), transport: "http" });
    } else if (current.command) {
      servers.push({
        name: current.name,
        ...base,
        target: baseName(current.command) || "command",
        transport: "stdio",
      });
    }
    current = null;
  };
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    const table = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (table) {
      flush();
      const name = /^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/.exec(table[1]);
      if (name) current = { name: name[1] ?? name[2] ?? name[3] };
      continue;
    }
    if (!current) continue;
    const field = /^(command|url)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(line);
    if (!field) continue;
    const value = field[2] !== undefined ? field[2].replace(/\\(.)/g, "$1") : field[3];
    if (field[1] === "command") current.command = value;
    else current.url = value;
  }
  flush();
  return servers;
}

function parseJson(content: string | null): Record<string, unknown> | null {
  if (!content) return null;
  try {
    return record(JSON.parse(content));
  } catch {
    return null;
  }
}

async function jsonServers(
  path: string,
  key: "mcpServers" | "mcp",
  base: Pick<ContextServer, "agent" | "scope">,
  io: SkillIo,
): Promise<ContextServer[]> {
  const config = parseJson(await readText(path, io));
  return config ? serversFromJson(config[key], { ...base, path }) : [];
}

async function tomlServers(
  path: string,
  base: Pick<ContextServer, "agent" | "scope">,
  io: SkillIo,
): Promise<ContextServer[]> {
  const content = await readText(path, io);
  return content ? serversFromToml(content, { ...base, path }) : [];
}

/** Claude keeps user servers and per-project private servers in one file. */
async function claudeUserServers(home: string, cwd: string, io: SkillIo): Promise<ContextServer[]> {
  const path = joinPath(home, ".claude.json");
  const config = parseJson(await readText(path, io));
  if (!config) return [];
  const servers = serversFromJson(config.mcpServers, { agent: "Claude", scope: "user", path });
  const projects = record(config.projects);
  if (projects) {
    const wanted = normalizeProjectPath(cwd);
    for (const [projectPath, value] of Object.entries(projects)) {
      if (normalizeProjectPath(projectPath) !== wanted) continue;
      servers.push(
        ...serversFromJson(record(value)?.mcpServers, { agent: "Claude", scope: "project", path }),
      );
    }
  }
  return servers;
}

function byName<T extends { name: string }>(a: T, b: T): number {
  return a.name.localeCompare(b.name);
}

/** Read everything the agents in `cwd` are configured with. Never rejects. */
export async function discoverProjectContext(
  cwd: string,
  io: SkillIo = defaultIo,
): Promise<ProjectContext> {
  const home = await io.homeDir();
  const [projectFiles, userFiles, projectSkills, userSkills, ...serverLists] = await Promise.all([
    instructionsIn(cwd, PROJECT_INSTRUCTIONS, "project", io),
    instructionsIn(home, USER_INSTRUCTIONS, "user", io),
    skillsIn(cwd, "project", io),
    skillsIn(home, "user", io),
    jsonServers(joinPath(cwd, ".mcp.json"), "mcpServers", { agent: "Claude", scope: "project" }, io),
    claudeUserServers(home, cwd, io),
    tomlServers(joinPath(cwd, ".codex", "config.toml"), { agent: "Codex", scope: "project" }, io),
    tomlServers(joinPath(home, ".codex", "config.toml"), { agent: "Codex", scope: "user" }, io),
    jsonServers(joinPath(cwd, ".cursor", "mcp.json"), "mcpServers", { agent: "Cursor", scope: "project" }, io),
    jsonServers(joinPath(home, ".cursor", "mcp.json"), "mcpServers", { agent: "Cursor", scope: "user" }, io),
    jsonServers(joinPath(cwd, ".gemini", "settings.json"), "mcpServers", { agent: "Gemini", scope: "project" }, io),
    jsonServers(joinPath(home, ".gemini", "settings.json"), "mcpServers", { agent: "Gemini", scope: "user" }, io),
    jsonServers(joinPath(cwd, "opencode.json"), "mcp", { agent: "OpenCode", scope: "project" }, io),
    jsonServers(joinPath(home, ".config", "opencode", "opencode.json"), "mcp", { agent: "OpenCode", scope: "user" }, io),
  ]);

  // The same skill folder can be reachable through two provider roots.
  const skills = new Map<string, ContextSkill>();
  for (const skill of [...projectSkills, ...userSkills]) {
    const key = normalizeProjectPath(skill.path);
    if (!skills.has(key)) skills.set(key, skill);
  }

  // Opening the home folder as a project makes both scopes name the same file.
  const instructions = new Map<string, ContextFile>();
  for (const file of [...projectFiles, ...userFiles]) {
    const key = normalizeProjectPath(file.path);
    if (!instructions.has(key)) instructions.set(key, file);
  }

  const projectFirst = <T extends { scope: ContextScope; name: string }>(a: T, b: T) =>
    a.scope === b.scope ? byName(a, b) : a.scope === "project" ? -1 : 1;

  return {
    instructions: [...instructions.values()],
    skills: [...skills.values()].sort(projectFirst),
    servers: serverLists.flat().sort(projectFirst),
  };
}
