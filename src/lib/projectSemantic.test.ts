import { describe, expect, test } from "bun:test";
import type { ProjectEntry } from "./projectCatalog";
import { blendProjectMatches, createSemanticSession, isEmbedded, projectScores } from "./projectSemantic";
import { projectKey } from "./threads";

function vector(index = 0) {
  const result = Array<number>(1024).fill(0);
  result[index] = 1;
  return result;
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

describe("project semantic index", () => {
  test("embeds only descriptions in consecutive batches and reuses saved vectors", async () => {
    const entries = new Map<string, ProjectEntry>();
    for (let i = 0; i < 19; ++i) entries.set("/secret/" + i, { description: "project " + i });
    entries.set("/empty", {});
    entries.set("/whitespace", { description: "  " });
    entries.set("/secret/0", { description: "project 0", embedding: new Float32Array(vector()), embeddingVersion: "old" });
    const batches: string[][] = [];
    const session = createSemanticSession(async texts => {
      batches.push(texts);
      return texts.map(text => vector(Number(text.split(" ")[1])));
    }, (key, entry) => {
      entries.set(key, entry);
      session.update(entries);
    });
    session.update(entries);
    session.update(entries);
    await tick();
    expect(batches.map(batch => batch.length)).toEqual([8, 8, 3]);
    expect(batches.flat()).toEqual(Array.from({ length: 19 }, (_, i) => "project " + i));
    expect(isEmbedded(entries.get("/secret/0")!)).toBe(true);
    const scores = projectScores(entries, new Float32Array(vector(16)));
    expect(scores.size).toBe(19);
    expect(scores.get("/secret/16")).toBe(1);
    expect(scores.get("/secret/17")).toBe(0);
    const nextSession = createSemanticSession(async texts => { batches.push(texts); return []; }, () => {});
    nextSession.update(entries);
    await tick();
    expect(batches.length).toBe(3);
  });

  test("only saves current descriptions with current metadata", async () => {
    let complete!: (vectors: number[][]) => void;
    const saved = new Map<string, ProjectEntry>();
    const requests: string[][] = [];
    const session = createSemanticSession(texts => {
      requests.push(texts);
      return new Promise(resolve => { complete = resolve; });
    }, (key, entry) => saved.set(key, entry));
    session.update(new Map([
      ["changed", { description: "old" }], ["removed", { description: "deleted" }], ["same", { description: "current" }],
    ]));
    await tick();
    session.update(new Map([
      ["changed", { description: "new" }], ["same", { description: "current", fileCount: 7 }],
    ]));
    complete([vector(), vector(), vector()]);
    await tick();
    expect([...saved.keys()]).toEqual(["same"]);
    expect(saved.get("same")?.fileCount).toBe(7);
    expect(requests).toEqual([["old", "deleted", "current"], ["new"]]);
    complete([vector(2)]);
    await tick();
    expect(saved.get("changed")?.description).toBe("new");
    expect(saved.get("changed")?.embedding?.[2]).toBe(1);
  });

  test("cancels queued work on teardown and ignores outstanding responses", async () => {
    let requests = 0;
    let saves = 0;
    const session = createSemanticSession(async texts => {
      requests++;
      return texts.map(() => vector());
    }, () => { saves++; });
    const entries = new Map(Array.from({ length: 20 }, (_, i) => [String(i), { description: "text" }]));
    session.update(entries);
    await Promise.resolve();
    session.stop();
    session.update(entries);
    expect(await session.query("music")).toBeUndefined();
    await tick();
    expect(requests).toBe(1);
    expect(saves).toBe(0);
    const remounted = createSemanticSession(async () => { requests++; return []; }, () => {});
    remounted.update(entries);
    remounted.stop();
    await tick();
    expect(requests).toBe(1);
  });

  test("fails to local matching without looping until the next session", async () => {
    let requests = 0;
    const session = createSemanticSession(async () => {
      requests++;
      throw new Error("offline");
    }, () => {});
    const entries = new Map([["p", { description: "text" }]]);
    session.update(entries);
    await tick();
    session.update(entries);
    expect(await session.query("music")).toBeUndefined();
    expect(requests).toBe(1);
    const renewed = createSemanticSession(async () => [vector()], () => {});
    expect((await renewed.query("music"))?.[0]).toBe(1);
  });

  test("fits UTF-8 input to the native limit", async () => {
    let sent = "";
    const session = createSemanticSession(async ([text]) => {
      sent = text;
      return [vector()];
    }, () => {});
    session.update(new Map([["p", { description: "検索".repeat(6000) }]]));
    await tick();
    expect(new TextEncoder().encode(sent).length).toBe(16383);
    expect(sent.endsWith("検")).toBe(true);
  });

  test("keeps paths local and bounds and deduplicates queries, including concurrent searches", async () => {
    const requests: string[] = [];
    const session = createSemanticSession(async ([text]) => {
      requests.push(text);
      return [vector()];
    }, () => {});
    for (const text of [" ", "C:\\private", "/home/private", "d:folder", "a".repeat(1025)]) {
      expect(await session.query(text)).toBeUndefined();
    }
    await Promise.all([session.query(" voz   e música "), session.query("voz e música")]);
    expect(requests.length).toBe(1);
    expect(requests[0]).toEndWith("\nQuery: voz e música");
    for (let i = 0; i < 32; ++i) await session.query("query " + i);
    await session.query("voz e música");
    expect(requests.length).toBe(34);
  });
});

describe("blended project results", () => {
  const paths = ["D:/music", "D:/Pond", "/tmp/one", "/tmp/two", "/tmp/three", "/tmp/four", "d:/POND/"];
  const scores = new Map(paths.slice(0, 6).map((path, i) =>
    [projectKey(path), [0.05, 0.84, 0.51, 0.72, 0.15, NaN][i]] as const));

  test("preserves local ordering followed by relevant new projects by similarity", () => {
    expect(blendProjectMatches(paths, "music", paths.slice(0, 2), scores))
      .toEqual(["D:/music", "D:/Pond", "/tmp/two", "/tmp/one"]);
    expect(blendProjectMatches(paths, "音楽", [], scores)).toEqual(["D:/Pond", "/tmp/two", "/tmp/one"]);
  });

  test("ignores scores on path searches, empty queries and removed projects", () => {
    expect(blendProjectMatches(paths, "d:/", paths.slice(0, 2), scores)).toEqual(paths.slice(0, 2));
    expect(blendProjectMatches(paths, " ", [], scores)).toEqual(paths.slice(0, 6));
    expect(blendProjectMatches(paths.slice(0, 1), "music", [], scores)).toEqual([]);
  });
});
