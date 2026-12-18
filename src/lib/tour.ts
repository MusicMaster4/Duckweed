/**
 * The interactive tutorial: which parts of the interface it points at, what it
 * says about them, and the geometry that keeps its popover on screen.
 *
 * Everything here is pure so it can be tested without a DOM. The component in
 * `components/onboarding/Tour.tsx` does the measuring and the rendering.
 */

/** A part of the interface the host may have to reveal before a step can show. */
export type TourSurface = "sidebar" | "tools";

/** Which side of the target the popover sits on. `center` overlaps the target. */
export type TourPlacement = "top" | "bottom" | "left" | "right" | "center";

export interface TourStep {
  id: string;
  /**
   * CSS selector for the element to highlight. A selector list is fine: the
   * first visible match wins, so one step can follow the same control in two
   * places (the sidebar button and the project home button, for example).
   */
  target: string;
  title: string;
  body: string;
  placement: TourPlacement;
  /** Surface the host is asked to reveal when the target is not on screen. */
  surface?: TourSurface;
  /** Clicking the highlighted element counts as doing the step. */
  advanceOnClick: boolean;
  /**
   * The step also counts as done when an element matching this selector
   * appears, for actions that have a keyboard shortcut as well as a button.
   */
  advanceWhen?: string;
}

export const TOUR_STEPS: readonly TourStep[] = [
  {
    id: "sidebar",
    target: '[data-tour="sidebar"]',
    title: "Your threads",
    body: "Every agent conversation and terminal you open is a thread. They live here, grouped by project.",
    placement: "right",
    surface: "sidebar",
    advanceOnClick: false,
  },
  {
    id: "new-thread",
    target: '[data-tour="new-thread"]',
    title: "Start a new thread",
    body: "Pick a project and an agent, then describe the task. Ctrl+Shift+D opens another thread with the same agent.",
    placement: "right",
    surface: "sidebar",
    advanceOnClick: true,
  },
  {
    id: "open-project",
    target: '[data-tour="open-project"]',
    title: "Open a project",
    body: "Any folder on your computer can be a project. Open one here, or press Ctrl+Shift+O from anywhere.",
    placement: "bottom",
    surface: "sidebar",
    advanceOnClick: true,
  },
  {
    id: "filters",
    target: '[data-tour="thread-filters"]',
    title: "Filter by state",
    body: "Drafts holds unsent text. Running shows agents at work. Inbox collects approvals, errors and finished replies.",
    placement: "right",
    surface: "sidebar",
    advanceOnClick: true,
  },
  {
    id: "workspace",
    target: '[data-tour="workspace"], main.workspace',
    title: "The workspace",
    body: "The selected thread fills this area: an agent conversation, a terminal, or your projects when nothing is open.",
    placement: "center",
    advanceOnClick: false,
  },
  {
    id: "composer",
    target: '[data-tour="composer"]',
    title: "Message the agent",
    body: "Describe the task and press Enter. The chips underneath choose the model and reasoning effort.",
    placement: "top",
    advanceOnClick: false,
  },
  {
    id: "tools",
    target: '[data-tour="tools-panel"]',
    title: "Tools panel",
    body: "Project files, checklists, prompts, ports and more, right next to your thread. Toggle it with Ctrl+Shift+X.",
    placement: "left",
    surface: "tools",
    advanceOnClick: false,
  },
  {
    id: "palette",
    target: '[data-tour="command-palette"]',
    title: "Command palette",
    body: "Every action and its shortcut in one searchable list. Press Ctrl+Shift+P from anywhere.",
    placement: "right",
    surface: "sidebar",
    advanceOnClick: true,
    advanceWhen: ".palette-backdrop:not(.update-backdrop)",
  },
  {
    id: "settings",
    target: '[data-tour="settings"], .titlebar .settings-trigger',
    title: "Settings",
    body: "Change the shell, fonts, agent behavior, AI features and updates here.",
    placement: "bottom",
    advanceOnClick: true,
  },
];

/**
 * While any of these is on screen the tour steps aside. Native modal dialogs
 * make the rest of the page inert, and the app's own overlays cover it, so a
 * popover drawn underneath them would only be in the way.
 */
