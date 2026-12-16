import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Worktree } from "../lib/ipc";
import { WorktreeChanges, removalBlock, threadsIn, worktreeRows } from "./WorktreesTool";

const main: Worktree = {
  path: "H:\\work\\app", name: "app", branch: "stable", head: "12345678",
  main: true, locked: false, missing: false,
  changes: { files: 0, insertions: 0, deletions: 0 }, distance: null,
};
const linked: Worktree = {
  ...main, path: "H:\\work\\app-test", name: "app-test", branch: "duckweed/fix", head: "deadbeef",
  main: false, changes: { files: 2, insertions: 24, deletions: 6 }, distance: { ahead: 2, behind: 1 },
};
const threads = [{ id: "1", path: "h:/work/app-test/packages/core", title: "Repair playback" }];

describe("worktree inspection", () => {
  test("keeps the active checkout first and searches branches, folders, commits and nested threads", () => {
    const trees = [main, linked];
    const rows = (query: string) => worktreeRows(trees, threads, "h:/work/app-test/", query);
    expect(rows("").map(row => row.tree)).toEqual([linked, main]);
    expect(trees).toEqual([main, linked]);
    for (const query of ["  FIX ", "app-test", "DEAD", "PLAYBACK"]) {
      expect(rows(query)).toEqual([{ tree: linked, current: true, open: threads }]);
    }
    expect(rows("stable")).toEqual([{ tree: main, current: false, open: [] }]);
    expect(rows("anything else")).toEqual([]);
  });

  test("protects checked-out folders with active threads, unreadable changes or a Git lock", () => {
    expect(threadsIn(main, threads)).toHaveLength(0);
    expect(removalBlock(linked, threadsIn(linked, threads))).toContain("Close");
    expect(removalBlock(main, [])).toContain("main");
    expect(removalBlock({ ...linked, locked: true }, [])).toContain("Unlock");
    expect(removalBlock({ ...linked, changes: null }, [])).toContain("Refresh");
    expect(removalBlock({ ...linked, missing: true, changes: null }, [])).toBeNull();
    expect(removalBlock(linked, [])).toBeNull();
  });

  test("reviews the selected linked checkout with counts and skips meaningless deltas", () => {
    const markup = (tree: Worktree) => renderToStaticMarkup(
      <WorktreeChanges tree={tree} onReviewChanges={() => {}} />,
    );
    const dirty = markup(linked);
    expect(dirty).toContain("Review changes in " + linked.path);
    expect(dirty).toContain("2 files changed");
    expect(dirty).toContain("+24");
    expect(dirty).toContain("-6");
    expect(dirty).toContain("worktree-delta");
    expect(markup({ ...linked, changes: { files: 1, insertions: 0, deletions: 0 } })).not.toContain("worktree-delta");
    expect(markup(main)).not.toContain("<button");
    expect(markup({ ...linked, missing: true })).not.toContain("<button");
    expect(markup({ ...linked, changes: null })).toContain("Changes unavailable");
  });
});
