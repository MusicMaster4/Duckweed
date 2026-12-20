/** Decorative motion only. Session events and timers must keep running. */
export function observeForeground(update: (active: boolean) => void): () => void {
  const sync = () => update(!document.hidden && document.hasFocus());
  const pause = () => update(false);
  window.addEventListener("focus", sync);
  window.addEventListener("blur", pause);
  document.addEventListener("visibilitychange", sync);
  sync();
  return () => {
    window.removeEventListener("focus", sync);
    window.removeEventListener("blur", pause);
    document.removeEventListener("visibilitychange", sync);
  };
}
