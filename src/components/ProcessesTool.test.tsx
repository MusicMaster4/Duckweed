import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ProcessCard, filterProcessGroups, groupProcesses, type ProcessJob } from "./ProcessesTool";
import type { AppPort, AppProcess } from "../lib/ipc";

const process = (pid: number, command: string, parent = 0): AppProcess => ({
  pid,
  parent,
  name: "node.exe",
  command,
  started_at: 30_000,
  owner_id: "one",
  owner_kind: "agent",
  owner_started_at: 0,
  depth: parent ? 1 : 0,
});

const port = (pid: number, port: number, shared = false): AppPort => ({
  pid,
  port,
  address: "127.0.0.1",
  process: "node.exe",
  owner_id: "one",
  owner_kind: "agent",
  forward: shared ? {
    id: String(pid),
    target_pid: pid,
    target_port: port,
    url: "https://preview.example.com",
  } : null,
});

const groups = groupProcesses(
  [
    process(10, "npm run dev"),
    process(11, "vite --host", 10),
    process(12, "esbuild", 10),
    process(13, "npm test"),
    process(14, "mcp helper"),
    process(15, "mcp public"),
  ],
  [port(11, 5173), port(15, 9000, true), port(20, 5000)],
  new Map([["one", "Checkout"]]),
);

function card(job: ProcessJob, query = "", stalled = false) {
  return renderToStaticMarkup(
    <ProcessCard
      job={job}
      stalled={stalled}
      scannedAt={100_000}
      query={query}
      threadOwners={["one"]}
      projectListeners={job.ports}
      busy={null}
      run={async () => {}}
      onError={() => {}}
    />,
  );
}

describe("process discovery", () => {
  test("search finds child commands, PIDs, ports and thread titles without orphaning children", () => {
    for (const term of ["  VitE ", "PID 11", "localhost:5173", "5173", "npm run dev"]) {
      const [group] = filterProcessGroups(groups, "All", term, false);
      expect(group.jobs.map((job) => job.pid)).toEqual([10]);
      expect(group.jobs[0].children.map((child) => child.pid)).toEqual([11, 12]);
    }
    expect(filterProcessGroups(groups, "All", "checkout", false)).toEqual(groups);
    expect(filterProcessGroups(groups, "All", "unrelated", true)).toEqual([]);
  });

  test("public links remain visible even when agent helpers are hidden", () => {
    const results = (filter: "All" | "Shared" | "Listening", query = "", helpers = false) =>
      filterProcessGroups(groups, filter, query, helpers).flatMap((group) => group.jobs.map((job) => job.pid));
    expect(results("All")).toEqual([20, 10, 13, 15]);
    expect(results("All", "", true)).toEqual([20, 10, 13, 14, 15]);
    expect(results("All", "mcp helper")).toEqual([14]);
    expect(results("Listening")).toEqual([20, 10, 15]);
    expect(results("Shared")).toEqual([15]);
    expect(results("Shared", "PREVIEW.EXAMPLE")).toEqual([15]);
    expect(results("Shared", "5173")).toEqual([]);
  });

  test("search reveals a matching child and its PID while normal rows stay compact", () => {
    const parent = groups[0].jobs.find((job) => job.pid === 10)!;
    const normal = card(parent);
    expect(normal).toContain("Copy command");
    expect(normal).toContain("Copy process ID 10");
    expect(normal).not.toContain("Child processes");
    expect(normal).not.toContain("Create public link");
    const match = card(parent, "vite");
    expect(match).toContain("vite --host");
    expect(match).toContain("Copy process ID 11");
    expect(match).toContain("is-match");
  });

  test("a stalled shell stays visible and can still be stopped", () => {
    const job = groups[0].jobs.find((job) => job.pid === 10)!;
    const html = card(job, "", true);
    expect(html).toContain(">Stalled<");
    expect(html).toContain(">Stop<");
    expect(card(job)).not.toContain(">Stalled<");
  });

  test("the thread itself is protected and a shared helper exposes revocation", () => {
    expect(card(groups[0].jobs.find((job) => job.self)!)).not.toContain(">Stop<");
    const helper = card(groups[0].jobs.find((job) => job.pid === 15)!);
    expect(helper).toContain("Stop sharing");
    expect(helper).toContain("Copy public address");
    expect(helper).not.toContain("Share publicly");
  });
});
