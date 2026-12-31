import { expect, test } from "bun:test";
import {
  loadEntries, MISSING_PROJECT_TTL, ProjectIndexer, projectDescription, projectExpired, splitArchived, type ProjectEntry,
} from "./projectCatalog";
import type { ProjectProvider } from "./projectProviders";

const providers: ProjectProvider[] = [
  { agent: "codex", program: "codex", model: "gpt-5.5", at: 3000 },
  { agent: "codex", program: "codex", model: "gpt-5", at: 2000 },
  { agent: "claude", program: "claude", model: "sonnet", at: 1000 },
];

function mock(describe: (request: ProjectProvider & { digest: string; jobId: string }) => Promise<string>) {
  const folders = { missing: true, empty: true, writable: true };
  const entries = new Map<string, ProjectEntry>();
  const cancellations: string[] = [];
  const reads: string[] = [];
  const indexer = new ProjectIndexer(
    async (key, patch) => {
      entries.set(key, { ...entries.get(key), ...patch });
      return folders.writable;
    },
    async (cmd: string, args: any) => {
      switch (cmd) {
        case "project_availability": return [args.paths[0] === "/missing" && folders.missing ? "missing" : "available"];
        case "project_digest":
          reads.push(args.path);
          return {
            readme: "Record and edit a music playlist.", fileCount: 41, languages: [{ name: "Rust", count: 2 }], truncated: true,
            digest: args.path === "/empty" && folders.empty ? "" : JSON.stringify({ project: "sample" }),
          };
        case "project_describe": return describe(args.request);
        case "project_describe_cancel": cancellations.push(args.jobId); return;
        default: throw Error(cmd);
      }
    });
  return { entries, reads, cancellations, indexer, folders };
}

const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));

test("index in order until a valid response, never pass paths or credentials", async () => {
  const attempts: string[] = [];
  const requests: string[] = [];
  const { entries, indexer, reads } = mock(async request => {
    attempts.push(request.model!);
    requests.push(JSON.stringify(request));
    if (attempts.length === 1) throw Error("offline");
    if (attempts.length === 2) return "Error: rate limit";
    return "A desktop music player.\nSearch terms: música, tocar; canciones";
  });
  indexer.setProviders(providers);
  indexer.enqueue("C:/Private/sample");
  indexer.enqueue("c:\\private\\sample\\");
  await settle();
  expect(reads).toHaveLength(1);
  expect(requests.join(" ")).not.toContain("Private");
  expect(attempts).toEqual(["gpt-5.5", "gpt-5", "sonnet"]);
  const entry = [...entries.values()][0];
  expect(entry.description).toBe("A desktop music player.");
  expect(entry.keywords).toEqual(["música", "tocar", "canciones"]);
  expect(entry.fileCount).toBe(41);
  expect(entry.agent).toBe("claude");
  expect(entry.model).toBe("sonnet");
  expect(JSON.stringify(entry)).not.toContain("Private");
});

test("missing and empty projects never invoke a provider, other folders wait for first use", async () => {
  let calls = 0;
  const { entries, indexer, reads } = mock(async () => { calls++; return "A calendar."; });
  indexer.enqueue("/missing");
  indexer.enqueue("/empty");
  indexer.enqueue("/calendar");
  await settle();
  expect(entries.get("/missing")?.status).toBe("missing");
  expect(reads).toEqual(["/empty", "/calendar"]);
  expect(calls).toBe(0);
  expect(entries.get("/calendar")?.readme).toContain("playlist");
  indexer.setProviders(providers);
  await settle();
  expect(calls).toBe(1);
  expect(entries.get("/calendar")?.description).toBe("A calendar.");
});

test("disable cancels the active request and discards late responses and queued work", async () => {
  let finish!: (text: string) => void;
  let jobId!: string;
  const { entries, indexer, reads, cancellations } = mock(request => {
    jobId = request.jobId;
    return new Promise(resolve => { finish = resolve; });
  });
  indexer.setProviders(providers);
  indexer.enqueue("/one");
  indexer.enqueue("/two");
  await settle();
  indexer.stop();
  expect(cancellations).toEqual([jobId]);
  finish("Late response.");
  await settle();
  expect(reads).toEqual(["/one"]);
  expect(entries.get("/one")?.description).toBeUndefined();
});

test("failed refresh preserves prior text, retries only when explicitly requested", async () => {
  let calls = 0;
  const { entries, indexer } = mock(async () => ++calls === 1 ? "Original." : "");
  indexer.setProviders(providers);
  indexer.enqueue("/one");
  await settle();
  indexer.enqueue("/one", true);
  await settle();
  indexer.enqueue("/one");
  indexer.setProviders(providers);
  await settle();
  expect(calls).toBe(4);
  expect(entries.get("/one")?.description).toBe("Original.");
});

test("a provider must produce a description, capped at one thousand words", () => {
  expect(projectDescription("Search terms: tags")).toBeUndefined();
  expect(projectDescription("")).toBeUndefined();
  expect(projectDescription("unauthorized")).toBeUndefined();
  expect(projectDescription("```json")).toBeUndefined();
  expect(projectDescription("word ".repeat(1005))?.description.split(" ")).toHaveLength(1000);
});