export const TOUR_PAUSE_SELECTOR = [
  "dialog[open]",
  ".palette-backdrop",
  ".confirm-backdrop",
  ".approval-consent-backdrop",
  ".changes-backdrop",
  ".file-editor-backdrop",
  ".prompt-editor-backdrop",
  ".agent-image-lightbox",
  ".daily-lockout",
  ".onboarding",
].join(", ");

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface PopoverLayout {
  left: number;
  top: number;
  placement: TourPlacement;
  /**
   * Offset of the arrow along the edge that faces the target, from the
   * popover's own left (top/bottom) or top (left/right). Null when the popover
   * overlaps the target and there is nothing to point at.
   */
  arrow: number | null;
}

export interface PlacementOptions {
  /** Distance between the highlight and the popover. */
  gap?: number;
  /** Closest the popover may come to the window edge. */
  margin?: number;
  /** Keep the arrow this far from the popover's corners. */
  arrowInset?: number;
}

const clamp = (value: number, min: number, max: number) =>
  // When the box is wider than the room, pin it to the start rather than
  // letting it run off the left or top edge.
  Math.max(min, Math.min(value, max));

const OPPOSITE: Record<Exclude<TourPlacement, "center">, Exclude<TourPlacement, "center">> = {
  top: "bottom",
  bottom: "top",
  left: "right",
  right: "left",
};

type Side = Exclude<TourPlacement, "center">;

/** Room between the target and each window edge, after the margin. */
export function spaceAround(target: Rect, viewport: Size, margin = 8): Record<Side, number> {
  return {
    top: target.top - margin,
    bottom: viewport.height - (target.top + target.height) - margin,
    left: target.left - margin,
    right: viewport.width - (target.left + target.width) - margin,
  };
}

/** Sides to try, best first: the preferred one, its opposite, then the roomier cross side. */
export function placementOrder(preferred: TourPlacement, space: Record<Side, number>): Side[] {
  if (preferred === "center") {
    return (["bottom", "top", "right", "left"] as Side[]).sort((a, b) => space[b] - space[a]);
  }
  const cross: Side[] = preferred === "top" || preferred === "bottom" ? ["right", "left"] : ["bottom", "top"];
  cross.sort((a, b) => space[b] - space[a]);
  return [preferred, OPPOSITE[preferred], ...cross];
}

/** The part of `rect` inside the viewport, or null when none of it is. */
export function visiblePart(rect: Rect, viewport: Size): Rect | null {
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const right = Math.min(viewport.width, rect.left + rect.width);
  const bottom = Math.min(viewport.height, rect.top + rect.height);
  if (right - left < 1 || bottom - top < 1) return null;
  return { left, top, width: right - left, height: bottom - top };
}

/** A target can be pointed at when it has a box and some of it is on screen. */
export function isRectVisible(rect: Rect, viewport: Size): boolean {
  return rect.width > 0 && rect.height > 0 && visiblePart(rect, viewport) !== null;
}

/**
 * The outlined cutout drawn around the target: padded a little so the ring
 * does not sit on the control's own border, then kept inside the window so a
 * full-height panel still shows all four sides of its outline.
 */
export function highlightRect(target: Rect, viewport: Size, pad = 4, inset = 2): Rect {
  const left = clamp(target.left - pad, inset, viewport.width - inset);
  const top = clamp(target.top - pad, inset, viewport.height - inset);
  const right = clamp(target.left + target.width + pad, left, viewport.width - inset);
  const bottom = clamp(target.top + target.height + pad, top, viewport.height - inset);
  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(right - left),
    height: Math.round(bottom - top),
  };
}

const OVERLAP_INSET = 24;

/**
 * Where the popover goes for a target. Tries the preferred side first and
 * falls back to the others; when none has room (a small window, or a target
 * that fills most of it) the popover overlaps the visible part of the target
 * instead. The result always lies inside the viewport when the popover fits
 * in it at all.
 */
