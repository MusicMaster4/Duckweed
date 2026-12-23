import { invoke } from "@tauri-apps/api/core";

import { mergeHistoryRaw } from "./historyMerge";

const TAURI_RUNTIME =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const COMMAND_HISTORY_KEY = "duckweed:command-history:v1";

export const DURABLE_KEYS = [
  "duckweed:state:v1",
  "duckweed:workspace-recovery:v1",
  "duckweed:inbox:v1",
  "duckweed:statistics:v1",
  "duckweed:suggest-feedback:v1",
  // Per-tab checklists. These are the user's own notes rather than app state,
  // so an update that changes the WebView origin must not lose them.
  "duckweed:checklist:v1",
  // Model, reasoning, and access choices for each custom agent CLI.
  "duckweed:agent-preferences:v1",
  // User-authored prompt templates shared by every terminal and agent.
  "duckweed:prompt-templates:v1",
  // Focused time, daily limit, and the local day it belongs to.
  "duckweed:wellbeing:v1",
  // 70% pool cooldown history for greetings, ASCII loaders, preparing lines,
  // and thinking-pulse patterns. Survives updates so the same joke is not
  // drawn again the moment the WebView reloads.
  "duckweed:cooldown-pools:v1",
  "duckweed:project-settings:v1",
  "duckweed:project-providers:v1",
  "duckweed:thread-titles:v1",
  // First-run welcome panels and tutorial: done or dismissed, never shown again.
  "duckweed:onboarding:v1",
  COMMAND_HISTORY_KEY,
] as const;

export type DurableKey = (typeof DURABLE_KEYS)[number];

/**
 * Keys that hold one window's threads. Each running Duckweed process owns a
 * separate copy (see `WORKSPACE_KEYS` in main.rs). Two windows can share one
 * WebView profile, so the local copies are kept apart here as well.
 */
const WORKSPACE_KEYS = new Set<string>([
  "duckweed:state:v1",
  "duckweed:workspace-recovery:v1",
  "duckweed:inbox:v1",
  "duckweed:checklist:v1",
  "duckweed:thread-activity:v1",
  "duckweed:statistics:v1",
]);

let workspaceSlot = 0;

/** The localStorage name for `key` in this process's workspace. */
export function localStorageKey(key: string): string {
  return workspaceSlot > 0 && WORKSPACE_KEYS.has(key) ? `${key}@${workspaceSlot}` : key;
}

/** Test seam. The app learns its slot once, before any module reads storage. */
export function setWorkspaceSlot(slot: number): void {
  workspaceSlot = Number.isInteger(slot) && slot > 0 ? slot : 0;
}

// Native recovery may be larger than the WebView quota (for example images).
const restoredFallbacks = new Map<DurableKey, string>();

export function readStoredValue(key: DurableKey): string | null {
  if (restoredFallbacks.has(key)) return restoredFallbacks.get(key)!;
  try { return (globalThis.window?.localStorage ?? globalThis.localStorage).getItem(localStorageKey(key)); }
  catch { return null; }
}

/** Drop the in-memory copy of a restored value once its only reader has it. */
export function releaseStoredValue(key: DurableKey): void {
  restoredFallbacks.delete(key);
}

/** Above this the workspace snapshot lives in app-data only, never in WebView storage. */
const LOCAL_SNAPSHOT_MAX_LENGTH = 1_000_000;

export interface DurableWriteQueue {
  enqueue(write: () => Promise<unknown>): void;
  flush(): Promise<void>;
}

/**
 * Serialize native settings writes and expose a barrier for destructive power
 * actions. WebView localStorage is synchronous, but the app-data mirror is an
 * IPC write. Without the barrier, shutdown can stop Duckweed while that newer
 * value is still in flight, and the older mirror wins during the next restore.
 */
export function createDurableWriteQueue(
  reportError: (error: unknown) => void,
): DurableWriteQueue {
  let tail = Promise.resolve();

  return {
    enqueue(write) {
      tail = tail.then(async () => {
        try {
          await write();
        } catch (error) {
          reportError(error);
        }
      });
    },
    async flush() {
      // A write can be queued while an earlier one is settling. Keep taking a
      // new snapshot until the tail remains stable across the await.
      while (true) {
        const pending = tail;
        await pending;
        if (pending === tail) return;
      }
    },
  };
}

const durableWrites = createDurableWriteQueue((error) => {
  console.error("failed to save durable settings", error);
});

/**
 * Restore Duckweed-owned localStorage from the native app-data copy before
 * modules read their initial state. On the first run after this feature is
 * installed, seed the native copy from the existing WebView storage instead.
 *
 * Command history is unioned rather than overwritten: an installed build and a
 * dev build see different WebView origins, so each side can hold commands the
 * other never saw. Ghost-text history must outlive updates, not ping-pong.
 *
 * Each key is restored independently: one save rejection must not skip history
 * or other durable rows later in the list.
 */
