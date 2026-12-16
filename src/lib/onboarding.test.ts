import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { DURABLE_KEYS } from "./durableStorage";
import {
  ONBOARDING_KEY,
  parseOnboarding,
  readOnboarding,
  saveOnboarding,
} from "./onboarding";

const values = new Map<string, string>();
const stub = {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, raw: string) => void values.set(key, raw),
  removeItem: (key: string) => void values.delete(key),
};
let original: PropertyDescriptor | undefined;

beforeEach(() => {
  values.clear();
  original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  if (!globalThis.window?.localStorage) {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: stub });
  } else {
    globalThis.window.localStorage.removeItem(ONBOARDING_KEY);
  }
});

afterEach(() => {
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});

describe("onboarding state", () => {
  test("a first run has nothing done", () => {
    expect(readOnboarding()).toEqual({ panels: false, tour: false });
  });

  test("saved state reads back", () => {
    saveOnboarding({ panels: true, tour: false });
    expect(readOnboarding()).toEqual({ panels: true, tour: false });
    saveOnboarding({ panels: true, tour: true });
    expect(readOnboarding()).toEqual({ panels: true, tour: true });
  });

  test("corrupt or unexpected values count as not done", () => {
    expect(parseOnboarding("{not json")).toEqual({ panels: false, tour: false });
    expect(parseOnboarding("null")).toEqual({ panels: false, tour: false });
    expect(parseOnboarding("[true, true]")).toEqual({ panels: false, tour: false });
    expect(parseOnboarding('{"panels":"yes","tour":1}')).toEqual({ panels: false, tour: false });
    expect(parseOnboarding('{"panels":true}')).toEqual({ panels: true, tour: false });
  });

  test("survives updates through the durable key list", () => {
    expect(DURABLE_KEYS as readonly string[]).toContain(ONBOARDING_KEY);
  });
});
