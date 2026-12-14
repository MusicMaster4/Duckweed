import type { ProjectEntry } from "./projectCatalog";
import { uniqueProjectPaths } from "./recentProjects";
import { projectKey } from "./threads";

// The native command returns L2-normalized, truncated Qwen3 vectors.
const dimensions = 1024;
const embeddingVersion = "qwen/qwen3-embedding-8b:1024:v1";
const instruction = "Instruct: Given a search query, retrieve descriptions of software projects that match the requested purpose.\nQuery: ";
const maxQueries = 32;
const maxBatch = 8;
const maxBytes = 16 * 1024;

type Entries = ReadonlyMap<string, ProjectEntry>;
type Embed = (texts: string[]) => Promise<number[][]>;

export function isEmbedded(entry: ProjectEntry) {
  return Boolean(entry.description && entry.embeddingVersion === embeddingVersion &&
    entry.embedding?.length === dimensions);
}

export function semanticQuery(query: string) {
  const text = query.trim().replace(/\s+/g, " ");
  // Keep paths local, and never send an arbitrarily large paste.
  return /[/\\]|^[a-z]:/i.test(text) || text.length > 1024 ? "" : text;
}

function fitDescription(description: string) {
  // encodeInto stops at a code point boundary, including for non-Latin scripts.
  if (description.length * 3 <= maxBytes) return description;
  const { read } = new TextEncoder().encodeInto(description, new Uint8Array(maxBytes));
  return description.slice(0, read);
}

/** A session lasts until search is disabled or the credential changes. */
export function createSemanticSession(embed: Embed, save: (key: string, entry: ProjectEntry) => void) {
  let entries: Entries = new Map();
  let stopped = false;
  let running = false;
  const pending = new Map<string, string>();
  const submitted = new Map<string, string>();
  const queries = new Map<string, Promise<Float32Array | undefined>>();

  async function request(texts: string[]) {
    if (stopped) return;
    try {
      const vectors = await embed(texts);
      if (stopped) return;
      if (vectors.length === texts.length && vectors.every(v => v.length === dimensions)) {
        return vectors.map(v => new Float32Array(v));
      }
    } catch {
      // A missing key, exhausted quota or network failure leaves local ranking intact.
    }
    stopped = true;
  }

  async function drain() {
    if (running || stopped || !pending.size) return;
    running = true;
    // Allow cleanup before the first request, including a StrictMode remount.
    await Promise.resolve();
    while (!stopped && pending.size) {
      const batch: [string, string][] = [];
      for (const [key, description] of pending) {
        pending.delete(key);
        submitted.set(key, description);
        batch.push([key, description]);
        if (batch.length === maxBatch) break;
      }
      const vectors = await request(batch.map(([, description]) => fitDescription(description)));
      if (!vectors || stopped) break;
      for (const [index, [key, description]] of batch.entries()) {
        const entry = entries.get(key);
        if (!stopped && entry?.description === description && !isEmbedded(entry)) {
          save(key, { ...entry, embedding: vectors[index], embeddingVersion });
        }
      }
    }
    running = false;
  }

  return {
    update(next: Entries) {
      if (stopped) return;
      entries = next;
      pending.clear();
      // Don't enqueue the same text again while React commits a batch of saves.
      for (const [key, description] of submitted) {
        const entry = entries.get(key);
        if (entry?.description !== description || isEmbedded(entry)) submitted.delete(key);
      }
      for (const [key, entry] of next) {
        if (entry.description?.trim() && !isEmbedded(entry) && !submitted.has(key)) {
          pending.set(key, entry.description);
        }
      }
      void drain();
    },
    query(input: string) {
      const text = semanticQuery(input);
      if (!text || stopped) return;
      let result = queries.get(text);
      if (result) queries.delete(text);
      else result = request([instruction + text]).then(vectors => vectors?.[0]);
      queries.set(text, result);
      if (queries.size > maxQueries) queries.delete(queries.keys().next().value!);
      return result;
    },
    stop() {
      stopped = true;
      queries.clear();
      pending.clear();
      submitted.clear();
    },
  };
}

export function projectScores(entries: Entries, query: Float32Array): ReadonlyMap<string, number> {
  const scores = new Map<string, number>();
  for (const [key, entry] of entries) {
    const vector = entry.embedding;
    if (!vector || !isEmbedded(entry)) continue;
    let score = 0;
    for (let i = 0; i < dimensions; i++) score += vector[i] * query[i];
    if (Number.isFinite(score)) scores.set(key, score);
  }
  return scores;
}

/** Keep the local ranker's path and keyword matches ahead of inferred matches. */
export function blendProjectMatches(
  paths: readonly string[], query: string, lexical: readonly string[], scores: ReadonlyMap<string, number>,
): string[] {
  if (!query.trim()) return uniqueProjectPaths(paths);
  const matches = uniqueProjectPaths(lexical);
  if (!scores.size || !semanticQuery(query)) return matches;
  const found = new Set(matches.map(projectKey));
  const related: { path: string; score: number }[] = [];
  for (const path of uniqueProjectPaths(paths)) {
    const key = projectKey(path);
    const score = scores.get(key);
    if (!found.has(key) && score !== undefined && Number.isFinite(score) && score >= 0.45) {
      related.push({ path, score });
    }
  }
  related.sort((a, b) => b.score - a.score);
  return matches.concat(related.map(match => match.path));
}
