import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import {
  COMMAND_HISTORY_KEY,
  DURABLE_KEYS,
  createDurableWriteQueue,
  flushDurableStorage,
  localStorageKey,
  saveRecoveryDurably,
  setWorkspaceSlot,
} from "./durableStorage";

/** Pull every `duckweed:…` string literal from the Rust allowlist block. */
function rustDurableKeys(source: string): string[] {
  const block = source.match(
    /const DURABLE_SETTING_KEYS: \[&str; \d+] = \[([\s\S]*?)\];/,
  );
  if (!block) return [];
  const keys = [...block[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  if (block[1].includes("COMMAND_HISTORY_KEY")) {
    keys.push(COMMAND_HISTORY_KEY);
  }
  return keys;
}

describe("durable settings keys", () => {
  test("frontend list includes ghost history and unlearning", () => {
    expect(DURABLE_KEYS).toContain(COMMAND_HISTORY_KEY);
    expect(DURABLE_KEYS).toContain("duckweed:suggest-feedback:v1");
  });

  test("Rust allowlist matches every frontend durable key", () => {
    const rustPath = join(import.meta.dir, "../../src-tauri/src/main.rs");
    const rust = readFileSync(rustPath, "utf8");
    const allowed = new Set(rustDurableKeys(rust));
    for (const key of DURABLE_KEYS) {
      expect(allowed.has(key)).toBe(true);
    }
  });
});

describe("workspace slots", () => {
  test("a second window keeps its own threads but shares preferences", () => {
    try {
      expect(localStorageKey("duckweed:state:v1")).toBe("duckweed:state:v1");
      setWorkspaceSlot(2);
      expect(localStorageKey("duckweed:state:v1")).toBe("duckweed:state:v1@2");
      expect(localStorageKey("duckweed:workspace-recovery:v1")).toBe("duckweed:workspace-recovery:v1@2");
      expect(localStorageKey("duckweed:prompt-templates:v1")).toBe("duckweed:prompt-templates:v1");
    } finally {
      setWorkspaceSlot(0);
    }
  });

  test("every per-window durable key is also per-window in Rust", () => {
    const rust = readFileSync(join(import.meta.dir, "../../src-tauri/src/main.rs"), "utf8");
    const block = rust.match(/const WORKSPACE_KEYS: \[&str; \d+] = \[([\s\S]*?)\];/)?.[1] ?? "";
    setWorkspaceSlot(1);
    try {
      for (const key of DURABLE_KEYS) {
        const own = localStorageKey(key) !== key;
        const named = block.includes(`"${key}"`) ||
          (key === "duckweed:state:v1" && block.includes("STATE_KEY")) ||
          (key === "duckweed:workspace-recovery:v1" && block.includes("RECOVERY_KEY"));
        expect([key, named]).toEqual([key, own]);
      }
    } finally {
      setWorkspaceSlot(0);
    }
  });
});

describe("workspace snapshot saves", () => {
  type Save = { savedAt: number; panes: string[]; changed: Record<string, string> };
  const checkpoint = (savedAt: number, panes: Record<string, string>, changed: string[]) => ({
    savedAt, ids: Object.keys(panes), changed, json: (id: string) => panes[id],
  });

  test("only changed panes cross IPC, and a pane changed mid-flight is not lost", async () => {
    const saves: Save[] = [];
    let release = () => {};
    const first = new Promise<void>((resolve) => { release = resolve; });
    const send = async (args: Save) => { saves.push(args); if (saves.length === 1) await first; };
    const panes = { a: '{"n":1}', b: '{"n":1}', c: '{"n":1}' };
    saveRecoveryDurably(checkpoint(1, panes, ["a"]), send, true);
    await Promise.resolve();
    await Promise.resolve();
    expect(saves).toHaveLength(1);
    // Two more checkpoints land while the first write is still in flight.
    panes.b = '{"n":2}';
    saveRecoveryDurably(checkpoint(2, panes, ["b"]), send, true);
    panes.a = '{"n":3}';
    saveRecoveryDurably(checkpoint(3, panes, ["a"]), send, true);
    release();
    await flushDurableStorage();
    expect(saves).toEqual([
      { savedAt: 1, panes: ["a", "b", "c"], changed: { a: '{"n":1}' } },
      { savedAt: 3, panes: ["a", "b", "c"], changed: { a: '{"n":3}', b: '{"n":2}' } },
    ]);
    // Nothing is left to send once the store has confirmed both.
    saveRecoveryDurably(checkpoint(4, panes, []), send, true);
    await flushDurableStorage();
    expect(saves[2]).toEqual({ savedAt: 4, panes: ["a", "b", "c"], changed: {} });
  });

  test("a store without a copy receives every pane once", async () => {
    const saves: Save[] = [];
    const send = async (args: Save) => {
      saves.push(args);
      if (saves.length === 1) throw "duckweed_recovery_needs_full";
    };
    const panes = { a: "{}", b: '{"draft":"x"}' };
    saveRecoveryDurably(checkpoint(1, panes, ["b"]), send, true);
    await flushDurableStorage();
    expect(saves.map((save) => Object.keys(save.changed))).toEqual([["b"], ["a", "b"]]);
    saveRecoveryDurably(checkpoint(2, panes, ["a"]), send, true);
    await flushDurableStorage();
    expect(Object.keys(saves[2].changed)).toEqual(["a"]);
  });

  test("a failed save sends the same panes again with the next checkpoint", async () => {
    const saves: Save[] = [];
    const send = async (args: Save) => {
      saves.push(args);
      if (saves.length === 1) throw new Error("disk full");
    };
    const panes = { a: "{}", b: "{}" };
    const error = console.error;
    console.error = () => {};
    try {
      saveRecoveryDurably(checkpoint(1, panes, ["a"]), send, true);
      await flushDurableStorage();
    } finally { console.error = error; }
    saveRecoveryDurably(checkpoint(2, panes, ["b"]), send, true);
    await flushDurableStorage();
    expect(saves.map((save) => Object.keys(save.changed))).toEqual([["a"], ["a", "b"]]);
  });
});

describe("durable settings writes", () => {
  test("flush waits for queued writes and preserves their order", async () => {
    let releaseFirst = () => {};
    const firstCanFinish = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const events: string[] = [];
    const queue = createDurableWriteQueue(() => {});

    queue.enqueue(async () => {
      events.push("first started");
      await firstCanFinish;
      events.push("first finished");
    });
    queue.enqueue(async () => {
      events.push("second finished");
    });

    let flushed = false;
    const flush = queue.flush().then(() => {
      flushed = true;
    });
    await Promise.resolve();

    expect(events).toEqual(["first started"]);
    expect(flushed).toBe(false);

    releaseFirst();
    await flush;
    expect(events).toEqual(["first started", "first finished", "second finished"]);
    expect(flushed).toBe(true);
  });
});
