import { describe, expect, test } from "bun:test";
import { rankProjects, type ProjectSearchEntry } from "./projectSearch";
import { projectKey } from "./threads";

const paths = ["D:/Dev/Pond", "D:/Work/Reeds", "/work/ledger", "/tools/telemetry"];
const entries = new Map<string, ProjectSearchEntry>([
  [projectKey(paths[0]), {
    description: "A desktop tool for tracking expenses and budgets.",
    keywords: ["personal finance", "finanças pessoais", "家計簿アプリ"],
    languages: [{ name: "TypeScript", count: 36 }],
  }],
  [projectKey(paths[1]), { description: "Converte imagens e grava a tela." }],
  [projectKey(paths[2]), { description: "A CLI to export and search invoices.", keywords: ["expense tracker"] }],
  [projectKey(paths[3]), { description: "Monitor deployments. Includes a drag and drop dashboard." }],
]);

describe("offline project search", () => {
  test("a filtered README keeps the folder searchable until the first agent description", () => {
    const project = new Map([[projectKey(paths[0]), { readme: "Local music player" }]]);
    expect(rankProjects(paths, "música", project)).toEqual([paths[0]]);
  });

  test("empty queries preserve pins, deduplicate Windows aliases and include older entries", () => {
    const folders = Array.from({ length: 301 }, (_, i) => "/demo/" + i);
    expect(rankProjects([paths[0], "d:/DEV/pond/", ...folders], "  ", entries)).toEqual([paths[0], ...folders]);
    expect(rankProjects(folders, "300", entries)).toEqual(["/demo/300"]);
  });

  test("literal names and path fragments work before indexing and outrank descriptions", () => {
    const folders = [...paths, "/work/expense-tracker", "/work/expense"];
    expect(rankProjects(folders, "expense", entries).slice(0, 2)).toEqual(["/work/expense", "/work/expense-tracker"]);
    expect(rankProjects(paths, "reED work\\", entries)).toEqual([paths[1]]);
    expect(rankProjects(["/work/Café", "/work/cafe"], "CAFE", new Map())).toEqual(["/work/Café", "/work/cafe"]);
    expect(rankProjects(paths, "d:/dev/", entries)).toEqual([paths[0]]);
  });

  test("ranks matches for all concepts before partial matches and ignores generic wording", () => {
    expect(rankProjects(paths, "o projeto que faz controle dos gastos e orçamento", entries))
      .toEqual([paths[0], paths[2]]);
    expect(rankProjects(paths, "gastos y presupuesto", entries)).toEqual([paths[0]]);
    expect(rankProjects(paths, "search invoices", entries)).toEqual([paths[2]]);
    expect(rankProjects(paths, "monitor de gastos", entries)).not.toContain(paths[3]);
    expect(rankProjects(paths, "record screen", entries)).toEqual([paths[1]]);
    expect(rankProjects(paths, "app para convertir imágenes", entries)).toEqual([paths[1]]);
    expect(rankProjects(paths, "gráficos de satélite", entries)).toEqual([]);
  });

  test("matches path terms, languages, keywords and accents in one query", () => {
    expect(rankProjects(paths, "pond typescript", entries)).toEqual([paths[0]]);
    expect(rankProjects(paths, "financas pessoais", entries)).toEqual([paths[0]]);
    expect(rankProjects(paths, "家計簿", entries)).toEqual([paths[0]]);
    expect(rankProjects(paths, "dashb", entries)).toEqual([paths[3]]);
    expect(rankProjects(paths, "project", entries)).toEqual([]);
  });

  test("a refreshed description or new keywords invalidate prior matches", () => {
    const changed = { description: "Invoice search", keywords: ["analytics"] };
    const data = new Map([[projectKey(paths[1]), changed]]);
    expect(rankProjects(paths, "analytics", data)).toEqual([paths[1]]);
    changed.description = "Browser extension";
    changed.keywords[0] = "privacy";
    expect(rankProjects(paths, "analytics", data)).toEqual([]);
    expect(rankProjects(paths, "invoice", data)).toEqual([]);
    expect(rankProjects(paths, "extensão do navegador", data)).toEqual([paths[1]]);
  });
});

test("a project alias and the original folder are both searchable", () => {
  const names = new Map([["/code/a1", { name: "Lunar Studio" }]]);
  for (const query of ["lunar", "studio lunar", "a1", "/code/a1"]) {
    expect(rankProjects(["/code/a1", "/work/b2"], query, new Map(), names)).toEqual(["/code/a1"]);
  }
});
