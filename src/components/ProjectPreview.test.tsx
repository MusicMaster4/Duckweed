import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ProjectCatalog, ProjectEntry } from "../lib/projectCatalog";
import { projectKey } from "../lib/threads";
import { ProjectHome } from "./ProjectHome";
import { ProjectPreview, ProjectUsageBreakdown } from "./ProjectPreview";

const path = "D:\\code\\lake";
const key = projectKey(path);
const noop = () => {};

function catalog(entry: ProjectEntry, enabled = true): ProjectCatalog {
  return {
    entries: new Map([[key, entry]]),
    openThreads: new Map([[key, 2]]),
    search: () => [path],
    setQuery: noop,
    refresh: noop,
    enabled,
  };
}

function preview(entry: ProjectEntry, enabled = true) {
  return renderToStaticMarkup(<ProjectPreview path={path} catalog={catalog(entry, enabled)}
    color="#111" onClose={noop} onOpen={noop}>{null}</ProjectPreview>);
}

function projectHome(paths: string[], busy = false, agentLabel?: string) {
  return renderToStaticMarkup(<ProjectHome
    projects={{ appearance: { saved: new Map(), edit: noop, name: () => "lake" }, pinned: new Set([key]), open: new Set([key]), togglePin: noop, close: noop }}
    paths={paths} catalog={catalog({ status: "missing", description: "Saved privately" })}
    colors={{}} onOpen={noop} onOpenTerminal={noop} agentLabel={agentLabel}
    onBrowse={noop} onQuickTerminal={noop} error={null} busy={busy}
  />);
}

test("Open terminal sits beside Open folder with or without recent projects", () => {
  for (const paths of [[], [path]]) {
    expect(projectHome(paths)).toMatch(/Open folder<\/button><button[^>]*>.*?Open terminal<\/button>/);
    expect(projectHome(paths, true)).toMatch(/Open folder<\/button><button[^>]*disabled[^>]*>.*?Open terminal<\/button>/);
  }
});

test("project tiles announce the submitted provider while previews offer a plain terminal", () => {
  const html = projectHome([path], false, "Claude Code");
  expect(html).toContain("Open Claude Code in " + path);
  expect(html).toContain("Right-click for a terminal or preview.");
  expect(preview({ status: "available" })).toContain("Open terminal");
});

test("a missing folder stays searchable and openable without revealing its description in the grid", () => {
  const html = projectHome([path]);
  expect(html).toContain("project-tile is-unavailable");
  expect(html).toContain("Folder not found.");
  expect(html).toContain("Open a terminal in " + path);
  expect(html).toContain("Unpin project lake");
  expect(html).toContain("Close project lake");
  expect(html).toContain('aria-keyshortcuts="Shift+F10"');
  expect(html).not.toContain("disabled");
  expect(html).not.toContain("Saved privately");
  expect(html).not.toContain("<dialog");
});

test("previews keep cached descriptions safe and show available metadata", () => {
  const html = preview({
    status: "unavailable",
    description: "<script>text</script>\n" + "Description. ".repeat(100),
    agent: "claude",
    model: "model-1",
    fileCount: 230,
    truncated: true,
    languages: [{ name: "Rust", count: 80 }],
  });
  expect(html).toContain("Check folder");
  expect(html).toContain("2 open threads");
  expect(html).toContain("230+ files");
  expect(html).toContain("Rust (80)");
  expect(html).toContain("&lt;script&gt;text&lt;/script&gt;");
  expect(html).toContain("Read more");
  expect(html).toContain("Claude Code · model-1");
  expect(html).not.toContain("<script>");
});

test("disabled indexing still permits folder checks and hides manual indexing", () => {
  const html = preview({ status: "available" }, false);
  expect(html).toContain("Project indexing is off in Settings.");
  expect(html).not.toContain("Refresh description");
  expect(html).not.toContain("0 files");
  expect(preview({ status: "missing" }, false)).toContain("Check folder");
});

test("historical usage distinguishes unreported tokens from a measured total", () => {
  const html = renderToStaticMarkup(<ProjectUsageBreakdown usage={{
    threads: 4, tokens: 2400, projects: 6, rank: 2,
    agents: [
      { agent: "antigravity", threads: 3, tokens: 0 },
      { agent: "codex", threads: 1, tokens: 2400 },
    ],
  }} />);
  expect(html).toContain("2 agents · 4 threads");
  expect(html).toContain("Antigravity");
  expect(html).toContain("Unavailable");
  expect(html).toContain("Codex");
  expect(html).toContain("2.4K recorded tokens");
  expect(html).toContain("#2 of 6 projects by tokens");
});

test("history preserves the Claudex wrapper and falls back to unknown provider names", () => {
  const html = renderToStaticMarkup(<ProjectUsageBreakdown usage={{
    threads: 2, tokens: 0, projects: 2, rank: null,
    agents: [
      { agent: "claudex", threads: 1, tokens: 0 },
      { agent: "other", threads: 1, tokens: 0 },
    ],
  }} />);
  expect(html).toContain("Claudex");
  expect(html).toContain("is-claudex");
  expect(html).toContain("other");
  expect(html).not.toContain("by tokens");
});

test("empty history does not invent numbers or ranks", () => {
  const html = renderToStaticMarkup(<ProjectUsageBreakdown usage={{
    threads: 0, tokens: 0, projects: 6, rank: null, agents: [],
  }} />);
  expect(html).toContain("No local agent history");
  expect(html).not.toContain("by tokens");
});
