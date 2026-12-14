import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectSettingsProps } from "../components/ProjectSettings";
import { readStoredValue, saveDurably } from "../lib/durableStorage";
import {
  loadEntries, ProjectIndexer, saveEntry, type Availability, type ProjectCatalog, type ProjectEntry,
} from "../lib/projectCatalog";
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
  ready: boolean, home: boolean, appearance: ReadonlyMap<string, { name?: string }>) {
  const [preferences, setPreferences] = useState(loadSettings);
  const { enabled, semantic } = preferences;
  const [keyVersion, setKeyVersion] = useState(0);
  const [query, setQuery] = useState("");
  const [loaded, setLoaded] = useState(false);
  const cacheAvailable = useRef(false);
  const [entries, setEntries] = useState(() => new Map<string, ProjectEntry>());
  const records = useRef(entries);
  const queue = useRef<ProjectIndexer | null>(null);
  const pathsRef = useRef(paths);
  pathsRef.current = paths;

  function update(patch: Partial<typeof defaults>) {
    const value = { ...preferences, ...patch };
    setPreferences(value);
    const raw = JSON.stringify(value);
    try { localStorage.setItem(key, raw); } catch { /* Use the native mirror. */ }
    saveDurably(key, raw);
  }

  useEffect(() => {
    let stale = false;
    void loadEntries().catch(() => null).then(result => {
      if (stale) return;
      cacheAvailable.current = result !== null;
      const cached = result ?? new Map<string, ProjectEntry>();
      setEntries(records.current = cached);
      setLoaded(true);
    });
    return () => { stale = true; };
  }, []);

  // Publish availability in batches. A network drive may be temporarily offline.
  // Neither an error nor a missing directory invalidates the last good description.
  const check = useCallback(async (batch: string[], stale?: () => boolean) => {
    const statuses = await invoke<Availability[]>("project_availability", { paths: batch }).catch(() => null);
    if (!statuses || stale?.()) return;
    let next: Map<string, ProjectEntry> | undefined;
    batch.forEach((path, index) => {
      const id = projectKey(path);
      const previous = records.current.get(id);
      const status = statuses[index];
      if (!status || previous?.status === status) return;
      next ??= new Map(records.current);
      next.set(id, { ...previous, status });
    });
    if (next) setEntries(records.current = next);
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

  const write = useCallback((id: string, patch: ProjectEntry) => {
    const previous = records.current.get(id);
    if (patch.embedding && previous?.description !== patch.description) return;
    const entry = patch.embedding
      ? { ...previous, embedding: patch.embedding, embeddingVersion: patch.embeddingVersion }
      : { ...previous, ...patch };
    setEntries(records.current = new Map(records.current).set(id, entry));
    if (patch.status === undefined || patch.embedding) void saveEntry(id, entry).catch(() => {});
  }, []);

  useEffect(() => {
    if (!enabled || !ready || !loaded) return;
    const indexer = queue.current = new ProjectIndexer(write);
    const unsubscribe = subscribeProjectProviders(indexer.setProviders);
    // Wait for the saved catalog before scheduling history. If the store
    // failed to open, we cannot tell which projects already used quota.
    if (cacheAvailable.current) indexer.enqueueMissing(pathsRef.current, records.current);
    return () => {
      unsubscribe();
      indexer.stop();
      queue.current = null;
    };
  }, [enabled, ready, loaded, write]);

  useEffect(() => {
    if (!current || !loaded || !ready) return;
    const entry = records.current.get(projectKey(current));
    if (enabled && cacheAvailable.current && !entry?.description?.trim() && entry?.attemptedAt == null) queue.current?.enqueue(current);
    else void check([current]);
  }, [current, loaded, ready, enabled, check]);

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

  const remaining = useMemo(() => loaded ? paths.filter(path => {
    const entry = entries.get(projectKey(path));
    return !entry?.description && (!entry?.status || entry.status === "available");
  }) : [], [entries, paths, loaded]);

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
    onKeyChange: () => setKeyVersion(v => v + 1),
    onBackfill: () => { for (const path of remaining) queue.current?.enqueue(path, true); },
  };
  return { catalog, settings, check };
}
