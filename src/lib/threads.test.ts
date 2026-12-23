import { describe, expect, test } from "bun:test";
import { continuationFrom, continuationPrompt, HANDOFFS, splitContinuation, assignProjectColors, flattenThreads, mobileThreadOrder, navigationOrder, recentFirst, threadTitle, handoffContext, inFilter, projectKey, promptTitle, threadGroups, type Thread } from "./threads";
import type { AgentItem } from "./agents/types";
import { uid, uidTime } from "./layout";

function row(title: string, project: string, overrides: Partial<Thread> = {}): Thread {
  const root = { id: title, term: title, kind: "leaf" as const };
  return {
    title, project, term: title, leaf: title,
    tab: { id: title, title, project: null, activeLeaf: title, root },
    status: "idle", agent: "claude", label: "Claude Code", unread: false, at: 0, pending: 0,
    hasContext: false, scheduled: [], after: null, sessionId: null, ...overrides,
  };
}

describe("thread navigation", () => {
  test("pinned tabs come first, Windows path aliases coalesce, Unix case is preserved", () => {
    const a = row("First", "C:/Dev/App");
    const b = row("Second", "c:\\dev\\app\\");
    const c = row("Pinned", "/home/app");
    c.tab.pinned = true;
    expect(threadGroups([a, b, c], "", "All").map(([, group]) => group)).toEqual([[c], [a, b]]);
    expect(projectKey("/home/App")).not.toBe(projectKey("/home/app"));
    expect(projectKey("/")).not.toBe(projectKey(""));
  });

  test("matches terms across project, title and provider and respects filters", () => {
    const a = row("Review", "/projects/one", { status: "working" });
    const b = row("Details", "/projects/two", { status: "waiting" });
    expect(threadGroups([a, b], "oNE claude review", "Running")[0][1]).toEqual([a]);
    expect(threadGroups([a, b], "claude", "Inbox")[0][1]).toEqual([b]);
    // A thread that resumes on its own leaves Inbox until it stops again.
    expect(inFilter({ ...a, unread: true }, "Inbox")).toBeFalse();
    expect(inFilter({ ...a, reviewed: true, status: "starting" }, "Inbox")).toBeFalse();
    expect(inFilter({ ...a, unread: true }, "Running")).toBeTrue();
    expect(inFilter({ ...a, unread: true, status: "idle" }, "Inbox")).toBeTrue();
    expect(inFilter({ ...a, reviewed: true, status: "idle" }, "Inbox")).toBeTrue();
    expect(inFilter({ ...a, status: "error" }, "Inbox")).toBeTrue();
    expect(inFilter({ ...b, scheduled: [{ at: 30 }] }, "Scheduled")).toBeTrue();
    expect(inFilter({ ...b, after: { targetTermId: "builder", targetLabel: "Build" } }, "Scheduled")).toBeTrue();    // Drafts holds threads with unsent composer text, whatever they are doing.
    expect(inFilter(a, "Drafts")).toBeFalse();
    expect(inFilter({ ...a, draft: true }, "Drafts")).toBeTrue();
    expect(threadGroups([{ ...a, draft: true }, b], "", "Drafts")[0][1].map(item => item.term)).toEqual(["Review"]);
  });

  test("an interrupted thread waits in the Inbox until it works again", () => {
    const thread = row("Refactor", "/projects/one", { interrupted: true });
    // Restoring its agent does not mean the work resumed.
    for (const status of ["idle", "starting", "exited"] as const) {
      expect(inFilter({ ...thread, status }, "Inbox")).toBeTrue();
      expect(inFilter({ ...thread, status }, "Running")).toBeFalse();
    }
    expect(inFilter({ ...thread, status: "working" }, "Inbox")).toBeFalse();
    expect(inFilter({ ...thread, status: "working" }, "Running")).toBeTrue();
    expect(inFilter({ ...thread, backgroundWait: true }, "Inbox")).toBeTrue();
    expect(inFilter({ ...thread, backgroundWait: true }, "Running")).toBeFalse();
  });

  test("dictation labels and line breaks stay out of the title", () => {
    expect(promptTitle(" <|speaker:0|>  Start\n a task ")).toBe("Start a task");
    expect(promptTitle("a".repeat(150))).toHaveLength(110);
  });
});