export function placePopover(
  target: Rect,
  popover: Size,
  viewport: Size,
  preferred: TourPlacement,
  options: PlacementOptions = {},
): PopoverLayout {
  const gap = options.gap ?? 10;
  const margin = options.margin ?? 8;
  const arrowInset = options.arrowInset ?? 16;
  const space = spaceAround(target, viewport, margin);
  const maxLeft = viewport.width - margin - popover.width;
  const maxTop = viewport.height - margin - popover.height;
  const visible = visiblePart(target, viewport) ?? target;
  const centerX = visible.left + visible.width / 2;
  const centerY = visible.top + visible.height / 2;

  const arrowAt = (offset: number, length: number) =>
    Math.round(clamp(offset, arrowInset, Math.max(arrowInset, length - arrowInset)));

  if (preferred !== "center") {
    for (const side of placementOrder(preferred, space)) {
      const needed = (side === "top" || side === "bottom" ? popover.height : popover.width) + gap;
      if (space[side] < needed) continue;
      if (side === "top" || side === "bottom") {
        const left = clamp(centerX - popover.width / 2, margin, maxLeft);
        const top = side === "bottom" ? target.top + target.height + gap : target.top - gap - popover.height;
        return { left: Math.round(left), top: Math.round(top), placement: side, arrow: arrowAt(centerX - left, popover.width) };
      }
      const top = clamp(centerY - popover.height / 2, margin, maxTop);
      const left = side === "right" ? target.left + target.width + gap : target.left - gap - popover.width;
      return { left: Math.round(left), top: Math.round(top), placement: side, arrow: arrowAt(centerY - top, popover.height) };
    }
  }

  // Nothing fits beside it, or the step asked to sit on top of its target.
  // Dead center is where an empty workspace shows its own content, so sit in
  // the upper part of a tall target and leave what the step describes visible.
  const overlapTop = visible.height >= popover.height * 2.5
    ? visible.top + OVERLAP_INSET
    : centerY - popover.height / 2;
  return {
    left: Math.round(clamp(centerX - popover.width / 2, margin, maxLeft)),
    top: Math.round(clamp(overlapTop, margin, maxTop)),
    placement: "center",
    arrow: null,
  };
}

/** Rects equal to the pixel, so sub-pixel jitter never re-renders the tour. */
export function sameRect(a: Rect | null, b: Rect | null): boolean {
  if (!a || !b) return a === b;
  return (
    Math.round(a.left) === Math.round(b.left) &&
    Math.round(a.top) === Math.round(b.top) &&
    Math.round(a.width) === Math.round(b.width) &&
    Math.round(a.height) === Math.round(b.height)
  );
}

export function sameLayout(a: PopoverLayout | null, b: PopoverLayout | null): boolean {
  if (!a || !b) return a === b;
  return a.left === b.left && a.top === b.top && a.placement === b.placement && a.arrow === b.arrow;
}

/**
 * "2 of 7", counted over the steps that can currently show. Steps whose
 * target is missing and that no surface can reveal are left out, so the count
 * does not promise steps the user will never see. The current step always
 * counts.
 */
export function tourProgress(available: readonly boolean[], index: number): { position: number; total: number } {
  let position = 0;
  let total = 0;
  available.forEach((ok, i) => {
    if (!ok && i !== index) return;
    total += 1;
    if (i <= index) position += 1;
  });
  return { position, total };
}

/** Whether Back has somewhere to go. */
export function hasPreviousStep(available: readonly boolean[], index: number): boolean {
  return available.slice(0, Math.max(0, index)).some(Boolean);
}

/** Whether the current step is the last one the user will see, so Next reads Done. */
export function isFinalStep(available: readonly boolean[], index: number): boolean {
  return !available.slice(index + 1).some(Boolean);
}

export type TourDirection = 1 | -1;

/**
 * The step Next or Back should open: the nearest one in that direction that
 * can show, so the user is not left waiting on a step that would be skipped.
 * Null when there is none.
 */
export function adjacentStep(available: readonly boolean[], index: number, direction: TourDirection): number | null {
  for (let i = index + direction; i >= 0 && i < available.length; i += direction) {
    if (available[i]) return i;
  }
  return null;
}

/**
 * Where to go when a step cannot show. Keeps moving the way the user was
 * going; walking back past the first step turns around instead of stopping,
 * and walking forward past the last one ends the tour.
 */
export function skipMissingStep(
  count: number,
  index: number,
  direction: TourDirection,
): { index: number; direction: TourDirection } | "end" {
  const next = index + direction;
  if (next >= 0 && next < count) return { index: next, direction };
  if (direction === -1 && index + 1 < count) return { index: index + 1, direction: 1 };
  return "end";
}

/**
 * How long to wait for a step's target. A step that asked the host to reveal
 * a surface waits for that surface to mount and animate in; one that did not
 * only waits out a re-render.
 */
export function targetWaitMs(step: TourStep, requested: boolean): number {
  return step.surface && requested ? 1600 : 450;
}
