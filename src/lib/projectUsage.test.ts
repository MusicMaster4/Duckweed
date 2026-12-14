import { describe, expect, test } from "bun:test";
import { groupProjectUsage, loadProjectUsage } from "./projectUsage";

describe("project usage previews", () => {
  test("combines Windows aliases and ranks agents by thread count then tokens", () => {
    const groups = groupProjectUsage([
      { path: "D:/Repo/", agent: "codex", tokens: 50, threads: 2 },
      { path: "\\\\?\\D:\\repo", agent: "codex", tokens: 65, threads: 1 },
      { path: "d:\\Repo", agent: "claude", tokens: 100, threads: 3 },
      { path: "d:\\repo", agent: "antigravity", tokens: 0, threads: 7 },
    ]);
    expect(groups.size).toBe(1);
    expect(groups.get("d:\\repo")).toEqual({
      tokens: 215, threads: 13, rank: 1, projects: 1,
      agents: [
        { agent: "antigravity", tokens: 0, threads: 7 },
        { agent: "codex", tokens: 115, threads: 3 },
        { agent: "claude", tokens: 100, threads: 3 },
      ],
    });
  });

  test("keeps ties and unmetered projects without ranking unavailable usage", () => {
    const groups = groupProjectUsage([
      { path: "/repo", agent: "codex", tokens: 7, threads: 1 },
      { path: "/REPO", agent: "codex", tokens: 7, threads: 1 },
      { path: "/less", agent: "codex", tokens: 1, threads: 1 },
      { path: "/unknown", agent: "antigravity", tokens: 0, threads: 1 },
      { path: "", agent: "claude", tokens: 999, threads: 9 },
      { path: "/empty", agent: "codex", tokens: 0, threads: 0 },
    ]);
    expect(groups.size).toBe(4);
    expect([...groups.values()].map(row => row.rank)).toEqual([1, 1, 3, null]);
    expect(groups.get("/unknown")?.projects).toBe(3);
  });

  test("retries a failed scan and shares a successful scan between previews", async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    const now = Date.now;
    let requests = 0;
    const invoke = async (command: string) => {
      expect(command).toBe("project_usage");
      if (++requests === 1) throw new Error("Unavailable");
      return [{ path: "/one", agent: "codex", tokens: 42, threads: 1 }];
    };
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { __TAURI_INTERNALS__: { invoke } },
    });
    try {
      Date.now = () => 10;
      await expect(loadProjectUsage("/one")).rejects.toThrow("Unavailable");
      const [one, empty] = await Promise.all([loadProjectUsage("/one"), loadProjectUsage("/two")]);
      expect(one.tokens).toBe(42);
      expect(empty).toEqual({ tokens: 0, threads: 0, agents: [], rank: null, projects: 1 });
      expect((await loadProjectUsage("/one")).threads).toBe(1);
      expect(requests).toBe(2);
      Date.now = () => 30_011;
      await loadProjectUsage("/one");
      expect(requests).toBe(3);
    } finally {
      Date.now = now;
      if (previous) Object.defineProperty(globalThis, "window", previous);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });
});