describe("handoff drafts", () => {
  test("only the first request and recent, complete, visible messages cross threads", () => {
    const items: AgentItem[] = [
      { id: "a", at: 1, kind: "user", text: "Goal" },
      { id: "b", at: 2, kind: "assistant", text: "Old", streaming: false },
      ...[1, 2, 3, 4].map(n => ({ id: String(n), at: n + 3, kind: "user" as const, text: "Request " + n })),
      { id: "c", at: 9, kind: "assistant", text: "Incomplete", streaming: true },
      { id: "d", at: 10, kind: "thinking", text: "Private", streaming: false },
    ];
    const text = handoffContext(items);
    expect(text).toContain("Goal");
    expect(text).toContain("Request 4");
    expect(text).not.toMatch(/Old|Private|Incomplete/);
    expect(handoffContext(items.slice(0, 2))).toBe("Request\nGoal\n\nResponse\nOld");
  });

  test("bounds long excerpts and marks omissions", () => {
    const excerpt = handoffContext([{ kind: "user", id: "1", at: 1, text: "z".repeat(64000) }]);
    expect(excerpt.length).toBeLessThan(3300);
    expect(excerpt).toContain("[Excerpt shortened]");
    expect(handoffContext([])).toBe("");
  });
});

describe("provider changes", () => {
  const source = { label: "Claude Code", items: [
    { id: "first", at: 1, kind: "user" as const, text: "Tidy the workspace" },
    { id: "next", at: 2, kind: "assistant" as const, text: "Updated the sidebar", streaming: false },
  ] };
  test("carries one editable excerpt across switches until the first send", () => {
    const continuation = continuationFrom(source);
    const twice = continuationFrom({ label: "Codex", items: [], continuation });
    expect(twice).toEqual({ label: source.label, text: "Request\nTidy the workspace\n\nResponse\nUpdated the sidebar" });
    expect(continuationFrom(null)).toBeUndefined();
    expect(continuationPrompt("Next step", undefined)).toBe("Next step");
    expect(continuationPrompt("/model", twice)).toBe("/model");
    expect(continuationPrompt("Next step", { label: "Codex", text: " " })).toBe("Next step");
    const prompt = continuationPrompt("Next step", twice);
    expect(promptTitle(prompt)).toBe("Next step");
    expect(splitContinuation(prompt)).toEqual({ prompt: "Next step", label: source.label, excerpt: twice?.text });
  });

  test("Continue is the default and the new title still identifies the task", () => {
    expect(Object.keys(HANDOFFS)[0]).toBe("Continue");
    const prompt = continuationPrompt("", continuationFrom(source));
    expect(prompt.startsWith(HANDOFFS.Continue)).toBeTrue();
    expect(promptTitle(prompt)).toBe("Tidy the workspace");
    expect(splitContinuation("An ordinary message")).toEqual({ prompt: "An ordinary message" });
  });

  test("recent folders without open threads share stable colors with open projects", () => {
    const project = { name: "Example", path: "D:/example", is_git: false, branch: null };
    const colors = assignProjectColors([], {}, ["d:/Example/", "/home/test"]);
    expect(Object.keys(colors)).toHaveLength(2);
    expect(assignProjectColors([{ ...row("Test", project.path).tab, project }], colors)).toEqual(colors);
  });
});

