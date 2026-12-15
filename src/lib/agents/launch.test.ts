import { describe, expect, test } from "bun:test";

import { freshAgentLaunch, parseAgentLaunch, projectAgentLaunch, tokenize } from "./launch";

describe("tokenize", () => {
  test("keeps a quoted prompt as one word", () => {
    expect(tokenize(`claude "fix the login bug"`)).toEqual(["claude", "fix the login bug"]);
  });

  test("handles single quotes and escaped quotes", () => {
    expect(tokenize(`grok 'say "hi"'`)).toEqual(["grok", 'say "hi"']);
    expect(tokenize(`codex "a \\"b\\" c"`)).toEqual(["codex", 'a "b" c']);
  });

  test("keeps an empty quoted argument", () => {
    expect(tokenize(`claude ""`)).toEqual(["claude", ""]);
  });
});

describe("parseAgentLaunch", () => {
  test.each(["codex --no-daemon", "codex --remote ws://localhost:8080", "codex --remote-auth-token-env CODEX_REMOTE_TOKEN"])("keeps native transports in the terminal: %s", (command) => {
    expect(parseAgentLaunch(command)).toBeNull();
  });
  test("claims a bare launch of every supported agent", () => {
    expect(parseAgentLaunch("claude")?.agent).toBe("claude");
    expect(parseAgentLaunch("codex")?.agent).toBe("codex");
    expect(parseAgentLaunch("cursor-agent")?.agent).toBe("cursor");
    expect(parseAgentLaunch("grok")?.agent).toBe("grok");
    expect(parseAgentLaunch("opencode")?.agent).toBe("opencode");
    expect(parseAgentLaunch("agy")?.agent).toBe("antigravity");
    expect(parseAgentLaunch("antigravity")?.agent).toBe("antigravity");
    expect(parseAgentLaunch("antigravity-cli")?.agent).toBe("antigravity");
    expect(parseAgentLaunch("agy-work")?.program).toBe("agy");
  });

  test("parses Antigravity conversation, mode, sandbox, and passthrough flags", () => {
    const resumed = parseAgentLaunch(
      `agy --conversation sess-42 --mode plan --model gemini-4-neon --effort xhigh --sandbox "inspect the repo"`,
    );
    expect(resumed).toMatchObject({
      agent: "antigravity",
      program: "agy",
      resumeId: "sess-42",
      accessMode: "read-only",
      model: "gemini-4-neon",
      effort: "xhigh",
      prompt: "inspect the repo",
      forwardArgs: ["--sandbox"],
    });

    expect(parseAgentLaunch("agy --mode=accept-edits")?.accessMode).toBe("workspace");
    expect(parseAgentLaunch("agy --mode auto")?.accessMode).toBe("auto");
    expect(parseAgentLaunch("agy --conversation=abc-123")?.resumeId).toBe("abc-123");
    expect(parseAgentLaunch("agy -c")?.resume).toBe(true);
    expect(
      parseAgentLaunch("agy --dangerously-skip-permissions --add-dir ../shared --agent research"),
    ).toMatchObject({
      accessMode: "full-access",
      forwardArgs: ["--add-dir", "../shared", "--agent", "research"],
    });

    for (const native of [
      "agy acp",
      "agy models",
      "agy mcp list",
      "agy -p hi",
      "agy --print hello",
      "agy --remote-agent",
      "agy --settings custom.json",
      "agy update",
      "agy --help",
    ]) {
      expect(parseAgentLaunch(native)).toBeNull();
    }
  });

  test("claims claudex as Claude protocol while spawning the wrapper", () => {
    const bare = parseAgentLaunch("claudex");
    expect(bare?.agent).toBe("claude");
    expect(bare?.program).toBe("claudex");
    expect(bare?.wrapperArgs).toEqual([]);

    // `--g` / `--o` select Claudex's proxied backend and must survive parsing
    // so the spawn line can put them before the headless protocol args.
    const grok = parseAgentLaunch("claudex --g --model grok-4.5");
    expect(grok?.agent).toBe("claude");
    expect(grok?.program).toBe("claudex");
    expect(grok?.wrapperArgs).toEqual(["--g"]);
    expect(grok?.model).toBe("grok-4.5");

    const openrouter = parseAgentLaunch("claudex --o \"fix the login\"");
    expect(openrouter?.program).toBe("claudex");
    expect(openrouter?.wrapperArgs).toEqual(["--o"]);
    expect(openrouter?.prompt).toBe("fix the login");

    const longForms = parseAgentLaunch("claudex --grok --effort high");
    expect(longForms?.wrapperArgs).toEqual(["--grok"]);
    expect(longForms?.effort).toBe("high");
  });

  test("records the typed program, falling back for profile wrappers", () => {
    expect(parseAgentLaunch("claude")?.program).toBe("claude");
    expect(parseAgentLaunch("omc")?.program).toBe("omc");
    // Profile wrappers are shell aliases; spawn the canonical binary.
    expect(parseAgentLaunch("claude-work")?.program).toBe("claude");
    expect(parseAgentLaunch("codex-personal")?.program).toBe("codex");
  });

  test("ignores agents the custom UI cannot drive", () => {
    expect(parseAgentLaunch("gemini")).toBeNull();
    expect(parseAgentLaunch("aider")).toBeNull();
    expect(parseAgentLaunch("ls")).toBeNull();
  });

  test("takes the opening prompt from a positional argument", () => {
    expect(parseAgentLaunch(`claude "fix the login bug"`)?.prompt).toBe("fix the login bug");
    expect(parseAgentLaunch(`grok 'add tests'`)?.prompt).toBe("add tests");
  });

  test("reads the requested model in both flag forms", () => {
    expect(parseAgentLaunch("claude --model opus")?.model).toBe("opus");
    expect(parseAgentLaunch("claude --model=opus")?.model).toBe("opus");
    expect(parseAgentLaunch("grok -m grok-4.5")?.model).toBe("grok-4.5");
  });

  test("reads the requested effort in its flag forms", () => {
    expect(parseAgentLaunch("claude --effort high")?.effort).toBe("high");
    expect(parseAgentLaunch("claude --effort=max")?.effort).toBe("max");
    expect(parseAgentLaunch("grok --reasoning-effort low")?.effort).toBe("low");
    expect(parseAgentLaunch("grok --effort medium")?.effort).toBe("medium");
    // An effort flag with no value does not turn the next flag into one.
    expect(parseAgentLaunch("claude --effort --model opus")?.effort).toBeNull();
  });

  test("reads model and effort out of codex config overrides", () => {
    expect(parseAgentLaunch("codex -c model_reasoning_effort=high")?.effort).toBe("high");
    expect(parseAgentLaunch('codex -c model="gpt-5.6-sol"')?.model).toBe("gpt-5.6-sol");
    expect(parseAgentLaunch("codex --config model_reasoning_effort=xhigh")?.effort).toBe("xhigh");
    // Between -m and a config override, the later word wins.
    expect(parseAgentLaunch("codex -c model=gpt-5.4 -m gpt-5.5")?.model).toBe("gpt-5.5");
  });

  test("preserves configuration and permission flags for the headless launch", () => {
    expect(
      parseAgentLaunch(
        "claude --add-dir ../shared --settings team.json --allowed-tools Read,Edit",
      )?.forwardArgs,
    ).toEqual([
      "--add-dir",
      "../shared",
      "--settings",
      "team.json",
      "--allowed-tools",
      "Read,Edit",
    ]);
    expect(parseAgentLaunch("codex --profile work --sandbox workspace-write")?.forwardArgs).toEqual(
      ["--profile", "work", "--sandbox", "workspace-write"],
    );
  });

  test("does not duplicate options reconstructed by the protocol adapter", () => {
    expect(
      parseAgentLaunch("claude --model opus --effort high --continue")?.forwardArgs,
    ).toEqual([]);
    expect(
      parseAgentLaunch("codex -c model_reasoning_effort=xhigh -c features.foo=true")
        ?.forwardArgs,
    ).toEqual(["-c", "features.foo=true"]);
  });

  test("recognises continuing a previous session", () => {
    expect(parseAgentLaunch("claude -c")?.resume).toBe(true);
    expect(parseAgentLaunch("claude --continue")?.resume).toBe(true);
    expect(parseAgentLaunch("opencode --continue")?.resume).toBe(true);
    expect(parseAgentLaunch("claude --resume")?.resume).toBe(true);
    // With an id, `--resume` consumes it rather than leaving it as a prompt.
    expect(parseAgentLaunch("claude --resume abc123")?.prompt).toBeNull();
  });

  test("keeps the session id when one was named", () => {
    expect(parseAgentLaunch("claude --resume abc123")?.resumeId).toBe("abc123");
    // Bare `--resume` means "the most recent one", which has no id yet.
    expect(parseAgentLaunch("claude --resume")?.resumeId).toBeNull();
    expect(parseAgentLaunch("claude -c")?.resumeId).toBeNull();
    // OpenCode's `-s` continues a session; Grok's `--session-id` starts one.
    expect(parseAgentLaunch("opencode -s ses_abc")?.resumeId).toBe("ses_abc");
    expect(parseAgentLaunch("opencode --session ses_abc")?.resumeId).toBe("ses_abc");
    expect(parseAgentLaunch("grok --session-id 019fa342")?.resumeId).toBeNull();
  });

  test("treats codex's -c as a config override, not continue", () => {
    const launch = parseAgentLaunch("codex -c model_reasoning_effort=high");
    expect(launch?.resume).toBe(false);
    expect(launch?.prompt).toBeNull();
  });

  test("leaves non-interactive subcommands to the shell", () => {
    expect(parseAgentLaunch("codex exec 'do a thing'")).toBeNull();
    expect(parseAgentLaunch("codex login")).toBeNull();
    expect(parseAgentLaunch("claude -p hello")).toBeNull();
    expect(parseAgentLaunch("claude --help")).toBeNull();
    expect(parseAgentLaunch("claude mcp list")).toBeNull();
    expect(parseAgentLaunch("opencode run hello")).toBeNull();
    expect(parseAgentLaunch("opencode serve")).toBeNull();
    expect(parseAgentLaunch("grok agent stdio")).toBeNull();
  });

  test("leaves anything the shell has to compose alone", () => {
    expect(parseAgentLaunch("claude | tee log.txt")).toBeNull();
    expect(parseAgentLaunch("claude > out.txt")).toBeNull();
    expect(parseAgentLaunch("git pull && claude")).toBeNull();
    expect(parseAgentLaunch("claude &")).toBeNull();
    expect(parseAgentLaunch("claude\nls")).toBeNull();
  });

  test("sees through runners and environment prefixes", () => {
    expect(parseAgentLaunch("npx claude")?.agent).toBe("claude");
    expect(parseAgentLaunch("bunx opencode")?.agent).toBe("opencode");
    expect(parseAgentLaunch("pnpm dlx codex")?.agent).toBe("codex");
    expect(parseAgentLaunch("ANTHROPIC_MODEL=opus claude")?.agent).toBe("claude");
    expect(parseAgentLaunch("ANTHROPIC_MODEL=opus claude")?.env).toEqual({
      ANTHROPIC_MODEL: "opus",
    });
    expect(parseAgentLaunch("env FOO=one BAR=two codex")?.env).toEqual({
      FOO: "one",
      BAR: "two",
    });
    expect(parseAgentLaunch("sudo claude")).toBeNull();
    expect(parseAgentLaunch("env -u ANTHROPIC_MODEL claude")).toBeNull();
  });

  test("sees through an explicit path and a Windows suffix", () => {
    const windows = parseAgentLaunch(`"C:\\Users\\me\\bin\\claude.cmd"`);
    expect(windows?.agent).toBe("claude");
    expect(windows?.program).toBe("C:\\Users\\me\\bin\\claude.cmd");
    const unix = parseAgentLaunch("/usr/local/bin/codex");
    expect(unix?.agent).toBe("codex");
    expect(unix?.program).toBe("/usr/local/bin/codex");
  });

  test("accepts profile-wrapper names", () => {
    expect(parseAgentLaunch("claude-work")?.agent).toBe("claude");
    expect(parseAgentLaunch("codex-personal")?.agent).toBe("codex");
  });

  test("refuses a second positional, which means a subcommand took an argument", () => {
    expect(parseAgentLaunch("claude something else")).toBeNull();
  });
});