export async function restoreDurableStorage(): Promise<void> {
  if (!TAURI_RUNTIME) return;
  let saved: Record<string, string>;
  try {
    // The slot decides which workspace settings_load returns, and which local
    // copies belong to this window. Learn it before reading either.
    setWorkspaceSlot(await invoke<number>("workspace_slot_get"));
    saved = await invoke<Record<string, string>>("settings_load");
  } catch (error) {
    // The WebView copy remains usable if native storage is temporarily
    // unavailable. Do not prevent the terminal from starting.
    console.error("failed to load durable settings", error);
    return;
  }

  for (const key of DURABLE_KEYS) {
    try {
      const nativeValue = saved[key];
      const local = localStorageKey(key);
      const existing = localStorage.getItem(local);

      if (key === COMMAND_HISTORY_KEY) {
        if (nativeValue === undefined && existing === null) continue;
        const merged = mergeHistoryRaw(nativeValue, existing);
        localStorage.setItem(key, merged);
        await invoke("settings_save", { key, value: merged });
        continue;
      }

      if (typeof nativeValue === "string") {
        // A crash can interrupt the native mirror after the synchronous save.
        // Keep the newer checkpoint instead of replacing it with an older one.
        if ((key === "duckweed:state:v1" || key === "duckweed:workspace-recovery:v1" || key === "duckweed:inbox:v1" || key === "duckweed:statistics:v1") &&
            existing && checkpointTime(existing) > checkpointTime(nativeValue)) {
          await invoke("settings_save", { key, value: existing });
        } else if (key === "duckweed:workspace-recovery:v1" && nativeValue.length > LOCAL_SNAPSHOT_MAX_LENGTH) {
          // Far over the WebView quota. Trying anyway copies every transcript
          // once more before the quota rejects it.
          restoredFallbacks.set(key, nativeValue);
          localStorage.removeItem(local);
        } else {
          restoredFallbacks.set(key, nativeValue);
          localStorage.setItem(local, nativeValue);
          restoredFallbacks.delete(key);
        }
      } else if (existing !== null) {
        await invoke("settings_save", { key, value: existing });
      }
    } catch (error) {
      console.error(`failed to restore durable setting ${key}`, error);
    }
  }
}

/**
 * Mirror a WebView value into the stable per-user app-data directory.
 *
 * Command history merges into the stored copy unless `replace` is set, so a
 * stale snapshot can never delete commands another window just recorded.
 */
export function saveDurably(
  key: DurableKey,
  value: string,
  options?: { replace?: boolean },
): void {
  if (restoredFallbacks.has(key)) restoredFallbacks.set(key, value);
  if (!TAURI_RUNTIME) return;
  // Coalesce checkpoints while an earlier IPC write is still pending.
  // History keeps its ordered merge/replace semantics.
  if (key !== COMMAND_HISTORY_KEY) {
    const waiting = pendingSnapshots.has(key);
    pendingSnapshots.set(key, value);
    if (waiting) return;
    durableWrites.enqueue(() => {
      const latest = pendingSnapshots.get(key)!;
      pendingSnapshots.delete(key);
      return invoke("settings_save", { key, value: latest, replace: false });
    });
    return;
  }
  durableWrites.enqueue(() =>
    invoke("settings_save", { key, value, replace: options?.replace ?? false }),
  );
}

const pendingSnapshots = new Map<DurableKey, string>();

/** The part of a workspace checkpoint the native store needs. */
export interface RecoveryCheckpoint {
  savedAt: number;
  ids: string[];
  changed: string[];
  json(id: string): string;
}

const NEEDS_FULL = "duckweed_recovery_needs_full";
let pendingRecovery: RecoveryCheckpoint | null = null;
// Panes changed by checkpoints the native store has not confirmed yet, with
// the stamp of their latest change.
const unsavedPanes = new Map<string, number>();
let recoveryStamp = 0;

/**
 * Mirror the workspace snapshot into app-data, one pane at a time.
 *
 * The snapshot holds every thread's transcript. Sent whole, each checkpoint
 * serialized, copied through IPC and rewrote over a hundred megabytes while a
 * single agent streamed. Only the panes that changed are sent.
 */
export function saveRecoveryDurably(
  checkpoint: RecoveryCheckpoint,
  send: (args: { savedAt: number; panes: string[]; changed: Record<string, string> }) => Promise<unknown> =
    (args) => invoke("recovery_save", args),
  active = TAURI_RUNTIME,
): void {
  if (!active) return;
  for (const id of checkpoint.changed) unsavedPanes.set(id, ++recoveryStamp);
  // Coalesce checkpoints while an earlier IPC write is still pending.
  const waiting = pendingRecovery !== null;
  pendingRecovery = checkpoint;
  if (waiting) return;
  durableWrites.enqueue(async () => {
    const latest = pendingRecovery!;
    pendingRecovery = null;
    const horizon = recoveryStamp;
    const sending = latest.ids.filter((id) => unsavedPanes.has(id));
    const save = (ids: string[]) => send({
      savedAt: latest.savedAt,
      panes: latest.ids,
      changed: Object.fromEntries(ids.map((id) => [id, latest.json(id)])),
    });
    try {
      await save(sending);
    } catch (error) {
      // The store has no copy of some pane, as on the first save after an
      // update from the single-file layout. Send all of them once.
      if (!String(error).includes(NEEDS_FULL)) throw error;
      await save(latest.ids);
    }
    // A pane changed again while this was in flight keeps its newer stamp
    // and goes out with the next checkpoint.
    for (const [id, stamp] of [...unsavedPanes]) {
      if (stamp <= horizon) unsavedPanes.delete(id);
    }
  });
}

function checkpointTime(raw: string): number {
  try { return Number(JSON.parse(raw).savedAt) || 0; } catch { return 0; }
}

/** Wait until every app-data settings write queued so far is on disk. */
export function flushDurableStorage(): Promise<void> {
  return durableWrites.flush();
}