describe("single-thread workspace", () => {
  test("migrates nested splits including the focused checklist, pinned terminal and saved titles", () => {
    const tab = row("Release", "work").tab;
    tab.root = {
      kind: "split", id: "old", dir: "row", sizes: [0.5, 0.5],
      children: [
        { kind: "leaf", id: "one", term: "term-one", pinned: true },
        { kind: "split", id: "nested", dir: "col", sizes: [0.5, 0.5], children: [
          { kind: "leaf", id: "two", term: "term-two" },
          { kind: "leaf", id: "three", term: "term-three" },
        ] },
      ],
    };
    tab.activeLeaf = "two";
    tab.project = { name: "work", path: "/work", is_git: true, branch: "main" };
    const threads = flattenThreads([tab], id => id === "term-three" ? "Server" : undefined);
    expect(threads.map(t => t.root.kind === "leaf" && t.root.term)).toEqual(["term-one", "term-two", "term-three"]);
    expect(threads.map(t => t.title)).toEqual(["work", "Release", "Server"]);
    expect(threads[1].id).toBe(tab.id);
    expect(new Set(threads.map(t => t.id)).size).toBe(3);
    expect(threads[0].pinned).toBeTrue();
    expect(threads.every(t => t.root.id === t.activeLeaf && t.project === tab.project)).toBeTrue();
    threads[0].pinned = false;
    expect(flattenThreads(threads)).toEqual(threads);
  });

  test("keeps assigned colors after closing, reordering and using another spelling of a path", () => {
    const tabs = ["D:/work/docs", "d:/work/docs/", "D:/home/docs", "D:/test"].map((path, i) => ({
      ...row(String(i), path).tab,
      project: { name: "docs", path, branch: null, is_git: false },
      color: i === 0 ? "teal" : null,
    }));
    const colors = assignProjectColors(tabs, {});
    expect(new Set(Object.values(colors)).size).toBe(3);
    expect(colors[projectKey("D:/work/docs")]).toBe("teal");
    colors[projectKey("D:/work/docs")] = "pink";
    expect(assignProjectColors([...tabs].reverse(), colors)).toEqual(colors);
    expect(assignProjectColors([], colors)).toEqual(colors);
  });

  test("keyboard order follows pins and project groups after interleaved launches", () => {
    const tabs = ["a", "b", "a", "b"].map((name, i) => ({
      ...row(String(i), name).tab, pinned: i === 3, project: { name, path: "/" + name, is_git: false, branch: null },
    }));
    expect(navigationOrder(tabs).map(t => t.title)).toEqual(["3", "0", "2", "1"]);
    expect(navigationOrder(tabs, ["/b/", "/closed"]).map(t => t.title)).toEqual(["3", "1", "0", "2"]);
    expect(tabs.map(t => t.title)).toEqual(["0", "1", "2", "3"]);
  });

  test("the phone gets the most recent project and thread first, with pinned threads kept in their project", () => {
    const tabs = ["a", "b", "a", "b"].map((name, i) => ({
      ...row(String(i), name).tab, pinned: i === 0, project: { name, path: "/" + name, is_git: false, branch: null },
    }));
    const activity = new Map([["0", 1], ["1", 5], ["2", 3], ["3", 2]]);
    const at = (tab: { title: string }) => activity.get(tab.title) ?? 0;
    expect(mobileThreadOrder(tabs, [], at).map(t => t.title)).toEqual(["1", "3", "2", "0"]);
    expect(mobileThreadOrder(tabs, ["/a"], at).map(t => t.title)).toEqual(["2", "0", "1", "3"]);
  });

  test("the most recent project and thread lead, below pinned threads and projects", () => {
    const tabs = ["a", "b", "a", "b", "c"].map((name, i) => ({
      ...row(String(i), name).tab, pinned: i === 4, project: { name, path: "/" + name, is_git: false, branch: null },
    }));
    const at: Record<string, number> = { 0: 10, 1: 20, 2: 50, 3: 5, 4: 1 };
    const activity = (tab: { title: string }) => at[tab.title];
    // b's newest thread is older than a's, so a moves up and 2 leads inside a.
    expect(navigationOrder(tabs, [], activity).map(t => t.title)).toEqual(["4", "2", "0", "1", "3"]);
    // A pinned project stays above more recent projects.
    expect(navigationOrder(tabs, ["/b"], activity).map(t => t.title)).toEqual(["4", "1", "3", "2", "0"]);
    // Equal times keep the saved order.
    expect(recentFirst(["x", "y", "z"], () => "g", () => 0)).toEqual(["x", "y", "z"]);
  });

  test("pane ids carry their creation time", () => {
    const before = Date.now();
    const time = uidTime(uid("p"));
    expect(time).toBeGreaterThanOrEqual(before);
    expect(time).toBeLessThanOrEqual(Date.now());
    expect(uidTime("legacy-id")).toBe(0);
    expect(uidTime("pzzzzzzzzzz")).toBe(0);
  });

  test("a manual title takes priority over the first message, program and working folder", () => {
    const tab = row("Release", "/repo").tab;
    expect(threadTitle(tab, "do this", "Agent")).toBe("Release");
    tab.title = "Terminal 1";
    expect(threadTitle(tab, "<|speaker:0|> do this", "Agent")).toBe("do this");
    expect(threadTitle(tab, undefined, "Agent")).toBe("Agent");
  });
});
