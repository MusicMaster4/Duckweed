import { describe, expect, test } from "bun:test";

import { observeAnimationActivity } from "./animationActivity";

class FakePage extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";
  focused = false;
  hasFocus = () => this.focused;
  show(state: DocumentVisibilityState) {
    this.visibilityState = state;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

function observe(page: FakePage, requireFocus: boolean) {
  const target = new EventTarget();
  const seen: boolean[] = [];
  const stop = observeAnimationActivity((active) => seen.push(active), {
    target,
    page,
    requireFocus,
  });
  return { target, seen, stop };
}

describe("animation activity", () => {
  test("a phone page that never gets focus still animates while visible", () => {
    const page = new FakePage();
    const { target, seen, stop } = observe(page, false);
    expect(seen).toEqual([true]);

    // Moving focus to the native message box must not freeze the art.
    target.dispatchEvent(new Event("blur"));
    expect(seen).toEqual([true]);

    page.show("hidden");
    page.show("visible");
    expect(seen).toEqual([true, false, true]);
    stop();
  });

  test("the desktop animates only while its window is focused", () => {
    const page = new FakePage();
    const { target, seen, stop } = observe(page, true);
    expect(seen).toEqual([false]);

    page.focused = true;
    target.dispatchEvent(new Event("focus"));
    page.focused = false;
    target.dispatchEvent(new Event("blur"));
    expect(seen).toEqual([false, true, false]);
    stop();
  });

  test("stops reporting after cleanup", () => {
    const page = new FakePage();
    const { target, seen, stop } = observe(page, true);
    stop();
    target.dispatchEvent(new Event("focus"));
    page.show("hidden");
    expect(seen).toEqual([false]);
  });
});
