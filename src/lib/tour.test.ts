import { describe, expect, test } from "bun:test";
import {
  TOUR_STEPS,
  adjacentStep,
  hasPreviousStep,
  highlightRect,
  isFinalStep,
  isRectVisible,
  placePopover,
  placementOrder,
  sameLayout,
  sameRect,
  skipMissingStep,
  spaceAround,
  targetWaitMs,
  tourProgress,
  visiblePart,
  type PopoverLayout,
  type Rect,
  type Size,
} from "./tour";

const big: Size = { width: 1400, height: 900 };
const small: Size = { width: 620, height: 420 };
const pop: Size = { width: 300, height: 160 };

/** The popover box must sit fully inside the window, margin included. */
function expectInside(layout: PopoverLayout, popover: Size, viewport: Size, margin = 8) {
  expect(layout.left).toBeGreaterThanOrEqual(margin);
  expect(layout.top).toBeGreaterThanOrEqual(margin);
  expect(layout.left + popover.width).toBeLessThanOrEqual(viewport.width - margin);
  expect(layout.top + popover.height).toBeLessThanOrEqual(viewport.height - margin);
}

function overlaps(a: Rect, b: Rect) {
  return a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;
}

describe("step definitions", () => {
  test("ids are unique and every step has copy", () => {
    const ids = TOUR_STEPS.map(step => step.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(TOUR_STEPS.length).toBeGreaterThanOrEqual(6);
    expect(TOUR_STEPS.length).toBeLessThanOrEqual(9);
    for (const step of TOUR_STEPS) {
      expect(step.title.length).toBeGreaterThan(0);
      expect(step.title.split(" ").length).toBeLessThanOrEqual(5);
      expect(step.body.length).toBeLessThan(160);
      expect(step.target.length).toBeGreaterThan(0);
    }
  });

  test("copy avoids long dashes", () => {
    const dash = String.fromCharCode(0x2014);
    for (const step of TOUR_STEPS) {
      expect(step.title).not.toContain(dash);
      expect(step.body).not.toContain(dash);
    }
  });

  test("covers threads, projects, panels and the palette", () => {
    const ids = TOUR_STEPS.map(step => step.id);
    for (const id of ["new-thread", "open-project", "sidebar", "tools", "workspace", "palette", "settings"]) {
      expect(ids).toContain(id);
    }
  });
});

describe("placePopover", () => {
  test("uses the preferred side when it has room", () => {
    const target = { left: 20, top: 60, width: 200, height: 30 };
    const layout = placePopover(target, pop, big, "right");
    expect(layout.placement).toBe("right");
    expect(layout.left).toBe(20 + 200 + 10);
    expectInside(layout, pop, big);
  });

  test("bottom placement centers on the target and points the arrow at it", () => {
    const target = { left: 600, top: 100, width: 100, height: 30 };
    const layout = placePopover(target, pop, big, "bottom");
    expect(layout.placement).toBe("bottom");
    expect(layout.top).toBe(140);
    expect(layout.left).toBe(500);
    expect(layout.arrow).toBe(150);
  });

  test("flips to the opposite side when the preferred one is too tight", () => {
    // A button in the far right of the title bar, preferring the top.
    const target = { left: 1300, top: 8, width: 32, height: 32 };
    const layout = placePopover(target, pop, big, "top");
    expect(layout.placement).toBe("bottom");
    expectInside(layout, pop, big);
  });

  test("clamps along the cross axis and keeps the arrow on the target", () => {
    const target = { left: 1340, top: 8, width: 32, height: 32 };
    const layout = placePopover(target, pop, big, "bottom");
    expect(layout.left).toBe(big.width - 8 - pop.width);
    // The arrow slides along to stay under the target's center.
    expect(layout.left + (layout.arrow ?? 0)).toBe(1356);
    expectInside(layout, pop, big);
  });

  test("the arrow stays off the rounded corners", () => {
    const target = { left: 1392, top: 8, width: 8, height: 32 };
    const layout = placePopover(target, pop, big, "bottom");
    expect(layout.arrow).toBe(pop.width - 16);
  });

  test("falls back to a cross side when neither preferred nor opposite fit", () => {
    // Full-height sidebar: no room above or below, plenty to the right.
    const target = { left: 0, top: 48, width: 246, height: 372 };
    const layout = placePopover(target, pop, small, "bottom");
    expect(layout.placement).toBe("right");
    expectInside(layout, pop, small);
  });

  test("overlaps the target when nothing fits beside it", () => {
    const target = { left: 0, top: 0, width: 620, height: 420 };
    const layout = placePopover(target, pop, small, "left");
    expect(layout.placement).toBe("center");
    expect(layout.arrow).toBeNull();
    expectInside(layout, pop, small);
  });

  test("center placement sits in the upper part of a tall target", () => {
    const workspace = { left: 246, top: 48, width: 1154, height: 828 };
    const layout = placePopover(workspace, pop, big, "center");
    expect(layout.placement).toBe("center");
    expect(layout.left).toBe(Math.round(246 + 1154 / 2 - 150));
    // Dead center would cover the empty state the step is describing.
    expect(layout.top).toBe(48 + 24);
  });

  test("center placement stays centered on a short target", () => {
    const strip = { left: 246, top: 48, width: 1154, height: 300 };
    const layout = placePopover(strip, pop, big, "center");
    expect(layout.top).toBe(Math.round(48 + 300 / 2 - pop.height / 2));
  });

  test("never covers a small target at the minimum window size", () => {
    const targets: Array<[Rect, "top" | "bottom" | "left" | "right"]> = [
      [{ left: 10, top: 56, width: 180, height: 30 }, "right"], // New thread
      [{ left: 10, top: 130, width: 226, height: 28 }, "right"], // Filters
      [{ left: 560, top: 8, width: 32, height: 32 }, "bottom"], // Settings
      [{ left: 200, top: 390, width: 28, height: 24 }, "right"], // Palette, bottom of sidebar
      [{ left: 254, top: 330, width: 358, height: 80 }, "top"], // Composer
    ];
    for (const [target, preferred] of targets) {
      const layout = placePopover(target, pop, small, preferred);
      expectInside(layout, pop, small);
      const ring = highlightRect(target, small);
      expect(overlaps({ ...layout, ...pop }, ring)).toBe(false);
    }
  });

  test("a popover larger than the window pins to the top left margin", () => {
    const huge = { width: 700, height: 500 };
    const layout = placePopover({ left: 100, top: 100, width: 20, height: 20 }, huge, small, "right");
    expect(layout.left).toBe(8);
    expect(layout.top).toBe(8);
  });

  test("a target partly scrolled off screen is pointed at where it shows", () => {
    const target = { left: 20, top: -100, width: 200, height: 160 };
    const layout = placePopover(target, pop, big, "right");
    expect(layout.placement).toBe("right");
    // Visible part runs from 0 to 60, so the popover centers near 30 and clamps.
    expect(layout.top).toBe(8);
    expect(layout.arrow).toBe(22);
  });
});

describe("placement helpers", () => {
  test("spaceAround measures each side after the margin", () => {
    expect(spaceAround({ left: 100, top: 50, width: 200, height: 100 }, big, 8)).toEqual({
      top: 42, bottom: 742, left: 92, right: 1092,
    });
  });

  test("placementOrder tries preferred, opposite, then the roomier cross side", () => {
    const space = { top: 10, bottom: 20, left: 500, right: 30 };
    expect(placementOrder("top", space)).toEqual(["top", "bottom", "left", "right"]);
    expect(placementOrder("right", space)).toEqual(["right", "left", "bottom", "top"]);
    expect(placementOrder("center", space)[0]).toBe("left");
  });

  test("visiblePart and isRectVisible", () => {
    expect(visiblePart({ left: -10, top: 10, width: 30, height: 30 }, small)).toEqual({ left: 0, top: 10, width: 20, height: 30 });
    expect(visiblePart({ left: 700, top: 10, width: 30, height: 30 }, small)).toBeNull();
    expect(isRectVisible({ left: 10, top: 10, width: 0, height: 30 }, small)).toBe(false);
    expect(isRectVisible({ left: 10, top: 10, width: 10, height: 30 }, small)).toBe(true);
  });

  test("highlightRect pads the target and stays inside the window", () => {
    expect(highlightRect({ left: 100, top: 100, width: 50, height: 20 }, big)).toEqual({ left: 96, top: 96, width: 58, height: 28 });
    const sidebar = highlightRect({ left: 0, top: 48, width: 246, height: 852 }, big);
    expect(sidebar.left).toBe(2);
    expect(sidebar.top + sidebar.height).toBe(big.height - 2);
  });

  test("sameRect and sameLayout ignore sub-pixel jitter", () => {
    expect(sameRect({ left: 1.2, top: 2, width: 3, height: 4 }, { left: 1.4, top: 2, width: 3, height: 4 })).toBe(true);
    expect(sameRect({ left: 1, top: 2, width: 3, height: 4 }, { left: 2, top: 2, width: 3, height: 4 })).toBe(false);
    expect(sameRect(null, null)).toBe(true);
    const a: PopoverLayout = { left: 1, top: 2, placement: "top", arrow: 4 };
    expect(sameLayout(a, { ...a })).toBe(true);
    expect(sameLayout(a, { ...a, arrow: null })).toBe(false);
  });
});

describe("step resolution", () => {
  test("progress counts only steps that can show, plus the current one", () => {
    expect(tourProgress([true, true, true, true], 1)).toEqual({ position: 2, total: 4 });
    expect(tourProgress([true, false, true, true], 2)).toEqual({ position: 2, total: 3 });
    expect(tourProgress([true, false, false, true], 1)).toEqual({ position: 2, total: 3 });
  });

  test("Back is available only when an earlier step can show", () => {
    expect(hasPreviousStep([true, true], 0)).toBe(false);
    expect(hasPreviousStep([false, true], 1)).toBe(false);
    expect(hasPreviousStep([true, false, true], 2)).toBe(true);
  });

  test("the last showable step reads Done", () => {
    expect(isFinalStep([true, true, false], 1)).toBe(true);
    expect(isFinalStep([true, true, true], 1)).toBe(false);
    expect(isFinalStep([true, true, true], 2)).toBe(true);
  });

  test("Next and Back jump over steps that cannot show", () => {
    expect(adjacentStep([true, false, false, true], 0, 1)).toBe(3);
    expect(adjacentStep([true, false, false, true], 3, -1)).toBe(0);
    expect(adjacentStep([true, true, false], 1, 1)).toBeNull();
    expect(adjacentStep([false, true], 1, -1)).toBeNull();
  });

  test("a missing step keeps moving the way the user was going", () => {
    expect(skipMissingStep(5, 2, 1)).toEqual({ index: 3, direction: 1 });
    expect(skipMissingStep(5, 2, -1)).toEqual({ index: 1, direction: -1 });
  });

  test("walking back past the first step turns around", () => {
    expect(skipMissingStep(5, 0, -1)).toEqual({ index: 1, direction: 1 });
  });

  test("walking forward past the last step ends the tour", () => {
    expect(skipMissingStep(5, 4, 1)).toBe("end");
    expect(skipMissingStep(1, 0, -1)).toBe("end");
  });

  test("skipping always terminates", () => {
    // Even if every step is missing, repeated skips reach the end.
    let state: ReturnType<typeof skipMissingStep> = { index: 3, direction: -1 };
    let guard = 0;
    while (state !== "end" && guard < 100) {
      state = skipMissingStep(TOUR_STEPS.length, state.index, state.direction);
      guard += 1;
    }
    expect(state).toBe("end");
    expect(guard).toBeLessThan(2 * TOUR_STEPS.length);
  });

  test("steps that reveal a surface wait longer once they asked for it", () => {
    const tools = TOUR_STEPS.find(step => step.id === "tools")!;
    const workspace = TOUR_STEPS.find(step => step.id === "workspace")!;
    expect(targetWaitMs(tools, true)).toBeGreaterThan(targetWaitMs(tools, false));
    expect(targetWaitMs(workspace, true)).toBe(targetWaitMs(workspace, false));
  });
});
