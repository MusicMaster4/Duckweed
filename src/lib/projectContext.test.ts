import { describe, expect, test } from "bun:test";

import type { DirEntry, FileContent } from "./types";
import {
  discoverProjectContext,
  filterProjectContext,
  instructionImportPath,
  instructionImports,
  serversFromJson,
  serversFromToml,
} from "./projectContext";

function entry(path: string, name: string, isDir: boolean): DirEntry {
  return { path, name, is_dir: isDir, ignored: false };
}

function io(files: Record<string, string>, directories: Record<string, DirEntry[]> = {}) {
  return {
    homeDir: async () => "C:/Users/me",
    listDir: async (path: string) => {
      const value = directories[path];
      if (!value) throw new Error("missing");
      return value;
    },
    readFile: async (path: string) => {
      if (!(path in files)) throw new Error("missing");
      return {
        path,
        content: files[path],
        binary: false,
        too_large: false,
        size: files[path].length,
      } satisfies FileContent;
    },
  };
}

describe("project context", () => {
  test("finds import lines without mistaking mentions for them", () => {
    expect(instructionImports("@AGENTS.md\n\nAsk @sam about this.\n  @docs/rules.md  \n@AGENTS.md")).toEqual([
      "AGENTS.md",
      "docs/rules.md",
    ]);
  });

  test("opens relative imports beside their declaring file and leaves external references inert", () => {
    expect(instructionImportPath("H:\\app\\.claude\\CLAUDE.md", "./docs/rules.md")).toBe(
      "H:\\app\\.claude\\docs\\rules.md",
    );
    expect(instructionImportPath("/repo/CLAUDE.md", "AGENTS.md")).toBe("/repo/AGENTS.md");
    for (const ref of ["/etc/hosts", "../secret", "docs\\..\\key", "~/.config", "https://example.com",
      "\\\\server\\share", "C:\\docs\\secret.md"]) {
      expect(instructionImportPath("/repo/CLAUDE.md", ref)).toBeNull();
    }
  });

  test("combines scope and search terms across safe metadata without changing the source", async () => {
    const context = await discoverProjectContext(
      "H:/repo",
      io({
        "H:/repo/AGENTS.md": "User text should not enter the index.",
        "H:/repo/CLAUDE.md": "@docs/rules.md",
        "C:/Users/me/.claude/CLAUDE.md": "Be brief.",
        "H:/repo/.mcp.json": JSON.stringify({
          mcpServers: {
            search: { url: "https://tools.example.org/private-token" },
            external: { url: "file:///private-token" },
          },
        }),
      }),
    );
    const all = filterProjectContext(context, "all", "  claUDE  ");
    expect(all.instructions.map((file) => file.scope)).toEqual(["project", "user"]);
    expect(all.servers).toHaveLength(2);
    expect(filterProjectContext(context, "project", "claude rules").instructions).toEqual([context.instructions[1]]);
    expect(filterProjectContext(context, "user", "").instructions).toEqual([context.instructions[2]]);
    expect(filterProjectContext(context, "user", "example").servers).toHaveLength(0);
    expect(filterProjectContext(context, "all", "claude  tools").servers.map((server) => server.name))
      .toEqual(["search"]);
    expect(filterProjectContext(context, "all", "private-token").servers).toHaveLength(0);
    expect(filterProjectContext(context, "all", "index").instructions).toHaveLength(0);
    expect(filterProjectContext(context, "all", "  ")).toBe(context);
    expect(context.instructions).toHaveLength(3);
  });

  test("describes servers by program or host and never by their arguments", () => {
    const servers = serversFromJson(
      {
        github: { command: "C:\\tools\\npx.cmd", args: ["-y", "server", "--token", "secret-token"] },
        linear: { type: "http", url: "https://mcp.linear.app/sse?key=secret-key" },
        local: { type: "local", command: ["uvx", "server", "--key", "secret-arg"] },
        broken: "not a server",
      },
      { agent: "Claude", scope: "project", path: "H:/repo/.mcp.json" },
    );
    expect(servers.map((server) => [server.name, server.transport, server.target])).toEqual([
      ["github", "stdio", "npx"],
      ["linear", "http", "mcp.linear.app"],
      ["local", "stdio", "uvx"],
    ]);
    expect(JSON.stringify(servers)).not.toContain("secret");
  });

  test("reads Codex server tables and skips their env children", () => {
    const servers = serversFromToml(
      [
        'model = "gpt"',
        "[mcp_servers.docs]",
        'command = "npx"',
        'args = ["-y", "docs-server"]',
        "[mcp_servers.docs.env]",
        'command = "leaked"',
        'API_KEY = "secret"',
        '[mcp_servers."remote api"]',
        "url = 'https://example.com/mcp/secret-path'",
        "[profiles.fast]",
        'command = "ignored"',
      ].join("\n"),
      { agent: "Codex", scope: "user", path: "C:/Users/me/.codex/config.toml" },
    );
    expect(servers.map((server) => [server.name, server.transport, server.target])).toEqual([
      ["docs", "stdio", "npx"],
      ["remote api", "http", "example.com"],
    ]);
  });

  test("gathers instructions, skills and servers from the project and the user", async () => {
    const context = await discoverProjectContext(
      "H:/repo",
      io(
        {
          "H:/repo/AGENTS.md": "Write in English.\nNo glow.\n",
          "H:/repo/CLAUDE.md": "@AGENTS.md",
          "C:/Users/me/.claude/CLAUDE.md": "Be brief.",
          "H:/repo/.claude/skills/release/SKILL.md": "---\nname: release\ndescription: Cut a release\n---\n",
          "C:/Users/me/.agents/skills/unslop/SKILL.md": "---\nname: unslop\ndescription: Plain prose\n---\n",
          "H:/repo/.mcp.json": JSON.stringify({ mcpServers: { browser: { command: "node" } } }),
          "C:/Users/me/.claude.json": JSON.stringify({
            mcpServers: { memory: { command: "uvx" } },
            projects: {
              "h:\\repo\\": { mcpServers: { private: { url: "http://localhost:9000/mcp" } } },
              "H:/other": { mcpServers: { elsewhere: { command: "node" } } },
            },
          }),
          "C:/Users/me/.codex/config.toml": '[mcp_servers.docs]\ncommand = "npx"\n',
        },
        {
          "H:/repo/.claude/skills": [entry("H:/repo/.claude/skills/release", "release", true)],
          "H:/repo/.claude/skills/release": [
            entry("H:/repo/.claude/skills/release/SKILL.md", "SKILL.md", false),
          ],
          "C:/Users/me/.agents/skills": [entry("C:/Users/me/.agents/skills/unslop", "unslop", true)],
          "C:/Users/me/.agents/skills/unslop": [
            entry("C:/Users/me/.agents/skills/unslop/SKILL.md", "SKILL.md", false),
          ],
        },
      ),
    );

    expect(context.instructions.map((file) => [file.label, file.scope, file.lines])).toEqual([
      ["AGENTS.md", "project", 2],
      ["CLAUDE.md", "project", 1],
      ["~/.claude/CLAUDE.md", "user", 1],
    ]);
    expect(context.instructions[1].imports).toEqual(["AGENTS.md"]);
    expect(context.skills.map((skill) => [skill.name, skill.source])).toEqual([
      ["release", "Project (claude)"],
      ["unslop", "User"],
    ]);
    expect(filterProjectContext(context, "project", "claude cut").skills).toEqual([context.skills[0]]);
    expect(filterProjectContext(context, "user", "prose").skills).toEqual([context.skills[1]]);
    // Project servers first; another project's private server never appears.
    expect(context.servers.map((server) => [server.name, server.agent, server.scope])).toEqual([
      ["browser", "Claude", "project"],
      ["private", "Claude", "project"],
      ["docs", "Codex", "user"],
      ["memory", "Claude", "user"],
    ]);
  });

  test("copies of one skill in several provider folders fold into one row", async () => {
    const skill = (root: string, name: string) => ({
      [`${root}/skills`]: [entry(`${root}/skills/${name}`, name, true)],
      [`${root}/skills/${name}`]: [entry(`${root}/skills/${name}/SKILL.md`, "SKILL.md", false)],
    });
    const body = (name: string) => `---
name: ${name}
description: Does ${name}
---
`;
    const context = await discoverProjectContext(
      "H:/repo",
      io(
        {
          "C:/Users/me/.agents/skills/send/SKILL.md": body("send"),
          "C:/Users/me/.claude/skills/send/SKILL.md": body("send"),
          "C:/Users/me/.claude/skills/docs/SKILL.md": body("docs"),
          "C:/Users/me/.codex/skills/docs/SKILL.md": body("docs"),
          "H:/repo/.claude/skills/send/SKILL.md": body("send"),
        },
        {
          ...skill("C:/Users/me/.agents", "send"),
          "C:/Users/me/.claude/skills": [
            entry("C:/Users/me/.claude/skills/send", "send", true),
            entry("C:/Users/me/.claude/skills/docs", "docs", true),
          ],
          "C:/Users/me/.claude/skills/send": [entry("C:/Users/me/.claude/skills/send/SKILL.md", "SKILL.md", false)],
          "C:/Users/me/.claude/skills/docs": [entry("C:/Users/me/.claude/skills/docs/SKILL.md", "SKILL.md", false)],
          ...skill("C:/Users/me/.codex", "docs"),
          ...skill("H:/repo/.claude", "send"),
        },
      ),
    );
    // The project's own copy stays apart from the user's: it shadows it.
    expect(context.skills.map((item) => [item.name, item.source, item.path])).toEqual([
      ["send", "Project (claude)", "H:/repo/.claude/skills/send/SKILL.md"],
      ["docs", "User (claude, codex)", "C:/Users/me/.claude/skills/docs/SKILL.md"],
      ["send", "User", "C:/Users/me/.agents/skills/send/SKILL.md"],
    ]);
  });

  test("a project with nothing configured is empty, not an error", async () => {
    expect(await discoverProjectContext("H:/empty", io({}))).toEqual({
      instructions: [],
      skills: [],
      servers: [],
    });
  });
});
