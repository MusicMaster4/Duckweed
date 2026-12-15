import { expect, test } from "bun:test";
import { nextMobilePinned } from "./mobileScroll";

const metrics = (scrollTop: number, scrollHeight = 5_000, clientHeight = 800) =>
  ({ scrollTop, scrollHeight, clientHeight });

test("content growth after a programmatic scroll keeps the transcript pinned", () => {
  // Scrolled to the old bottom, then late-rendered items added 1,500px.
  expect(nextMobilePinned(true, metrics(2_700, 5_000), 2_700, false)).toBe(true);
});

test("layout shifts that move the view up without user input stay pinned", () => {
  expect(nextMobilePinned(true, metrics(2_600, 5_000), 2_700, false)).toBe(true);
});

test("a user scroll upward leaves the bottom", () => {
  expect(nextMobilePinned(true, metrics(3_000), 4_200, true)).toBe(false);
});

test("returning near the bottom follows again", () => {
  expect(nextMobilePinned(false, metrics(4_160), 3_000, true)).toBe(true);
  expect(nextMobilePinned(false, metrics(4_160), 3_000, false)).toBe(true);
});

test("an unpinned reader stays where they are while content arrives", () => {
  expect(nextMobilePinned(false, metrics(1_000, 9_000), 1_000, false)).toBe(false);
  expect(nextMobilePinned(false, metrics(1_400, 9_000), 1_000, true)).toBe(false);
});
