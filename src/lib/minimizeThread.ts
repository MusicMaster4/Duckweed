import { flushSync } from "react-dom";
import { setDepartureFrame } from "../hooks/useDepartureFrame";

function destination(termId: string, reply: boolean) {
  const button = !reply && document.querySelector<HTMLElement>('[data-thread-term="' + CSS.escape(termId) + '"]');
  const list = document.querySelector(".thread-list")?.getBoundingClientRect();
  const row = button && button.getBoundingClientRect();
  if (button && row && list && row.top >= list.top - 1 && row.bottom <= list.bottom + 1) return button;
  return document.querySelector<HTMLElement>('[data-thread-filter="Running"]')
    ?? document.querySelector<HTMLElement>('[aria-label="Thread sidebar"]');
}

// Sample just the geometry. Web Animations interpolates it at the display's
// refresh rate, applying one continuous timing curve to the entire trip.
function flightPath(dx: number, dy: number, lift: number, scale: number) {
  return Array.from({ length: 33 }, (_, index) => {
    const t = index / 32;
    const arc = 4 * t * (1 - t);
    const x = dx * (t - .08 * arc);
    const y = dy * t - lift * arc;
    const angle = 3 * arc;
    const size = 1 - (1 - scale) * t;
    return { transform: `translate3d(${x}px, ${y}px, 0) rotate(${angle}deg) scale(${size})` };
  });
}

const ease = "cubic-bezier(.56, 0, .32, 1)";
const height = 38;
const iconCenter = 21;

// The destination stays live beneath a single, untinted snapshot. The
// sidebar and title bar never leave their normal rendering layers.
async function releasePane(pane: HTMLElement, termId: string, navigate: () => void) {
  const switchView = () => { if (pane.isConnected) flushSync(navigate); };
  if (!document.startViewTransition) return switchView();

  setDepartureFrame(termId);
  pane.style.viewTransitionName = "sent-thread";
  try {
    let transition: ViewTransition;
    try {
      transition = document.startViewTransition(switchView);
    } catch {
      return switchView();
    }
    // A skipped transition still runs its update callback.
    await transition.ready.catch(() => transition.updateCallbackDone);
  } finally {
    setDepartureFrame(null);
    pane.style.removeProperty("view-transition-name");
  }
}

export function minimizeThread(termId: string, color: string | null, title: string,
  reply: boolean, navigate: () => void) {
  const pane = document.querySelector<HTMLElement>(".workspace > .pane");
  const root = document.documentElement;
  if (!pane || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches ||
      root.hasAttribute("data-minimizing") || !pane.animate) {
    navigate();
    return;
  }

  const composer = pane.querySelector(".agent-composer")?.getBoundingClientRect();
  const from = composer?.width ? composer : pane.getBoundingClientRect();
  const cx = from.left + from.width / 2;
  const cy = from.top + from.height / 2;
  const icon = pane.querySelector(".agent-control-chip.is-model .agent-provider-icon, .agent-badge .agent-provider-icon")
    ?? destination(termId, false)?.querySelector(".agent-provider-icon");
  const strip = document.createElement("div");
  const paper = document.createElement("div");
  const label = document.createElement("span");
  label.textContent = title;
  label.className = "thread-flight-title";
  strip.className = "thread-flight";
  strip.setAttribute("aria-hidden", "true");
  strip.style.setProperty("--flight-color", color ?? "var(--accent)");
  paper.className = "thread-flight-paper";
  strip.append(paper);
  if (icon) strip.append(icon.cloneNode(true));
  strip.append(label);

  function glide() {
    const target = destination(termId, reply);
    const to = target?.getBoundingClientRect();
    const compact = !to || to.width < 128;
    const width = Math.max(2 * iconCenter, Math.min(264, from.width, compact ? 264 : to.width));
    const left = cx - width / 2;
    const targetIcon = target?.querySelector(".agent-provider-icon, .thread-icon");
    const anchor = targetIcon?.getBoundingClientRect() ?? to;
    const tx = anchor ? anchor.left + anchor.width / 2 : 26;
    const ty = anchor ? anchor.top + anchor.height / 2 : 24;
    const dx = tx - (left + iconCenter);
    const dy = ty - cy;
    const lift = Math.max(0, Math.min(86, Math.hypot(dx, dy) * .13, Math.min(cy, ty) - height));
    const duration = reply ? 540 : 610;
    Object.assign(strip.style, { width: width + "px", height: height + "px", left: left + "px", top: (cy - height / 2) + "px" });
    document.body.append(strip);

    // Only the neutral paper changes shape. The title and provider keep their
    // proportions as the composer folds, then the corner tucks in on landing.
    const startWidth = composer?.width ? Math.min(from.width / width, 4) : 1;
    const startHeight = composer?.height ? Math.min(from.height / height, 2.6) : 1;
    const tuck = width - 2 * iconCenter;
    paper.animate([
      { transform: `scale(${startWidth}, ${startHeight})` },
      { transform: "scale(1)" },
    ], { duration: duration * .33, easing: ease, fill: "both", id: "thread-paper" });
    // Tuck the title away before reaching the row. Only one title is ever
    // painted over the sidebar, and the icon lands exactly over its counterpart.
    strip.animate([
      { clipPath: "inset(0 0px 0 0 round 8px)" },
      { clipPath: `inset(0 ${tuck}px 0 0 round 13px)` },
    ], { delay: duration * .52, duration: duration * .24, easing: ease, fill: "forwards", id: "thread-tuck" });
    label.animate([
      { opacity: 0 }, { opacity: 0, offset: .19 }, { opacity: 1, offset: .3 },
      { opacity: 1, offset: .56 }, { opacity: 0, offset: .7 }, { opacity: 0 },
    ], { duration, fill: "both", id: "thread-title" });
    strip.animate([
      { opacity: 0 }, { opacity: 1, offset: .17 },
      { opacity: 1, offset: compact ? .8 : .89, easing: "ease-in-out" }, { opacity: 0 },
    ], { duration, fill: "both", id: "thread-blend" });
    const travel = strip.animate(flightPath(dx, dy, lift, compact ? .8 : 1), {
      duration, easing: ease, fill: "both", id: "thread-flight",
    });
    if (compact) {
      target?.animate([
        { transform: "none" }, { transform: "translateX(-2px)" }, { transform: "none" },
      ], { delay: duration * .77, duration: 205, easing: "ease-in-out", id: "thread-landing" });
    } else if (icon) {
      // Hand off only after the two marks overlap. Crossfading them earlier
      // produces a double image on the last few frames of a long flight.
      targetIcon?.animate([
        { opacity: 1 }, { opacity: 0, offset: .4 }, { opacity: 0, offset: .75 }, { opacity: 1 },
      ], { delay: duration * .72, duration: duration * .28, id: "thread-landing" });
    }
    return travel.finished;
  }

  root.dataset.minimizing = "";
  void releasePane(pane, termId, navigate).then(() => {
    if (!document.hidden && !pane.isConnected) return glide();
  }).catch(error => {
    if (error?.name !== "AbortError") console.error("Thread transition failed", error);
  }).finally(() => {
    strip.remove();
    delete root.dataset.minimizing;
  });
}
