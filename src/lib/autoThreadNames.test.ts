import { describe, expect, test } from "bun:test";
import { isAutoTitle, nameThread, tabForTerm, typedPrompt, withGeneratedTitle, type ThreadNamingDeps } from "./autoThreadNames";
import type { CompletionRequest } from "./openrouter";
import { continuationPrompt, HANDOFFS, threadTitle } from "./threads";
import type { Tab } from "./types";

const project = { name: "work", path: "/work", is_git: true, branch: "main" };

function tab(term: string, title = "work", extra: Partial<Tab> = {}): Tab {
  return {
    id: "tab-" + term, title, root: { kind: "leaf", id: "leaf-" + term, term },
    activeLeaf: "leaf-" + term, zoomedLeaf: null, project, ...extra,
  };
}

function deps(tabs: Tab[], complete: ThreadNamingDeps["complete"]) {
  const state = { tabs, calls: [] as CompletionRequest[] };
  const value: ThreadNamingDeps = {
    complete: request => { state.calls.push(request); return complete(request); },
    tabs: () => state.tabs,
    apply: (term, title) => { state.tabs = withGeneratedTitle(state.tabs, term, title); },
    requested: new Set(),
  };
  return { state, deps: value };
}

describe("automatic thread names", () => {
  test("only folder and terminal names count as automatic", () => {
    expect(isAutoTitle(tab("a"))).toBeTrue();
    expect(isAutoTitle(tab("a", "Terminal 3", { project: null }))).toBeTrue();
    expect(isAutoTitle(tab("a", "Release notes"))).toBeFalse();
  });

  test("names from what the user typed, not the appended handoff context", () => {
    const continuation = { label: "Codex", text: "Request\nFix the login bug\n\nResponse\nDone" };
    expect(typedPrompt(continuationPrompt("Add tests for it", continuation))).toBe("Add tests for it");
    expect(typedPrompt(continuationPrompt("", continuation))).toBe("Fix the login bug");
    expect(typedPrompt(continuationPrompt(HANDOFFS.Continue, continuation))).toBe("Fix the login bug");
    expect(typedPrompt("  Plain message \n")).toBe("Plain message");
  });

  test("applies a name to the thread's own tab while its title is still automatic", () => {
    const tabs = [tab("a"), tab("b")];
    const named = withGeneratedTitle(tabs, "b", "Fix login bug");
    expect(named.map(t => t.title)).toEqual(["work", "Fix login bug"]);
    expect(named[0]).toBe(tabs[0]);
    expect(threadTitle(named[1], "fix the login bug please")).toBe("Fix login bug");
    // A rename in flight wins, and a closed thread is left alone.
    expect(withGeneratedTitle([tab("a", "Mine")], "a", "Generated")[0].title).toBe("Mine");
    const tabs2 = [tab("a")];
    expect(withGeneratedTitle(tabs2, "gone", "Generated")).toBe(tabs2);
  });

  test("never names a tab that holds several panes", () => {
    const split: Tab = {
      ...tab("a"),
      root: { kind: "split", id: "s", dir: "row", sizes: [0.5, 0.5], children: [
        { kind: "leaf", id: "one", term: "a" }, { kind: "leaf", id: "two", term: "b" },
      ] },
    };
    expect(tabForTerm([split], "a")).toBeUndefined();
    expect(withGeneratedTitle([split], "a", "Generated")[0].title).toBe("work");
  });

  test("requests once per thread and applies the cleaned answer", async () => {
    const { state, deps: d } = deps([tab("a")], async () => "\"Fix login bug.\"");
    expect(await nameThread("a", "Please fix the login bug", d)).toBe("Fix login bug");
    expect(state.tabs[0].title).toBe("Fix login bug");
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0].user).toContain("Please fix the login bug");
    expect(await nameThread("a", "Another first prompt", d)).toBeNull();
    expect(state.calls).toHaveLength(1);
  });

  test("skips renamed threads and prompts with nothing to name", async () => {
    const renamed = deps([tab("a", "Mine")], async () => "Generated");
    expect(await nameThread("a", "Fix it", renamed.deps)).toBeNull();
    expect(renamed.state.calls).toHaveLength(0);
    const command = deps([tab("a")], async () => "Generated");
    expect(await nameThread("a", "/compact", command.deps)).toBeNull();
    expect(command.state.calls).toHaveLength(0);
  });

  test("keeps the default name when the request fails or the answer is unusable", async () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      const failed = deps([tab("a")], async () => { throw "OpenRouter rejected the API key."; });
      expect(await nameThread("a", "Fix it", failed.deps)).toBeNull();
      expect(failed.state.tabs[0].title).toBe("work");
    } finally {
      console.warn = warn;
    }
    const unusable = deps([tab("a")], async () => "Sure! Here is a long explanation of what I would call this thread.");
    expect(await nameThread("a", "Fix it", unusable.deps)).toBeNull();
    expect(unusable.state.tabs[0].title).toBe("work");
  });

  test("a thread not committed yet is checked when the answer arrives", async () => {
    const pending = deps([], async () => "Fix login bug");
    const result = nameThread("a", "Fix the login bug", pending.deps);
    pending.state.tabs = [tab("a")];
    expect(await result).toBe("Fix login bug");
    expect(pending.state.tabs[0].title).toBe("Fix login bug");
  });

  test("a rename while the request is in flight wins", async () => {
    let finish: (value: string) => void = () => {};
    const slow = deps([tab("a")], () => new Promise(resolve => { finish = resolve; }));
    const result = nameThread("a", "Fix the login bug", slow.deps);
    slow.state.tabs = [tab("a", "My name")];
    finish("Fix login bug");
    await result;
    expect(slow.state.tabs[0].title).toBe("My name");
  });
});
