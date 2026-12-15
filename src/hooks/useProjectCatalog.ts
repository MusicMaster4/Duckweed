import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectSettingsProps } from "../components/ProjectSettings";
import { readStoredValue, saveDurably } from "../lib/durableStorage";
import {
  loadEntries, needsProjectDescription, ProjectIndexer, projectExpired, saveEntry, type Availability, type ProjectCatalog, type ProjectEntry,
} from "../lib/projectCatalog";
import { openRouterKeyPresent, subscribeOpenRouterKey } from "../lib/openrouter";
import { subscribeProjectProviders } from "../lib/projectProviders";
import { prepareProjectSearch, rankProjects } from "../lib/projectSearch";
import { blendProjectMatches } from "../lib/projectSemantic";
import { projectKey } from "../lib/threads";
import { useProjectSemantic } from "./useProjectSemantic";

const key = "duckweed:project-settings:v1";
const defaults = { enabled: true, semantic: false };

function loadSettings() {
  try {
    const saved = JSON.parse(readStoredValue(key) ?? "{}");
    return { enabled: saved.enabled !== false, semantic: saved.semantic === true };
  } catch { return defaults; }
}

export function useProjectCatalog(paths: string[], openPaths: string[], current: string | undefined,
  ready: boolean, home: boolean, appearance: ReadonlyMap<string, { name?: string }>,
  onExpire: (paths: string[]) => void) {
  const [preferences, setPreferences] = useState(loadSettings);
  const { enabled, semantic } = preferences;
  const [keyVersion, setKeyVersion] = useState(0);
  const [query, setQuery] = useState("");
  const [cache, setCache] = useState<"opening" | "unavailable" | "ready">("opening");
  const loaded = cache !== "opening";
  const cacheReady = useRef(false);
  cacheReady.current = cache === "ready";
  const [entries, setEntries] = useState(() => new Map<string, ProjectEntry>());
  const records = useRef(entries);
  const queue = useRef<ProjectIndexer | null>(null);
  const pathsRef = useRef(paths);
  pathsRef.current = paths;
  const expire = useRef(onExpire);
  expire.current = onExpire;

  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const update = useCallback((patch: Partial<typeof defaults>) => {
    const value = { ...preferencesRef.current, ...patch };
    preferencesRef.current = value;
    setPreferences(value);
    const raw = JSON.stringify(value);
    try { localStorage.setItem(key, raw); } catch { /* Use the native mirror. */ }
    saveDurably(key, raw);
  }, []);

  // The key is shared by every OpenRouter feature and may change anywhere.
  // Search retries with a new key, and turns off once no key is left.
  useEffect(() => subscribeOpenRouterKey(() => {
    setKeyVersion(v => v + 1);
    void openRouterKeyPresent().then(
      saved => { if (!saved && preferencesRef.current.semantic) update({ semantic: false }); },
      () => {},
    );
  }), [update]);

  useEffect(() => {
    let stale = false;
    const load = async () => {
      window.removeEventListener("focus", load);
      const cached = await loadEntries().catch(() => null);
      if (stale) return;
      if (!cached) {
        // Keep availability checks running, but never assume an unreadable
        // catalog is an empty catalog and charge for the whole history.
        setCache("unavailable");
        window.addEventListener("focus", load);
        return;
      }
      for (const [id, { status }] of records.current) {
        if (status) cached.set(id, { ...cached.get(id), status });
      }
      setEntries(records.current = cached);
      setCache("ready");
    };
    void load();
    return () => {
      stale = true;
      window.removeEventListener("focus", load);
    };
  }, []);

  // Publish availability in batches. A network drive may be temporarily offline.
  // Neither an error nor a missing directory invalidates the last good description.
  const check = useCallback(async (batch: string[], stale?: () => boolean) => {
    const statuses = await invoke<Availability[]>("project_availability", { paths: batch }).catch(() => null);
    if (!statuses || stale?.()) return;
    let next: Map<string, ProjectEntry> | undefined;
    const expired: string[] = [];
    const now = Date.now();
    batch.forEach((path, index) => {
      const id = projectKey(path);
      const previous = records.current.get(id);
      const status = statuses[index];
      if (!status) return;
      // Remember when a folder first went grey, across restarts, so one that
      // stays gone for a week can leave the project list.
      const gone = status !== "available";
      const missingSince = gone ? previous?.missingSince ?? now : undefined;
      if (previous?.status !== status || previous?.missingSince !== missingSince) {
        const entry = { ...previous, status, missingSince };
        next ??= new Map(records.current);
        next.set(id, entry);
        if (previous?.missingSince !== missingSince && cacheReady.current) void saveEntry(id, entry).catch(() => {});
        if (previous?.status !== status) queue.current?.availabilityChanged(path, previous, status);
      }
      if (projectExpired({ status, missingSince }, now)) expired.push(path);
    });
    if (next) setEntries(records.current = next);
    if (expired.length) expire.current(expired);
  }, []);

  useEffect(() => {
    if (!ready || !loaded || !home) return;
    let stopped = false;
    let busy = false;
    const scan = async () => {
      if (busy || document.hidden) return;
      busy = true;
      const list = pathsRef.current;
      for (let i = 0; !stopped && i < list.length; i += 96) {
        await check(list.slice(i, i + 96), () => stopped);
      }
      busy = false;
    };
    void scan();
    window.addEventListener("focus", scan);
    const timer = window.setInterval(scan, 120_000);
    return () => {
      stopped = true;
      window.removeEventListener("focus", scan);
      window.clearInterval(timer);
    };
  }, [ready, loaded, home, check]);

  const write = useCallback(async (id: string, patch: ProjectEntry) => {
    const previous = records.current.get(id);
    if (patch.embedding && previous?.description !== patch.description) return false;
    const entry = patch.embedding
      ? { ...previous, embedding: patch.embedding, embeddingVersion: patch.embeddingVersion }
      : { ...previous, ...patch };
    setEntries(records.current = new Map(records.current).set(id, entry));
    if (patch.status !== undefined && !patch.embedding) return true;
    try {
      await saveEntry(id, entry);
      return true;
    } catch {
      // A large description can fill the store after a successful metadata
      // write. Preserve the one-attempt guard without replacing prior text.
      if (patch.description && !previous?.description) {
        await saveEntry(id, { ...previous, attemptedAt: Date.now() }).catch(() => {});
      }
      return false;
    }
  }, []);

  useEffect(() => {
    if (!enabled || !ready || cache !== "ready") return;
    const indexer = queue.current = new ProjectIndexer(write);
    const unsubscribe = subscribeProjectProviders(indexer.setProviders);
    indexer.enqueueMissing(pathsRef.current, records.current);
    return () => {
      unsubscribe();
      indexer.stop();
      queue.current = null;
    };
  }, [enabled, ready, cache, write]);

  useEffect(() => {
    if (!current || !loaded || !ready) return;
    const id = projectKey(current);
    const indexer = queue.current;
    if (indexer && needsProjectDescription(records.current.get(id))) indexer.enqueue(current);
    else void check([current]);
    return () => indexer?.leave(current, records.current.get(id));
  }, [current, loaded, ready, enabled, cache, check]);

  useEffect(() => {
    if (home && entries.size) return prepareProjectSearch(entries);
  }, [home, entries]);

  const scores = useProjectSemantic(entries, query, semantic && ready && loaded, keyVersion, write);
  const search = useCallback((text: string) => {
    if (!text.trim()) return paths;
    const lexical = rankProjects(paths, text, entries, appearance);
    return text === query && scores.size ? blendProjectMatches(paths, text, lexical, scores) : lexical;
  }, [paths, entries, query, scores, appearance]);

  const openThreads = useMemo(() => {
    const counts = new Map<string, number>();
    for (const path of openPaths) {
      const id = projectKey(path);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }, [openPaths]);

  const remaining = useMemo(() => cache === "ready" ? paths.filter(path => {
    const entry = entries.get(projectKey(path));
    return !entry?.description?.trim() && (!entry?.status || entry.status === "available");
  }) : [], [entries, paths, cache]);

  const catalog: ProjectCatalog = {
    entries, openThreads, search, setQuery, enabled,
    refresh: path => {
      const status = records.current.get(projectKey(path))?.status;
      if (queue.current && (!status || status === "available")) queue.current.enqueue(path, true);
      else void check([path]);
    },
  };

  const settings: ProjectSettingsProps = {
    enabled, semantic, remaining: remaining.length,
    onEnabled: value => update({ enabled: value }),
    onSemantic: value => update({ semantic: value }),
    onBackfill: () => { for (const path of remaining) queue.current?.enqueue(path, true); },
  };
  return { catalog, settings, check };
}
