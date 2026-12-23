import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ChecklistTool } from "./ChecklistTool";
import { ContextTool } from "./ContextTool";
import type { AppPort, AppProcess, Worktree } from "../lib/ipc";
import { PowerWatchTool } from "./PowerWatchTool";
import { ProcessesTool, formatElapsed, groupProcesses, isAgentTooling, processLabel } from "./ProcessesTool";
import { PromptsTool } from "./PromptsTool";
import { WorktreesTool, removalLabel, threadsIn } from "./WorktreesTool";
import { AgentProviderIcon } from "./agent/AgentProviderIcon";
import { AGENT_IDS, agentPresentation } from "../lib/agents/catalog";
import { ThreadHeader } from "./ThreadHeader";
import * as checklist from "../lib/checklist";
import * as powerWatch from "../lib/powerWatch";
import * as promptTemplates from "../lib/promptTemplates";

const DAY = 24 * 60 * 60 * 1000;

afterEach(() => {
  checklist.resetForTests();
  powerWatch.resetForTests();
  promptTemplates.resetPromptTemplatesForTests();
});

describe("prompts panel", () => {
  test("makes the whole card the terminal drag surface", () => {
    promptTemplates.savePromptTemplate({
      title: "Review implementation",
      content: "Review this implementation for correctness and missing tests.",
    });
    const html = renderToStaticMarkup(<PromptsTool />);
    expect(html).toContain("Shared across agents and paired phones");
    expect(html).toContain("Review implementation");
    expect(html).toContain("Copy");
    expect(html).not.toContain("Use template");
    expect(html).not.toContain("Drag to terminal");
    expect(html).toContain("Drag this card into a terminal");
    expect(html).not.toContain('draggable="true"');
    expect(html).toContain("data-prompt-template");
  });

  test("explains how to create the first reusable prompt", () => {
    const html = renderToStaticMarkup(<PromptsTool />);
    expect(html).toContain("No prompt templates yet");
    expect(html).toContain("Create template");
    expect(html).toContain("ascii-ambient-prompts");
  });
});

describe("checklist panel", () => {
  test("an empty list explains what the tool is for rather than just saying it is empty", () => {
    const html = renderToStaticMarkup(<ChecklistTool scope="tab1" scopeLabel="duckweed" />);
    expect(html).toContain("Nothing on the list");
    expect(html).toContain("clear themselves");
    // The tab a list belongs to is named on screen, not only in a tooltip.
    expect(html).toContain("duckweed");
  });

  test("open items are listed and counted against the total", () => {
    checklist.resetForTests({
      tab1: [
        { id: "a", text: "ship the dock", createdAt: 0, doneAt: null },
        { id: "b", text: "write the tests", createdAt: 1, doneAt: Date.now() },
      ],
    });
    const html = renderToStaticMarkup(<ChecklistTool scope="tab1" scopeLabel="duckweed" />);
    expect(html).toContain("ship the dock");
    expect(html).toContain("write the tests");
    expect(html).toContain("1/2");
    // Finished items are grouped, with their own count.
    expect(html).toContain("Done (1)");
  });

  test("a finished item says on the row how long it has left", () => {
    checklist.resetForTests({
      tab1: [
        {
          id: "a",
          text: "done thing",
          createdAt: 0,
          // Keep away from the exact hour boundary so time spent rendering
          // cannot change the floored label from 23h to 22h.
          doneAt: Date.now() - DAY / 24 + 60_000,
        },
      ],
    });
    const html = renderToStaticMarkup(<ChecklistTool scope="tab1" scopeLabel="duckweed" />);
    // Checked just under an hour ago, so 23 whole hours are left.
    expect(html).toContain("check-expiry");
    expect(html).toContain(">23h<");
  });

  test("a list that is entirely finished still says so", () => {
    checklist.resetForTests({
      tab1: [{ id: "a", text: "done thing", createdAt: 0, doneAt: Date.now() }],
    });
    expect(renderToStaticMarkup(<ChecklistTool scope="tab1" scopeLabel="duckweed" />)).toContain(
      "All clear",
    );
  });

  test("no tab means no list to show", () => {
    expect(renderToStaticMarkup(<ChecklistTool scope={null} scopeLabel="" />)).toContain(
      "No thread to keep a list for",
    );
  });
});

