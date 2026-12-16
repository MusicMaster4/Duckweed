import type { MobileProjectSnapshot, MobileWorkspaceSnapshot } from "./ipc";
import { utf8ByteLength } from "./mobileWorkspace";
import { projectKey } from "./threads";
import type { Tab } from "./types";

// A fixed-width FNV-1a identifier keeps raw paths out of notification
// actions. It is not a credential. The desktop still resolves it against
// its own open and recent folders, never a path received from the phone.
const ids = new Map<string, string>();
const encoder = new TextEncoder();
export function mobileProjectIdForPath(path: string): string {
  const key = projectKey(path);
  const existing = ids.get(key);
  if (existing) return existing;
  let hash = 0x6c62272e07bb014262b821756295c58dn;
  for (const byte of encoder.encode(key)) {
    hash = BigInt.asUintN(128, (hash ^ BigInt(byte)) * 0x1000000000000000000013bn);
  }
  const id = "project:" + hash.toString(16).padStart(32, "0");
  ids.set(key, id);
  return id;
}

/**
 * A phone asks for a quick terminal with this id. The desktop resolves it to
 * its own experiments folder, so the phone never needs to know that path.
 */
export const MOBILE_QUICK_TERMINAL_PROJECT_ID = "quick-terminal";

export function mobileProjectId(tab: Pick<Tab, "id" | "project">): string {
  return tab.project?.path ? mobileProjectIdForPath(tab.project.path) : tab.id;
}

function pinnedFirst(a: { pinned?: boolean }, b: { pinned?: boolean }) {
  return Number(!!b.pinned) - Number(!!a.pinned);
}

// Keep the terminal ids stable across tab changes. Older phones already support
// multiple terminals per project, so the wire format need not change.
export function mobileProjects(rows: MobileProjectSnapshot[]): MobileProjectSnapshot[] {
  const grouped = new Map<string, MobileProjectSnapshot>();
  for (const row of rows) {
    const project = grouped.get(row.id);
    if (project) {
      project.terminals.push(...row.terminals);
      project.branch ??= row.branch;
    } else {
      grouped.set(row.id, { ...row, terminals: [...row.terminals] });
    }
  }
  const projects = [...grouped.values()].sort(pinnedFirst);
  for (const project of projects) project.terminals.sort(pinnedFirst);
  return projects;
}

type RecentInfo = Pick<MobileProjectSnapshot, "name" | "color" | "icon" | "pinned" | "available">;

// Always fit active terminals first. A large project history may only use
// spare bytes and never competes with focused conversations or approvals.
export function withRecentMobileProjects(
  snapshot: MobileWorkspaceSnapshot,
  budgetBytes: number,
  paths: readonly string[],
  info: (path: string) => RecentInfo,
): MobileWorkspaceSnapshot {
  if (!paths.length) return snapshot;
  let spare = Math.min(24_000, budgetBytes - utf8ByteLength(JSON.stringify(snapshot)));
  if (spare <= 0) return snapshot;
  const projects = [...snapshot.projects];
  const seen = new Set(projects.map(project => project.id));
  for (const path of paths) {
    if (!path.trim()) continue;
    const id = mobileProjectIdForPath(path);
    if (seen.has(id)) continue;
    const { name, color, icon, pinned, available } = info(path);
    const entry = { id, name, path, color, icon, pinned, available, branch: null, terminals: [] };
    const bytes = utf8ByteLength(JSON.stringify(entry)) + Number(projects.length > 0);
    if (bytes > spare) break;
    projects.push(entry);
    seen.add(id);
    spare -= bytes;
  }
  return { ...snapshot, projects: projects.sort(pinnedFirst) };
}
