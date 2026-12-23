/**
 * Decides when frame-by-frame art may repaint.
 *
 * On the desktop, art stops while the window is in the background, because a
 * window that is visible behind another one still paints at full cost. Focus is
 * the only signal for that.
 *
 * The phone companion hosts the same components in an Android WebView, where
 * `document.hasFocus()` follows Android view focus. The native message box or
 * nothing at all holds it, so the page is on screen yet never focused, and a
 * focus gate would leave the art frozen on one frame. Only visibility counts
 * there.
 */
let focusRequired = true;

/** Call once at startup from a host whose page is watched without focus. */
export function animateWithoutFocus(): void {
  focusRequired = false;
}

interface ActivityDocument extends EventTarget {
  readonly visibilityState: DocumentVisibilityState;
  hasFocus: () => boolean;
}

/**
 * Report whether art may run, now and on every change. Returns the cleanup.
 * `active` can repeat, so callers must tolerate the same value twice.
 */
export function observeAnimationActivity(
  onChange: (active: boolean) => void,
  {
    target = window,
    page = document,
    requireFocus = focusRequired,
  }: { target?: EventTarget; page?: ActivityDocument; requireFocus?: boolean } = {},
): () => void {
  const sync = () =>
    onChange(page.visibilityState === "visible" && (!requireFocus || page.hasFocus()));
  const pause = () => onChange(false);

  page.addEventListener("visibilitychange", sync);
  if (requireFocus) {
    target.addEventListener("focus", sync);
    target.addEventListener("blur", pause);
  }
  sync();

  return () => {
    page.removeEventListener("visibilitychange", sync);
    target.removeEventListener("focus", sync);
    target.removeEventListener("blur", pause);
  };
}
