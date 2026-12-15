import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";

import {
  TOUR_PAUSE_SELECTOR,
  TOUR_STEPS,
  adjacentStep,
  hasPreviousStep,
  highlightRect,
  isFinalStep,
  isRectVisible,
  placePopover,
  sameLayout,
  sameRect,
  skipMissingStep,
  targetWaitMs,
  tourProgress,
  type PopoverLayout,
  type Rect,
  type Size,
  type TourDirection,
  type TourStep,
} from "../../lib/tour";
import "./Tour.css";

export interface TourProps {
  open: boolean;
  /** Called once when the tour ends. `completed` is false when it was skipped. */
  onClose: (result: { completed: boolean }) => void;
  /** Ask the host to reveal a surface a step needs before measuring it. */
  onRequire?: (surface: "sidebar" | "tools") => void;
}

/** How often to look again while a target is missing or a dialog is up. */
const POLL_MS = 100;
/** A slow re-measure for anything no observer reports, like a font loading. */
const SAFETY_MS = 500;
/** DOM changes stream in constantly while an agent writes; look at most this often. */
const MUTATION_THROTTLE_MS = 120;
/** Keep following for a few frames after the target last moved, to ride out transitions. */
const SETTLE_FRAMES = 6;
/** Size used before the popover has rendered once. Matches the CSS width. */
const FALLBACK_SIZE: Size = { width: 312, height: 168 };
/** Pointer events kept away from the rest of the app while a step shows. */
const BLOCKED_EVENTS = [
  "pointerdown",
  "pointerup",
  "mousedown",
  "mouseup",
  "click",
  "dblclick",
  "auxclick",
  "contextmenu",
] as const;

interface View {
  ring: Rect;
  pop: PopoverLayout;
  size: Size;
}

type Measured = "changed" | "steady" | "waiting";

const viewportSize = (): Size => ({ width: window.innerWidth, height: window.innerHeight });