describe("power watch panel", () => {
  test("resting state explains both actions inline instead of behind a hover", () => {
    const html = renderToStaticMarkup(<PowerWatchTool />);
    expect(html).toContain("Sleep");
    expect(html).toContain("Shut down");
    expect(html).toContain("still here when the machine wakes");
    expect(html).toContain("Arm sleep");
    expect(html).toContain('role="switch" aria-checked="false">Wait for scheduled messages');
    // The one thing a user must know before walking away.
    expect(html).toContain("session only");
  });

  test("an armed watch names what it is waiting on", () => {
    powerWatch.resetForTests({
      phase: "armed",
      busy: [{ termId: "t1", label: "duckweed · claude", reason: "agent-waiting" }],
    });
    const html = renderToStaticMarkup(<PowerWatchTool />);
    expect(html).toContain("Still running");
    expect(html).toContain("duckweed · claude");
    expect(html).toContain("needs you");
    expect(html).toContain("Cancel");
    // Each busy row is a control that jumps the UI to that pane.
    expect(html).toContain('class="power-busy"');
    expect(html).toContain("Click a row to jump to that thread");
    // Arming is not offered twice.
    expect(html).not.toContain("Arm sleep");
  });

  test("shows a scheduled message as a reason the watch is waiting", () => {
    powerWatch.resetForTests({
      phase: "armed",
      includeScheduledMessages: true,
      busy: [{ termId: "t1", label: "Terminal 1", reason: "scheduled-message" }],
    });
    const html = renderToStaticMarkup(<PowerWatchTool />);
    expect(html).toContain('role="switch" aria-checked="true">Wait for scheduled messages');
    expect(html).toContain('class="power-busy-reason">scheduled</span>');
  });

  test("the countdown leads with the time left", () => {
    powerWatch.resetForTests({
      phase: "countdown",
      firesAt: Date.now() + 95_000,
      action: "shutdown",
    });
    const html = renderToStaticMarkup(<PowerWatchTool />);
    expect(html).toMatch(/1:3[45]/);
    expect(html).toContain("Shutting down in");
    expect(html).toContain("Cancel");
  });

  test("the active countdown card sits above the plan", () => {
    powerWatch.resetForTests({
      phase: "countdown",
      firesAt: Date.now() + 95_000,
      action: "shutdown",
    });
    const html = renderToStaticMarkup(<PowerWatchTool />);
    expect(html.indexOf("power-card is-counting")).toBeLessThan(
      html.indexOf("When the work is done"),
    );
  });

  test("a refused action is reported rather than swallowed", () => {
    powerWatch.resetForTests({ phase: "failed", error: "Windows refused the sleep request" });
    const html = renderToStaticMarkup(<PowerWatchTool />);
    expect(html).toContain("The OS refused");
    expect(html).toContain("Windows refused the sleep request");
  });
});

