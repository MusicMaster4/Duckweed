import { expect, mock, test } from "bun:test";

// xterm initializes a real canvas on import. Workspace persistence only needs
// its ID generator to recover very old tabs.
mock.module("./terminals", () => ({ newTermId: () => "test-term" }));
const { load, pushRecent, save } = await import("./persist");

test("workspace saves and reloads all projects, preserving recency and removing aliases", () => {
  const key = "duckweed:state:v1";
  const values = new Map<string, string>();
  const storage = globalThis.window?.localStorage ?? {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, raw: string) => values.set(key, raw),
    removeItem: (key: string) => values.delete(key),
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const previous = storage.getItem(key);
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  try {
    const paths = Array.from({ length: 2048 }, (_, index) => "D:/work/" + index);
    storage.setItem(key, JSON.stringify({
      version: 1, recents: [...paths, "d:\\work\\0", null, "", "D:/WORK/1250/"],
    }));
    const loaded = load()!;
    expect(loaded.recents).toEqual(paths);
    // Saves from before the setting existed keep moving to the next thread.
    expect(loaded.advanceAfterSend).toBe(true);
    expect(loaded.inboxReviewMinutes).toBe(30);
    expect(loaded.closeUnusedThreads).toBe(true);
    expect(loaded.unusedThreadDays).toBe(3);
    expect(loaded.sleepIdleThreads).toBe(true);
    expect(loaded.sleepIdleMinutes).toBe(5);
    // Older saves never start sending prompts to OpenRouter.
    expect(loaded.autoNameThreads).toBe(false);
    expect(loaded.askResumeInterrupted).toBe(true);
    save({ ...loaded, tabs: [], activeTabId: "", askResumeInterrupted: false });
    expect(load()?.askResumeInterrupted).toBe(false);
    const promoted = pushRecent(loaded.recents, "d:\\Work\\2047");
    const expected = ["d:\\Work\\2047", ...paths.slice(0, -1)];
    expect(promoted).toEqual(expected);
    save({ ...loaded, tabs: [], activeTabId: "", recents: [...promoted, "D:/work/2047"] });
    expect(JSON.parse(storage.getItem(key)!).recents).toEqual(expected);
    expect(load()?.recents).toEqual(expected);
    save({ ...loaded, tabs: [], activeTabId: "", advanceAfterSend: false });
    expect(load()?.advanceAfterSend).toBe(false);
    save({ ...loaded, tabs: [], activeTabId: "", inboxReviewMinutes: 90, closeUnusedThreads: false, unusedThreadDays: 7, sleepIdleThreads: false, sleepIdleMinutes: 15 });
    expect(load()).toMatchObject({ inboxReviewMinutes: 90, closeUnusedThreads: false, unusedThreadDays: 7, sleepIdleThreads: false, sleepIdleMinutes: 15 });
    save({ ...loaded, tabs: [], activeTabId: "", autoNameThreads: true });
    expect(load()?.autoNameThreads).toBe(true);
  } finally {
    if (previous === null) storage.removeItem(key);
    else storage.setItem(key, previous);
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
