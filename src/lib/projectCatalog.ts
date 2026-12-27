import { invoke } from "@tauri-apps/api/core";
import type { ProjectProvider } from "./projectProviders";
import type { ProjectSearchEntry } from "./projectSearch";
import { projectKey } from "./threads";

export type Availability = "available" | "missing" | "unavailable";

export interface ProjectEntry extends ProjectSearchEntry {
  status?: Availability;
  indexedAt?: number;
  attemptedAt?: number;
  /** First scan that found the folder gone. Cleared once it reappears. */
  missingSince?: number;
  /** Gone long enough to leave the project list. Derived, never persisted. */
  archived?: boolean;
  agent?: string;
  model?: string;
  fileCount?: number;
  truncated?: boolean;
  embedding?: Float32Array;
  embeddingVersion?: string;
}

/** A folder greyed out for this long only shows up in search. */
export const MISSING_PROJECT_TTL = 24 * 60 * 60 * 1000;

export function projectExpired(entry: ProjectEntry | undefined, now = Date.now()) {
  return !!entry?.missingSince && entry.status !== "available" && now - entry.missingSince >= MISSING_PROJECT_TTL;
}

/** Split off folders that only search should show. An open thread keeps its folder listed. */
export function splitArchived(paths: readonly string[], entries: ReadonlyMap<string, ProjectEntry>,
  open?: Pick<ReadonlyMap<string, unknown>, "has">) {
  const listed: string[] = [];
  const archived: string[] = [];
  for (const path of paths) {
    const key = projectKey(path);
    (entries.get(key)?.archived && !open?.has(key) ? archived : listed).push(path);
  }
  return { listed, archived };
}

export interface ProjectCatalog {
  entries: ReadonlyMap<string, ProjectEntry>;
  openThreads: ReadonlyMap<string, number>;
  search: (query: string) => string[];
  setQuery: (query: string) => void;
  refresh: (path: string) => void;
  enabled: boolean;
}

interface ProjectDigest {
  digest: string;
  readme?: string;
  fileCount: number;
  truncated: boolean;
  languages: { name: string; count: number }[];
}

// A record per project keeps potentially large vectors and descriptions out of
// the settings snapshot. Never persist raw digests, prompts or transient status.
let database: Promise<IDBDatabase> | undefined;
function openDatabase() {
  if (database) return database;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("duckweed-projects", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("projects", { keyPath: "key" });
    let abandoned = false;
    request.onsuccess = () => {
      const db = request.result;
      if (abandoned) return db.close();
      db.onversionchange = db.onclose = () => {
        if (database === opening) database = undefined;
        db.close();
      };
      resolve(db);
    };
    request.onerror = request.onblocked = () => {
      abandoned = true;
      reject(new Error("Project cache unavailable"));
    };
  });
  // A transient error must not poison every subsequent open for this session.
  database = opening;
  void opening.catch(() => { if (database === opening) database = undefined; });
  return opening;
}

export async function loadEntries(): Promise<Map<string, ProjectEntry>> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const request = db.transaction("projects").objectStore("projects").getAll();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(new Map(request.result.map(({ key, entry }) => [key, entry])));
  });
}