describe("processes panel", () => {
  const appPort = (owner_id: string, pid: number, port: number): AppPort => ({
    pid,
    port,
    address: "127.0.0.1",
    process: "node.exe",
    owner_id,
    owner_kind: "terminal",
    forward: null,
  });
  const appProcess = (
    owner_id: string,
    pid: number,
    parent: number,
    depth: number,
    name = "node.exe",
  ): AppProcess => ({
    pid,
    parent,
    name,
    command: `${name} ${pid}`,
    started_at: 1_000,
    owner_id,
    owner_kind: "terminal",
    owner_started_at: 0,
    depth,
  });

  test("an idle project says what would appear, and warns only once something listens", () => {
    const html = renderToStaticMarkup(<ProcessesTool ownerNames={new Map()} />);
    expect(html).toContain("Left running by this project&#x27;s threads");
    expect(html).not.toContain("Anyone with a public link");
  });

  test("one started command is one job, however many processes it became", () => {
    const groups = groupProcesses(
      [
        appProcess("a", 11, 10, 0, "cmd.exe"),
        appProcess("a", 12, 11, 1),
        appProcess("a", 13, 12, 2, "esbuild.exe"),
        appProcess("a", 20, 10, 0, "cargo.exe"),
      ],
      [appPort("a", 12, 5173)],
      new Map([["a", "Fix login"]]),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].jobs.map((job) => [job.pid, job.children.length, job.ports.length])).toEqual([
      [11, 2, 1],
      [20, 0, 0],
    ]);
  });

  test("the visible thread leads, other project threads follow, strangers are left out", () => {
    const groups = groupProcesses(
      [appProcess("b", 31, 30, 0), appProcess("a", 11, 10, 0), appProcess("z", 91, 90, 0)],
      [],
      new Map([["a", "Fix login"]]),
      new Map([["b", "Write tests"], ["idle", "Nothing running"]]),
    );
    expect(groups.map((group) => [group.title, group.current])).toEqual([
      ["Fix login", true],
      ["Write tests", false],
    ]);
  });

  test("a port opened by the thread's own agent is listed but cannot be stopped from here", () => {
    const groups = groupProcesses([], [appPort("a", 10, 8080)], new Map([["a", "Preview"]]));
    expect(groups[0].jobs).toHaveLength(1);
    expect(groups[0].jobs[0].self).toBe(true);
    expect(groups[0].jobs[0].ports[0].port).toBe(8080);
  });

  test("what an agent runs for itself is set apart from work it left running", () => {
    const agentProcess = (overrides: Partial<AppProcess>): AppProcess => ({
      ...appProcess("a", 11, 10, 0),
      owner_kind: "agent",
      owner_started_at: 100_000,
      started_at: 400_000,
      ...overrides,
    });
    // Named like a tool server, whenever it started.
    expect(isAgentTooling(agentProcess({ name: "mcp-for-blender.exe", command: null }), false)).toBe(true);
    expect(isAgentTooling(agentProcess({ command: "uvx windows-mcp serve" }), false)).toBe(true);
    expect(isAgentTooling(agentProcess({ command: "codex.exe app-server proxy" }), true)).toBe(true);
    const search = agentProcess({ name: "claude.exe", command: "rg --ant-search-server" });
    expect(isAgentTooling(search, false)).toBe(true);
    expect(isAgentTooling({ ...search, command: "rg --files" }, false)).toBe(false);
    expect(isAgentTooling({ ...search, command: "rg --ant-search-server-log" }, false)).toBe(false);
    expect(isAgentTooling({ ...search, name: "bash", command: "bash -c 'rg --ant-search-server'" }, false)).toBe(false);
    // Came up with the agent, before any prompt could have asked for it.
    expect(isAgentTooling(agentProcess({ started_at: 103_000 }), false)).toBe(true);
    expect(isAgentTooling(agentProcess({ started_at: 103_000 }), true)).toBe(false);
    // Real work: later, deeper, or in a plain terminal.
    expect(isAgentTooling(agentProcess({ command: "npm run dev" }), false)).toBe(false);
    expect(isAgentTooling(agentProcess({ command: "node mcp.js", depth: 1 }), false)).toBe(false);
    expect(isAgentTooling({ ...agentProcess({ started_at: 103_000 }), owner_kind: "terminal" }, false)).toBe(false);
    // "mcp" inside another word is not a tool server.
    expect(isAgentTooling(agentProcess({ command: "node tmcpx.js" }), false)).toBe(false);

    const groups = groupProcesses(
      [agentProcess({ pid: 11, command: "uvx windows-mcp serve" }), agentProcess({ pid: 12, command: "npm run dev" })],
      [],
      new Map([["a", "Fix login"]]),
    );
    expect(groups[0].jobs.map((job) => [job.pid, job.tooling])).toEqual([[11, true], [12, false]]);
  });

  test("labels read like commands and ages stay short", () => {
    expect(processLabel("C:\\tools\\Node.EXE")).toBe("Node");
    expect(formatElapsed(20_000)).toBe("now");
    expect(formatElapsed(12 * 60_000)).toBe("12m");
    expect(formatElapsed(3 * 3_600_000 + 5 * 60_000)).toBe("3h 5m");
    expect(formatElapsed(49 * 3_600_000)).toBe("2d");
  });
});