describe("project selection after sending a prompt", () => {
  test("keeps the provider choices without copying commands, permissions, or conversation identity", () => {
    const source = parseAgentLaunch(
      'KEY=private claudex --g --add-dir old --dangerously-skip-permissions --resume id -m custom --effort medium "private prompt"',
    )!;
    const launch = projectAgentLaunch({ ...source, accessMode: "full-access", serviceTier: "fast" });
    expect(launch).toEqual({
      ...parseAgentLaunch("claudex --g"), args: [], accessMode: "default", serviceTier: "fast",
      model: "custom", effort: "medium",
    });
    expect(source.forwardArgs).toContain("--dangerously-skip-permissions");
  });

  test("keeps read-only restrictions and rejects a mismatched provider", () => {
    const source = parseAgentLaunch("codex --model gpt-5 --effort low")!;
    expect(projectAgentLaunch({ ...source, accessMode: "read-only" })).toMatchObject({
      agent: "codex", model: "gpt-5", effort: "low", accessMode: "read-only",
    });
    expect(projectAgentLaunch({ ...source, program: "claude" })).toBeNull();
  });
});

describe("new thread with the same settings", () => {
  test("copies profile, wrapper and settings without conversation inputs or identity", () => {
    const source = parseAgentLaunch("claude --profile team --model sonnet --effort high --resume 12345")!;
    const forwardArgs = ["--profile", "team", "--session-id", "x", "--prompt=old", "--file", "input", "--fork-session"];
    const launch = freshAgentLaunch({
      ...source, prompt: "old", accessMode: "workspace", resume: true, resumeId: "12345",
      env: { CLAUDE_CONFIG_DIR: "config" }, wrapperArgs: ["--openai"], forwardArgs,
    });
    expect(launch).toMatchObject({
      agent: "claude", model: "sonnet", program: "claude", effort: "high", accessMode: "workspace",
      args: [], forwardArgs: ["--profile", "team"], wrapperArgs: ["--openai"],
      env: { CLAUDE_CONFIG_DIR: "config" }, prompt: null, resume: false, resumeId: null,
    });
    expect(forwardArgs).toHaveLength(8);
  });

  test("clears resume even for a launch using a wrapper or a provider conversation flag", () => {
    for (const command of ["agy --conversation id", "codex --resume abc", "opencode --session prior", "claudex --continue"]) {
      const next = freshAgentLaunch(parseAgentLaunch(command)!);
      expect(next.resumeId).toBeNull();
      expect(next.resume).toBeFalse();
      expect(next.args).toEqual([]);
      expect(next.forwardArgs).not.toContain("prior");
    }
  });
});