export async function saveEntry(key: string, { status: _status, archived: _archived, ...entry }: ProjectEntry) {
  const db = await openDatabase();
  const transaction = db.transaction("projects", "readwrite");
  transaction.objectStore("projects").put({ key, entry });
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

export function projectDescription(output: string) {
  const [body, terms] = output.trim().split(/(?:^|\n)\s*Search terms:\s*/i, 2);
  const description = body.trim();
  if (!description || /^(?:error\b|exception\b|failed\b|unauthorized\b|rate limit\b|not logged in|authentication (?:failed|required)|[{\[]|`{3})/i.test(description) ||
      !/\p{Letter}/u.test(description) || description.includes("\u0000")) return;
  const words = description.split(/\s+/, 1001);
  return {
    description: words.length > 1000 ? words.slice(0, 1000).join(" ") : description,
    keywords: terms?.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean).slice(0, 100),
  };
}

export function needsProjectDescription(entry?: ProjectEntry) {
  return !entry?.description?.trim() && entry?.attemptedAt == null;
}

type Write = (key: string, changes: ProjectEntry) => void | Promise<boolean>;

// One detached CLI job at a time. A missing provider waits for actual user
// activity, never guessing a subscription. An exhausted list only retries on
// an explicit refresh.
export class ProjectIndexer {
  private pending = new Map<string, string>();
  private waiting = new Map<string, string>();
  private attempted = new Set<string>();
  private empty = new Set<string>();
  private providers: ProjectProvider[] = [];
  private active?: { key: string; jobId?: string };
  private stopped = false;

  constructor(private write: Write, private ipc = invoke) {}

  setProviders = (providers: ProjectProvider[]) => {
    this.providers = providers;
    if (!providers.length) return;
    for (const [key, path] of this.waiting) this.pending.set(key, path);
    this.waiting.clear();
    void this.next();
  };

  enqueueMissing(paths: readonly string[], entries: ReadonlyMap<string, ProjectEntry>) {
    for (const path of paths) {
      if (needsProjectDescription(entries.get(projectKey(path)))) this.enqueue(path);
    }
  }

  availabilityChanged(path: string, previous: ProjectEntry | undefined, status: Availability) {
    if (status === "available" && previous?.status && previous.status !== "available" &&
        needsProjectDescription(previous)) this.enqueue(path);
  }

  // A new folder may acquire its first files during its first session.
  // Recheck on departure or reopen, never on every focus scan.
  leave(path: string, entry?: ProjectEntry) {
    if (this.empty.has(projectKey(path)) && needsProjectDescription(entry)) this.enqueue(path);
  }

  enqueue(path: string, force = false) {
    const key = projectKey(path);
    if (this.stopped || !key || this.active?.key === key || (!force && this.attempted.has(key))) return;
    this.attempted.add(key);
    this.empty.delete(key);
    this.waiting.delete(key);
    this.pending.set(key, path);
    void this.next();
  }

  stop() {
    this.stopped = true;
    this.pending.clear();
    this.waiting.clear();
    const jobId = this.active?.jobId;
    if (jobId) void this.ipc("project_describe_cancel", { jobId }).catch(() => {});
  }

  private async next() {
    if (this.stopped || this.active || !this.pending.size) return;
    const [key, path] = this.pending.entries().next().value!;
    this.pending.delete(key);
    this.active = { key };
    try {
      const [status] = await this.ipc<Availability[]>("project_availability", { paths: [path] });
      if (this.stopped) return;
      await this.write(key, { status });
      if (this.stopped) return;
      if (status !== "available") {
        this.attempted.delete(key);
        return;
      }
      const { digest, readme, fileCount, languages, truncated } = await this.ipc<ProjectDigest>("project_digest", { path });
      if (this.stopped) return;
      // Verify that we can persist the catalog before spending provider quota.
      const saved = await this.write(key, { fileCount, languages, truncated, readme });
      if (this.stopped) return;
      if (!digest || saved === false) {
        this.attempted.delete(key);
        if (!digest) this.empty.add(key);
        return;
      }
      if (!this.providers.length) {
        this.waiting.set(key, path);
        return;
      }
      for (const { agent, program, model } of this.providers) {
        if (this.stopped) return;
        const jobId = this.active.jobId = crypto.randomUUID();
        const result = await this.ipc<string>("project_describe", {
          request: { jobId, agent, program, model, digest },
        }).catch(() => "");
        if (this.stopped) return;
        const description = typeof result === "string" && projectDescription(result);
        if (!description) continue;
        await this.write(key, {
          ...description, indexedAt: Date.now(), agent, model: model ?? undefined,
          embedding: undefined, embeddingVersion: undefined,
        });
        return;
      }
      // Only a completed provider round counts. A cancelled job, missing
      // folder or absent provider can still be picked up on a later launch.
      await this.write(key, { attemptedAt: Date.now() });
    } catch {
      // An unreadable folder or failed scan must not stall the rest of the queue.
      this.attempted.delete(key);
    } finally {
      this.active = undefined;
      void this.next();
    }
  }
}