function rectOf(node: Element): Rect {
  const r = node.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

/** The element's rect when it can be pointed at, otherwise null. */
function usableRect(node: HTMLElement, viewport: Size): Rect | null {
  if (!node.isConnected) return null;
  // A panel on its way out (the tools dock while it slides shut) is marked
  // hidden before it leaves the DOM.
  if (node.closest('.tour, [aria-hidden="true"], [inert]')) return null;
  if (typeof node.checkVisibility === "function" && !node.checkVisibility()) return null;
  const rect = rectOf(node);
  return isRectVisible(rect, viewport) ? rect : null;
}

function findTarget(step: TourStep, viewport: Size): { node: HTMLElement; rect: Rect } | null {
  let nodes: NodeListOf<HTMLElement>;
  try {
    nodes = document.querySelectorAll<HTMLElement>(step.target);
  } catch {
    return null;
  }
  for (const node of nodes) {
    const rect = usableRect(node, viewport);
    if (rect) return { node, rect };
  }
  return null;
}

/** Which steps could show right now: their target is up, or a surface can reveal it. */
function availability(current: number): boolean[] {
  const viewport = viewportSize();
  return TOUR_STEPS.map((step, i) => i === current || !!step.surface || findTarget(step, viewport) !== null);
}

const prefersReducedMotion = () =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Coach marks over the real interface. One step at a time, a ring outlines a
 * control and a popover beside it says what it is for. Doing the thing (a
 * click on the outlined control) moves the tour on, so it follows the user
 * into real use instead of standing in front of it.
 *
 * Clicks outside the outlined control and the popover are held back while a
 * step shows, so a stray click cannot launch something mid-explanation. The
 * outlined control, its own menus (they are its DOM descendants), window
 * dragging and the window buttons stay live. When the app puts up a dialog,
 * often because the user just did what a step suggested, the tour steps aside
 * until it closes.
 */
export function Tour({ open, onClose, onRequire }: TourProps) {
  const [index, setIndex] = useState(0);
  const [view, setView] = useState<View | null>(null);
  const [showing, setShowing] = useState(false);
  const [paused, setPaused] = useState(false);
  const [closed, setClosed] = useState(false);
  const [available, setAvailable] = useState<boolean[]>(() => TOUR_STEPS.map(() => true));
  const [nudge, setNudge] = useState(0);

  const titleId = useId();
  const bodyId = useId();

  const indexRef = useRef(0);
  const directionRef = useRef<TourDirection>(1);
  const viewRef = useRef<View | null>(null);
  const showingRef = useRef(false);
  const pausedRef = useRef(false);
  const closedRef = useRef(true);
  const shownAnyRef = useRef(false);
  const availableRef = useRef(available);
  const targetRef = useRef<HTMLElement | null>(null);
  /** Per step: when the wait began, whether the host was asked, whether it has shown. */
  const searchRef = useRef({ since: 0, requested: false, shown: false, scrolled: false });
  const rootRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const resizeRef = useRef<ResizeObserver | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const frameRef = useRef(0);
  const pollRef = useRef(0);
  const settleRef = useRef(0);

  // The host re-renders constantly while agents stream. Read its callbacks
  // through a ref so none of the effects below restart because of that.
  const callbacks = useRef({ onClose, onRequire });
  callbacks.current = { onClose, onRequire };

  const scheduleRef = useRef<() => void>(() => {});
  const measureRef = useRef<() => Measured>(() => "steady");

  const setTarget = useCallback((node: HTMLElement | null) => {
    const previous = targetRef.current;
    if (previous === node) return;
    if (previous) resizeRef.current?.unobserve(previous);
    if (node) resizeRef.current?.observe(node);
    targetRef.current = node;
  }, []);

  const finish = useCallback((completed: boolean) => {
    if (closedRef.current) return;
    closedRef.current = true;
    showingRef.current = false;
    setClosed(true);
    setShowing(false);
    const restore = restoreFocusRef.current;
    restoreFocusRef.current = null;
    // Give focus back to where it was, unless the last step's own action put
    // it somewhere on purpose.
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (restore?.isConnected && (!active || active === document.body)) restore.focus({ preventScroll: true });
    });
    callbacks.current.onClose({ completed });
  }, []);

  const goTo = useCallback((next: number, direction: TourDirection) => {
    if (closedRef.current) return;
    if (next >= TOUR_STEPS.length) {
      finish(shownAnyRef.current);
      return;
    }
    if (next < 0) return;
    directionRef.current = direction;
    indexRef.current = next;
    setTarget(null);
    searchRef.current = { since: performance.now(), requested: false, shown: false, scrolled: false };
    showingRef.current = false;
    setShowing(false);
    setIndex(next);
    const nextAvailable = availability(next);
    availableRef.current = nextAvailable;
    setAvailable(nextAvailable);
    scheduleRef.current();
  }, [finish, setTarget]);

  const advance = useCallback(() => {
    const i = indexRef.current;
    const avail = availableRef.current;
    if (isFinalStep(avail, i)) finish(true);
    else goTo(adjacentStep(avail, i, 1) ?? i + 1, 1);
  }, [finish, goTo]);

  const back = useCallback(() => {
    const previous = adjacentStep(availableRef.current, indexRef.current, -1);
    if (previous !== null) goTo(previous, -1);
  }, [goTo]);

  const skipMissing = useCallback(() => {
    const next = skipMissingStep(TOUR_STEPS.length, indexRef.current, directionRef.current);
    if (next === "end") finish(shownAnyRef.current);
    else goTo(next.index, next.direction);
  }, [finish, goTo]);

  /**
   * One cheap pass: is the tour blocked, where is the target, where does the
   * popover go. Touches state only when something moved by a whole pixel.
   */
  const measure = useCallback((): Measured => {
    if (closedRef.current) return "steady";
    const step = TOUR_STEPS[indexRef.current];

    // Done by keyboard: the palette opened with its shortcut, for example.
    if (showingRef.current && step.advanceWhen && document.querySelector(step.advanceWhen)) {
      advance();
      return "waiting";
    }

    const blocked = document.querySelector(TOUR_PAUSE_SELECTOR) !== null;
    if (blocked !== pausedRef.current) {
      pausedRef.current = blocked;
      setPaused(blocked);
    }
    const search = searchRef.current;
    if (blocked) {
      // The wait for a missing target starts over once the dialog is gone.
      search.since = performance.now();
      return "waiting";
    }

    const viewport = viewportSize();
    let rect = targetRef.current ? usableRect(targetRef.current, viewport) : null;
    if (!rect) {
      const found = findTarget(step, viewport);
      setTarget(found?.node ?? null);
      rect = found?.rect ?? null;
    }

    const target = targetRef.current;
    if (!rect || !target) {
      const now = performance.now();
      if (showingRef.current) {
        // It was here a moment ago. Hide the popover and give it a moment to
        // come back (a re-render, a panel reflowing) before moving on.
        showingRef.current = false;
        setShowing(false);
        search.since = now;
      }
      // Ask once, on the way in. Asking again after the user hid a panel
      // themselves would fight them.
      if (step.surface && !search.requested && !search.shown) {
        search.requested = true;
        search.since = now;
        callbacks.current.onRequire?.(step.surface);
      }
      if (now - search.since > targetWaitMs(step, search.requested)) skipMissing();
      return "waiting";
    }

    if (!search.scrolled) {
      search.scrolled = true;
      const fully = rect.top >= 0 && rect.left >= 0 &&
        rect.top + rect.height <= viewport.height && rect.left + rect.width <= viewport.width;
      if (!fully && rect.height < viewport.height && rect.width < viewport.width) {
        target.scrollIntoView({ block: "nearest", inline: "nearest" });
        rect = rectOf(target);
      }
    }

    const ring = highlightRect(rect, viewport);
    const node = popRef.current;
    const size = node && node.offsetWidth > 0
      ? { width: node.offsetWidth, height: node.offsetHeight }
      : viewRef.current?.size ?? FALLBACK_SIZE;
    const pop = placePopover(ring, size, viewport, step.placement);

    let changed = false;
    const current = viewRef.current;
    if (
      !current || !sameRect(current.ring, ring) || !sameLayout(current.pop, pop) ||
      current.size.width !== size.width || current.size.height !== size.height
    ) {
      viewRef.current = { ring, pop, size };
      setView(viewRef.current);
      changed = true;
    }
    if (!showingRef.current) {
      showingRef.current = true;
      shownAnyRef.current = true;
      search.shown = true;
      setShowing(true);
      changed = true;
    }
    return changed ? "changed" : "steady";
  }, [advance, setTarget, skipMissing]);
  measureRef.current = measure;

  // A single rAF at a time. After a change, keep measuring for a few frames
  // so a sliding panel is followed to where it stops; while waiting, poll on
  // a timer instead of every frame.
  const run = useCallback(() => {
    frameRef.current = 0;
    const result = measureRef.current();
    if (result === "changed") settleRef.current = SETTLE_FRAMES;
    if (result === "waiting") {
      if (!pollRef.current && !closedRef.current) {
        pollRef.current = window.setTimeout(() => {
          pollRef.current = 0;
          scheduleRef.current();
        }, POLL_MS);
      }
      return;
    }
    if (settleRef.current > 0) {
      settleRef.current -= 1;
      frameRef.current = requestAnimationFrame(run);
    }
  }, []);

  const schedule = useCallback(() => {
    if (closedRef.current || frameRef.current) return;
    frameRef.current = requestAnimationFrame(run);
  }, [run]);
  scheduleRef.current = schedule;

  // Start (or restart) when the host opens the tour.
  useEffect(() => {
    if (!open) {
      closedRef.current = true;
      return;
    }
    closedRef.current = false;
    shownAnyRef.current = false;
    pausedRef.current = false;
    viewRef.current = null;
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setClosed(false);
    setPaused(false);
    setView(null);
    goTo(0, 1);
  }, [open, goTo]);

  // Observers and listeners that keep the ring on its target.
  useEffect(() => {
    if (!open || closed) return;
    const onLayout = () => scheduleRef.current();

    const resize = new ResizeObserver(onLayout);
    resizeRef.current = resize;
    resize.observe(document.documentElement);
    if (targetRef.current) resize.observe(targetRef.current);

    let throttle = 0;
    const mutations = new MutationObserver(records => {
      if (throttle) return;
      // Our own re-render is not news.
      const root = rootRef.current;
      if (root && records.every(record => root.contains(record.target))) return;
      throttle = window.setTimeout(() => {
        throttle = 0;
        scheduleRef.current();
      }, MUTATION_THROTTLE_MS);
    });
    mutations.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "open", "aria-hidden", "inert"],
    });

    window.addEventListener("resize", onLayout);
    window.addEventListener("scroll", onLayout, true);
    const safety = window.setInterval(onLayout, SAFETY_MS);
    onLayout();

    return () => {
      resize.disconnect();
      resizeRef.current = null;
      mutations.disconnect();
      window.clearTimeout(throttle);
      window.removeEventListener("resize", onLayout);
      window.removeEventListener("scroll", onLayout, true);
      window.clearInterval(safety);
      cancelAnimationFrame(frameRef.current);
      frameRef.current = 0;
      window.clearTimeout(pollRef.current);
      pollRef.current = 0;
    };
  }, [open, closed]);

  // Hold back clicks outside the step, and count a click on the target as
  // doing the step. Capture on window runs before any of the app's handlers.
  useEffect(() => {
    if (!open || closed) return;
    const onPointer = (event: Event) => {
      if (!showingRef.current || pausedRef.current || closedRef.current) return;
      const node = event.target;
      if (!(node instanceof Node)) return;
      if (rootRef.current?.contains(node)) return;
      const target = targetRef.current;
      if (target?.contains(node)) {
        const step = TOUR_STEPS[indexRef.current];
        if (event.type === "click" && step.advanceOnClick) {
          const at = indexRef.current;
          // Let the app handle the click first; the step it opens may pause us.
          window.setTimeout(() => {
            if (indexRef.current === at && !closedRef.current) advance();
          }, 0);
        }
        return;
      }
      if (node instanceof Element && (
        node.hasAttribute("data-tauri-drag-region") ||
        node.closest(".titlebar-right .win-btn:not(.settings-trigger)")
      )) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.type === "pointerdown") setNudge(n => n + 1);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || closedRef.current || pausedRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    };
    for (const type of BLOCKED_EVENTS) window.addEventListener(type, onPointer, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      for (const type of BLOCKED_EVENTS) window.removeEventListener(type, onPointer, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, closed, advance, finish]);

  // The first render of a step uses a guessed popover size. Correct it before
  // the browser paints, so the popover never appears in the wrong place.
  useLayoutEffect(() => {
    if (!showing || !view) return;
    const node = popRef.current;
    if (!node) return;
    if (node.offsetWidth !== view.size.width || node.offsetHeight !== view.size.height) {
      measureRef.current();
    }
  });

  // Bring keyboard focus into each new step so screen readers announce it
  // and Enter or the arrow keys work straight away.
  useEffect(() => {
    if (showing && !paused) popRef.current?.focus({ preventScroll: true });
  }, [showing, paused, index]);

  // A held-back click shakes the popover once, to say where to look.
  const [shaking, setShaking] = useState(false);
  useEffect(() => {
    if (!nudge) return;
    setShaking(true);
    const timer = window.setTimeout(() => setShaking(false), prefersReducedMotion() ? 200 : 320);
    return () => window.clearTimeout(timer);
  }, [nudge]);

  if (!open || closed || paused || !view) return null;

  const step = TOUR_STEPS[index];
  const { position, total } = tourProgress(available, index);
  const last = isFinalStep(available, index);
  const canGoBack = hasPreviousStep(available, index);
  const { ring, pop } = view;

  const onPopKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "ArrowRight" || (event.key === "Enter" && event.target === event.currentTarget)) {
      event.preventDefault();
      advance();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      back();
    }
  };

  const arrowStyle: CSSProperties | undefined = pop.arrow === null ? undefined
    : pop.placement === "top" || pop.placement === "bottom" ? { left: pop.arrow } : { top: pop.arrow };

  return createPortal(
    <div className="tour" ref={rootRef}>
      <div
        className="tour-ring"
        aria-hidden="true"
        style={{
          transform: `translate(${ring.left}px, ${ring.top}px)`,
          width: ring.width,
          height: ring.height,
        }}
      />
      {showing && (
        <div
          key={step.id}
          ref={popRef}
          className={"tour-pop" + (shaking ? " is-nudged" : "")}
          data-placement={pop.placement}
          role="dialog"
          aria-labelledby={titleId}
          aria-describedby={bodyId}
          tabIndex={-1}
          style={{ transform: `translate(${pop.left}px, ${pop.top}px)` }}
          onKeyDown={onPopKeyDown}
        >
          {arrowStyle && <span className="tour-arrow" style={arrowStyle} aria-hidden="true" />}
          <div className="tour-top">
            <span className="tour-progress">{position} of {total}</span>
            <button type="button" className="tour-skip" onClick={() => finish(false)}>
              Skip tour
            </button>
          </div>
          <h2 id={titleId} className="tour-title">{step.title}</h2>
          <p id={bodyId} className="tour-body">{step.body}</p>
          <div className="tour-actions">
            {canGoBack && (
              <button type="button" className="update-btn" onClick={back}>
                Back
              </button>
            )}
            <button type="button" className="update-btn is-primary" onClick={advance}>
              {last ? "Done" : "Next"}
            </button>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
