import { expect, test } from "bun:test";
import type { MobileProjectSnapshot, MobileWorkspaceSnapshot } from "./ipc";
import { mobileProjectId, mobileProjectIdForPath, mobileProjects, withRecentMobileProjects } from "./mobileProjects";
import { mobileTerminalStatus, utf8ByteLength } from "./mobileWorkspace";

function thread(path: string, id: string, pinned = false, inbox = false): MobileProjectSnapshot {
  return {
    id: mobileProjectIdForPath(path), name: "Alias", color: "#7be05a", icon: "rocket",
    path, branch: null, terminals: [{
      id, title: "Thread " + id, pinned, inbox, shell: "PowerShell", agent: "Claude", model: null,
      mode: "conversation", status: "idle", completionSeq: 3, unreadOnDesktop: false,
      activity: [], commands: [], permission: null, conversation: [],
    }],
  };
}

test("grouping preserves thread ids, titles and reviewed Inbox rows with distinct project and thread pins", () => {
  const project = thread("C:/secret/first", "a");
  const second = thread("c:\\SECRET\\first\\", "b", true, true);
  const pinned = { ...thread("C:/secret/second", "c"), pinned: true };
  const rows = mobileProjects([project, pinned, second]);
  expect(rows.map(row => row.id)).toEqual([pinned.id, project.id]);
  expect(project.id).toMatch(/^project:[0-9a-f]{32}$/);
  expect(project.id).not.toContain("secret");
  expect(rows[1].terminals.map(term => term.id)).toEqual(["b", "a"]);
  expect(rows[1].terminals[0]).toMatchObject({ title: "Thread b", pinned: true, unreadOnDesktop: false, inbox: true });
  expect(rows[1]).toMatchObject({ name: "Alias", color: "#7be05a", icon: "rocket" });
  expect(project.terminals).toHaveLength(1);
  expect(mobileProjectId({ id: "solo", project: null })).toBe("solo");
  expect(mobileProjectId({ id: "tab", project: {
    name: "Renamed", path: project.path, branch: null, is_git: false,
  } })).toBe(project.id);
});

test("closed projects only use spare bytes and do not transmit private indexing data", () => {
  const active = thread("/one", "a");
  active.terminals[0].conversation.push({
    id: "entry", sentAt: 1, role: "assistant", text: "Keep this entire response.",
  });
  const original: MobileWorkspaceSnapshot = { projects: [active] };
  const bytes = (input: MobileWorkspaceSnapshot) => utf8ByteLength(JSON.stringify(input));
  const info = () => ({
    name: "Folder \"\u00e9\"", icon: "code", pinned: true, available: false,
    description: "private contents", readme: "unpublished",
  });
  const filled = withRecentMobileProjects(original, 1000, ["/one", "/two", "/two"], info);
  expect(filled.projects).toHaveLength(2);
  expect(filled.projects[0]).toMatchObject({ path: "/two", icon: "code", available: false, terminals: [] });
  expect(filled.projects[1]).toBe(active);
  expect(JSON.stringify(filled)).not.toContain("private contents");
  expect(JSON.stringify(filled)).not.toContain("unpublished");
  expect(withRecentMobileProjects(original, bytes(filled) - 1, ["/two"], info)).toEqual(original);
  expect(withRecentMobileProjects(original, bytes(filled), ["/two"], info)).toEqual(filled);
  expect(original.projects).toEqual([active]);
  const large = withRecentMobileProjects(original, 640_000, Array.from({ length: 1000 }, (_, i) => "/project/" + i), info);
  expect(bytes(large) - bytes(original)).toBeLessThanOrEqual(24_000);
});

test("structured errors remain recoverable and do not look like closed terminals", () => {
  expect(mobileTerminalStatus({
    exited: false, agent: "claude", busy: false, pendingAgentTurn: false, structuredStatus: "error",
  })).toBe("error");
});