test("saved projects get one automatic provider round across launches, with manual retry", async () => {
  const first = mock(async () => "");
  first.entries.set("/done", { description: "Keep this." });
  first.entries.set("/old", { readme: "Existing metadata" });
  const paths = ["/done", "/old", "/old/", "/missing"];
  first.indexer.setProviders(providers);
  first.indexer.enqueueMissing(paths, first.entries);
  await settle();
  expect(first.reads).toEqual(["/old"]);
  expect(first.entries.get("/old")?.attemptedAt).toBeGreaterThan(0);
  expect(first.entries.get("/missing")?.attemptedAt).toBeUndefined();
  const next = mock(async () => "Recovered.");
  next.indexer.setProviders(providers);
  next.indexer.enqueueMissing(paths, first.entries);
  await settle();
  expect(next.reads).toEqual([]);
  next.indexer.enqueue("/old", true);
  await settle();
  expect(next.entries.get("/old")?.description).toBe("Recovered.");
});

test("waiting for a provider does not consume a saved project's attempt", async () => {
  const { entries, indexer } = mock(async () => "Music player.");
  indexer.enqueueMissing(["/old"], entries);
  await settle();
  expect(entries.get("/old")?.attemptedAt).toBeUndefined();
  indexer.setProviders(providers);
  await settle();
  expect(entries.get("/old")?.description).toBe("Music player.");
});

test("empty folders are revisited on departure or reopen, without repeatedly scanning on focus", async () => {
  const { entries, reads, indexer, folders } = mock(async () => "Music player.");
  indexer.setProviders(providers);
  indexer.enqueue("/empty");
  await settle();
  for (let i = 0; i < 4; i++) indexer.availabilityChanged("/empty", entries.get("/empty"), "available");
  await settle();
  expect(reads).toEqual(["/empty"]);
  indexer.leave("/empty", entries.get("/empty"));
  await settle();
  expect(reads).toHaveLength(2);
  folders.empty = false;
  indexer.enqueue("/empty");
  await settle();
  expect(entries.get("/empty")?.description).toBe("Music player.");
  indexer.leave("/empty", entries.get("/empty"));
  indexer.enqueueMissing(["/empty"], entries);
  await settle();
  expect(reads).toHaveLength(3);
});

test("reconnecting a drive only indexes folders with an outstanding first attempt", async () => {
  const { entries, reads, indexer, folders } = mock(async () => "Library.");
  indexer.setProviders(providers);
  indexer.enqueue("/missing");
  await settle();
  folders.missing = false;
  indexer.availabilityChanged("/missing", entries.get("/missing"), "unavailable");
  indexer.availabilityChanged("/old", { status: "unavailable", attemptedAt: 123 }, "available");
  indexer.availabilityChanged("/known", { status: "missing", description: "Keep me." }, "available");
  indexer.availabilityChanged("/missing", entries.get("/missing"), "available");
  await settle();
  expect(reads).toEqual(["/missing"]);
  expect(entries.get("/missing")?.description).toBe("Library.");
});

test("an unwritable catalog does not consume quota or the one automatic attempt", async () => {
  let calls = 0;
  const { entries, indexer, folders } = mock(async () => { calls++; return "Library."; });
  folders.writable = false;
  indexer.setProviders(providers);
  indexer.enqueue("/offline");
  await settle();
  expect(calls).toBe(0);
  expect(entries.get("/offline")?.attemptedAt).toBeUndefined();
  folders.writable = true;
  indexer.enqueueMissing(["/offline"], entries);
  await settle();
  expect(calls).toBe(1);
});

test("a failed database open can be retried", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  let opens = 0;
  try {
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      value: { open() { throw new Error("Unavailable " + ++opens); } },
    });
    await expect(loadEntries()).rejects.toThrow("Unavailable 1");
    await expect(loadEntries()).rejects.toThrow("Unavailable 2");
  } finally {
    if (original) Object.defineProperty(globalThis, "indexedDB", original);
    else Reflect.deleteProperty(globalThis, "indexedDB");
  }
});

test("a folder leaves the list only after a day greyed out", () => {
  const now = 10 * MISSING_PROJECT_TTL;
  expect(projectExpired(undefined, now)).toBe(false);
  expect(projectExpired({ status: "missing", missingSince: now - MISSING_PROJECT_TTL + 1 }, now)).toBe(false);
  expect(projectExpired({ status: "missing", missingSince: now - MISSING_PROJECT_TTL }, now)).toBe(true);
  expect(projectExpired({ status: "unavailable", missingSince: now - 2 * MISSING_PROJECT_TTL }, now)).toBe(true);
  expect(projectExpired({ status: "available", missingSince: now - 2 * MISSING_PROJECT_TTL }, now)).toBe(false);
});

test("archived folders leave the list unless a thread is open there", () => {
  const entries = new Map<string, ProjectEntry>([
    ["/gone", { status: "missing", archived: true }],
    ["/busy", { status: "missing", archived: true }],
    ["/fresh", { status: "missing" }],
  ]);
  expect(splitArchived(["/gone", "/new", "/busy", "/fresh"], entries, new Set(["/busy"]))).toEqual({
    listed: ["/new", "/busy", "/fresh"], archived: ["/gone"],
  });
});
