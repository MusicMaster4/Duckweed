import { expect, test } from "bun:test";
import { mobileInputRoute, type MobileInput } from "./mobileInput";

const shell = { exited: false, agentUi: null };
const agent = { exited: false, agentUi: "claude" };
const prompt: MobileInput = { text: "check files", images: [], expectedMode: "conversation" };

test("mobile input follows the intended surface across startup and close", () => {
  expect(mobileInputRoute(prompt, null, false, true)).toBe("wait");
  expect(mobileInputRoute(prompt, null, false, false)).toBe("ignore");
  expect(mobileInputRoute(prompt, agent, false, true)).toBe("wait");
  expect(mobileInputRoute(prompt, agent, true, true)).toBe("agent");
  expect(mobileInputRoute(prompt, shell, false, true)).toBe("ignore");
  expect(mobileInputRoute({ ...prompt, expectedMode: "terminal" }, agent, true, true)).toBe("ignore");
  expect(mobileInputRoute({ ...prompt, expectedMode: "terminal" }, shell, false, true)).toBe("shell");
});

test("legacy paired devices still work and exited sessions reject stale commands", () => {
  const legacy = { text: "hello", images: [] };
  expect(mobileInputRoute(legacy, agent, true, true)).toBe("agent");
  expect(mobileInputRoute(legacy, shell, false, true)).toBe("shell");
  expect(mobileInputRoute(legacy, { ...agent, exited: true }, true, true)).toBe("ignore");
});

test("a new mobile conversation waits for a raw CLI and never types into a bare shell", () => {
  const cli = { ...shell, agent: "claude", busy: true };
  expect(mobileInputRoute(prompt, shell, false, true, true)).toBe("wait");
  expect(mobileInputRoute(prompt, { ...shell, busy: true }, false, true)).toBe("ignore");
  expect(mobileInputRoute(prompt, cli, false, true, true)).toBe("shell");
  expect(mobileInputRoute(prompt, { ...cli, busy: false }, false, true)).toBe("ignore");
});
