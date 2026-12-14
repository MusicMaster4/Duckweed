import { describe, expect, test } from "bun:test";
import { readTabGroup } from "./tabGroups";
import type { TabGroup } from "./types";

const group: TabGroup = { id: "g", name: "Project", collapsed: false };
describe("legacy tab group recovery", () => {
  test("saved groups survive JSON and reject malformed or legacy data", () => {
    expect(readTabGroup(JSON.parse(JSON.stringify({ ...group, collapsed: true })))).toEqual({ ...group, collapsed: true });
    for (const invalid of [undefined, null, {}, "g", { id: 3, name: "Bad" }]) expect(readTabGroup(invalid)).toBeNull();
    expect(readTabGroup({ id: "g", name: " ", collapsed: "yes" })).toEqual({ ...group, name: "New group" });
  });
  test("group color survives persistence and rejects unknown colors", () => {
    expect(readTabGroup(JSON.parse(JSON.stringify({ ...group, color: "teal" })))?.color).toBe("teal");
    expect(readTabGroup({ ...group, color: "invalid" })?.color).toBeNull();
    expect(readTabGroup({ ...group, color: 42 })?.color).toBeNull();
  });
});
