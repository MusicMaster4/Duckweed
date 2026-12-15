import { describe, expect, test } from "bun:test";

import {
  cleanThreadTitle, isExactThreadTitle, threadTitleRequest, THREAD_TITLE_EFFORT, THREAD_TITLE_MODEL,
} from "./threadNaming";

describe("threadTitleRequest", () => {
  test("wraps the prompt so it is named instead of obeyed", () => {
    const request = threadTitleRequest("  fix the login crash  ")!;
    expect(request.user).toBe("<request>\nfix the login crash\n</request>");
    expect(request.model).toBe(THREAD_TITLE_MODEL);
    expect(request.effort).toBe(THREAD_TITLE_EFFORT);
    expect(request.system).toContain("name only");
  });

  test("requests an English title even for a non-English prompt", () => {
    const request = threadTitleRequest("Corrija o erro de login")!;
    expect(request.system).toContain("in English, regardless of the request language");
  });

  test("has nothing to name for empty prompts and bare slash commands", () => {
    expect(threadTitleRequest("")).toBeNull();
    expect(threadTitleRequest("  \n ")).toBeNull();
    expect(threadTitleRequest("/review")).toBeNull();
    expect(threadTitleRequest("<|speaker:0|> ")).toBeNull();
    expect(threadTitleRequest("/review the open PR")).not.toBeNull();
  });

  test("drops dictation markers and keeps both ends of a long prompt", () => {
    expect(threadTitleRequest("<|speaker:0|> add dark mode")!.user).toContain("\nadd dark mode\n");
    const long = "start " + "x".repeat(5000) + " the actual question";
    const { user } = threadTitleRequest(long)!;
    expect(user.length).toBeLessThan(2000);
    expect(user).toContain("start ");
    expect(user).toContain("[...]");
    expect(user).toContain("the actual question");
  });
});

describe("cleanThreadTitle", () => {
  test("passes a plain name through", () => {
    expect(cleanThreadTitle("Fix empty password crash")).toBe("Fix empty password crash");
    expect(cleanThreadTitle("Explain inbox review timer\n")).toBe("Explain inbox review timer");
    expect(cleanThreadTitle("Traducir README al español")).toBe("Traducir README al español");
  });

  test("strips wrappers, prefixes and trailing punctuation", () => {
    expect(cleanThreadTitle("\"Add dark mode\"")).toBe("Add dark mode");
    expect(cleanThreadTitle("**Add dark mode**")).toBe("Add dark mode");
    expect(cleanThreadTitle("# Add dark mode")).toBe("Add dark mode");
    expect(cleanThreadTitle("- Add dark mode.")).toBe("Add dark mode");
    expect(cleanThreadTitle("Title: Add dark mode")).toBe("Add dark mode");
    expect(cleanThreadTitle("Thread name: “Add dark mode”")).toBe("Add dark mode");
    expect(cleanThreadTitle("Título: Adicionar modo escuro!")).toBe("Adicionar modo escuro");
    expect(cleanThreadTitle("<title>Add dark mode</title>")).toBe("Add dark mode");
    expect(cleanThreadTitle("Add dark mode \u{1F319}")).toBe("Add dark mode");
  });

  test("keeps only the first line", () => {
    expect(cleanThreadTitle("\n\nAdd dark mode\n\nI chose this name because it is short.")).toBe("Add dark mode");
  });

  test("never lets an em dash through", () => {
    expect(cleanThreadTitle("Sidebar — resize handle")).toBe("Sidebar - resize handle");
  });

  test("rejects answers that are not names", () => {
    expect(cleanThreadTitle("")).toBeNull();
    expect(cleanThreadTitle("   \n ")).toBeNull();
    expect(cleanThreadTitle("...")).toBeNull();
    expect(cleanThreadTitle("\"\"")).toBeNull();
    expect(cleanThreadTitle(
      "I'm sorry, but I can't help with naming this conversation because the request is unclear to me.",
    )).toBeNull();
  });

  test("shortens an overlong name at a word without a dangling connector", () => {
    const title = cleanThreadTitle("Corrigir o comportamento da barra lateral quando trocamos de thread rapidamente")!;
    expect(title.length).toBeLessThanOrEqual(60);
    expect(title).toBe("Corrigir o comportamento da barra lateral quando trocamos");
    expect(cleanThreadTitle("Relatório comparativo dos custos mensais de tokens de cada um dos modelos"))
      .toBe("Relatório comparativo dos custos mensais de tokens de cada");
  });
});

describe("isExactThreadTitle", () => {
  test("accepts only a name that needs no repair", () => {
    expect(isExactThreadTitle("Add dark mode")).toBe(true);
    expect(isExactThreadTitle("Add dark mode\n")).toBe(true);
    expect(isExactThreadTitle("\"Add dark mode\"")).toBe(false);
    expect(isExactThreadTitle("Add dark mode.")).toBe(false);
    expect(isExactThreadTitle("Greeting")).toBe(false);
    expect(isExactThreadTitle("Cut titles at word boundaries and add tests")).toBe(false);
  });
});
