import { assignProjectColors, releaseRepeatedColors } from "./threads";
import { TAB_COLORS } from "./tabColors";
import { describe, expect, test } from "bun:test";
import { rankProjects } from "./projectSearch";
import { projectLabels, recentProjectPaths, uniqueProjectPaths } from "./recentProjects";

describe("recent project folders", () => {
  test("keeps the newest spelling and directory order across Windows aliases", () => {
    const previous = ["C:\\Dev\\Duckweed\\", "D:\\docs", "d:/DOCS/", "", "   "];
    expect(recentProjectPaths(["c:/dev/duckweed", ...previous])).toEqual(["c:/dev/duckweed", "D:\\docs"]);
    expect(previous[0]).toBe("C:\\Dev\\Duckweed\\");
  });

  test("preserves distinct Unix directories, spaces and drive roots", () => {
    expect(recentProjectPaths(["/Home", "/home", "/", "/Home/", "D:\\", "d:/", "/dir "]))
      .toEqual(["/Home", "/home", "/", "D:\\", "/dir "]);
  });

  test("retains every distinct project in order beyond a thousand folders", () => {
    const paths = Array.from({ length: 2048 }, (_, index) => "/projects/" + index);
    const recent = recentProjectPaths([paths[0], paths[0], ...paths, paths[2000]]);
    expect(recent).toEqual(paths);
    expect(rankProjects(recent, "2047")).toEqual(["/projects/2047"]);
  });

  test("reuses the palette across large histories without changing existing colors", () => {
    const paths = Array.from({ length: 2048 }, (_, index) => "/projects/" + index);
    const saved = { "/projects/1000": "pink" };
    const colors = assignProjectColors([], saved, paths);
    expect(Object.keys(colors)).toHaveLength(paths.length);
    expect(new Set(Object.values(colors)).size).toBe(TAB_COLORS.length);
    expect(colors["/projects/1000"]).toBe("pink");
    expect(saved).toEqual({ "/projects/1000": "pink" });
    expect(assignProjectColors([], colors, paths.reverse())).toBe(colors);
  });

  test("spreads repeated colors across the palette, most recent projects first", () => {
    const saved = { "/a": "moss", "/b": "moss", "/c": "pink", "/d": "moss" };
    const released = releaseRepeatedColors(saved);
    expect(released).toEqual({ "/a": "moss", "/c": "pink" });
    const paths = Array.from({ length: TAB_COLORS.length - 2 }, (_, index) => "/projects/" + index);
    const colors = assignProjectColors([], released, ["/b", "/d", ...paths]);
    expect(colors).toMatchObject(released);
    const recent = ["/a", "/b", "/c", "/d", ...paths.slice(0, -2)].map(path => colors[path]);
    expect(new Set(recent).size).toBe(TAB_COLORS.length);
  });

  test("pins remain searchable without evicting the last recent folder", () => {
    const recent = Array.from({ length: 1500 }, (_, index) => "/projects/" + index);
    const paths = uniqueProjectPaths(["D:/Pinned", ...recent, "d:/pinned/", "/other/open"]);
    expect(paths).toEqual(["D:/Pinned", ...recent, "/other/open"]);
    expect(rankProjects(paths, "1499")).toEqual(["/projects/1499"]);
    expect(rankProjects(paths, "open")).toEqual(["/other/open"]);
  });

  test("labels roots and repeated project names with their parent directory", () => {
    expect(projectLabels("C:\\")).toEqual({ name: "C:\\", parent: "" });
    expect(projectLabels("/")).toEqual({ name: "/", parent: "" });
    expect(projectLabels("/app/")).toEqual({ name: "app", parent: "/" });
    expect(projectLabels("D:/app")).toEqual({ name: "app", parent: "D:/" });
    expect(projectLabels("D:\\repos\\app\\")).toEqual({ name: "app", parent: "D:\\repos" });
    expect(projectLabels("\\\\server\\share\\app")).toEqual({ name: "app", parent: "\\\\server\\share" });
  });

  test("matches partial names and multiple words anywhere in the path", () => {
    const paths = ["D:\\work\\a folder\\app", "D:/Work/test/app", "/tmp/app"];
    expect(rankProjects(paths, "  APP    work/  ")).toEqual(paths.slice(0, 2));
    expect(rankProjects(paths, "folder app")).toEqual(paths.slice(0, 1));
    expect(rankProjects(paths, "missing")).toEqual([]);
    expect(rankProjects(paths, "")).toEqual(paths);
  });
});