describe("worktrees panel", () => {
  const tree = (overrides: Partial<Worktree> = {}): Worktree => ({
    path: "H:\\work\\app-fix",
    name: "app-fix",
    branch: "duckweed/fix",
    head: "0123abcd",
    main: false,
    locked: false,
    missing: false,
    changes: { files: 0, insertions: 0, deletions: 0 },
    ...overrides,
  });
  const noop = () => undefined;

  test("explains itself when there is no repository to list", () => {
    const empty = renderToStaticMarkup(
      <WorktreesTool project={null} threads={[]} onShowThread={noop} onOpenThread={noop} onNewWorktree={noop} />,
    );
    expect(empty).toContain("Open a project to see its worktrees");

    const plain = renderToStaticMarkup(
      <WorktreesTool
        project={{ path: "H:\\notes", name: "notes", branch: null, is_git: false }}
        threads={[]} onShowThread={noop} onOpenThread={noop} onNewWorktree={noop}
      />,
    );
    expect(plain).toContain("notes is not a Git repository");
  });

  test("offers a new worktree from a repository", () => {
    const html = renderToStaticMarkup(
      <WorktreesTool
        project={{ path: "H:\\work\\app", name: "app", branch: "main", is_git: true }}
        threads={[]} onShowThread={noop} onOpenThread={noop} onNewWorktree={noop}
      />,
    );
    expect(html).toContain("Parallel checkouts of one repository");
    expect(html).toContain("New worktree");
  });

  test("matches threads to a worktree whatever the path spelling", () => {
    const threads = [
      { id: "1", title: "Fix login", path: "h:/work/app-fix/" },
      { id: "2", title: "Main work", path: "H:\\work\\app" },
    ];
    expect(threadsIn(tree(), threads).map((thread) => thread.title)).toEqual(["Fix login"]);
  });

  test("the confirm button names what removing will cost", () => {
    expect(removalLabel(tree())).toBe("Remove worktree");
    expect(removalLabel(tree({ changes: { files: 1, insertions: 4, deletions: 0 } }))).toBe(
      "Discard 1 file and remove",
    );
    expect(removalLabel(tree({ changes: { files: 3, insertions: 4, deletions: 2 } }))).toBe(
      "Discard 3 files and remove",
    );
    expect(removalLabel(tree({ missing: true, changes: null }))).toBe("Forget worktree");
  });
});

describe("context panel", () => {
  test("asks for a project before reading anything", () => {
    const html = renderToStaticMarkup(<ContextTool project={null} onOpenFile={() => undefined} />);
    expect(html).toContain("Open a project to see what its agents are given");
  });

  test("names what it lists while the first scan runs", () => {
    const html = renderToStaticMarkup(
      <ContextTool
        project={{ path: "H:\\work\\app", name: "app", branch: "main", is_git: true }}
        onOpenFile={() => undefined}
      />,
    );
    expect(html).toContain("What agents read before they answer");
    expect(html).toContain("Reading configuration...");
  });
});

describe("tools activity indicator", () => {
  const renderTitleBar = (toolsOpen: boolean, toolsActive: boolean) =>
    renderToStaticMarkup(
      <ThreadHeader
        tab={{ id: "alpha", title: "Project", root: { kind: "leaf", term: "t", id: "1" },
          activeLeaf: "1", project: null }}
        term="t" title="Project" color={null} scheduled={false}
        onChanges={() => undefined} onTerminal={() => undefined}
        toolsOpen={toolsOpen} toolsActive={toolsActive} onTools={() => undefined}
      />,
    );

  test("shows activity on the closed tools trigger", () => {
    const html = renderTitleBar(false, true);
    expect(html).toContain("tools-trigger-activity");
    expect(html).toContain("activity running");
  });

  test("hides the activity dot as soon as the panel is open", () => {
    expect(renderTitleBar(true, true)).not.toContain("tools-trigger-activity");
    expect(renderTitleBar(false, false)).not.toContain("tools-trigger-activity");
  });
});

describe("provider identities", () => {
  test("navigation and the launcher use each CLI's catalog color, including wrappers", () => {
    for (const agent of AGENT_IDS) {
      const icon = renderToStaticMarkup(<AgentProviderIcon agent={agent} />);
      expect(icon).toContain("color:" + agentPresentation(agent, agent).accent);
    }
    const wrapped = renderToStaticMarkup(<AgentProviderIcon agent="claude" program="claudex" />);
    expect(wrapped).toContain("color:" + agentPresentation("claude", "claudex").accent);
  });
});
