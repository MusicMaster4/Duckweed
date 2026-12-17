import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import {
  COMMAND_HISTORY_KEY,
  DURABLE_KEYS,
  createDurableWriteQueue,
  localStorageKey,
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
