import type { Choreography, Pose } from "./kit";

export interface SampledFrame {
  /** Position in the dot's own loop, 0 to 1. */
  offset: number;
  x: number;
  y: number;
  scale: number;
  opacity: number;
}

export interface SampledDot {
  cell: number;
  durationMs: number;
  frames: SampledFrame[];
}

const DEFAULT_SAMPLES = 96;
/** How far a dropped sample may sit from the straight line that replaces it. */
const POSITION_TOLERANCE = 0.03;
const SCALE_TOLERANCE = 0.012;
const OPACITY_TOLERANCE = 0.02;

const round = (value: number) => Math.round(value * 100) / 100;

function frameOf(pose: Pose, offset: number): SampledFrame {
  return {
    offset,
    x: pose.x,
    y: pose.y,
    scale: pose.s ?? 1,
    opacity: Math.max(0, Math.min(1, pose.o ?? 1)),
  };
}

function withinTolerance(a: SampledFrame, b: SampledFrame, middle: SampledFrame): boolean {
  const t = (middle.offset - a.offset) / (b.offset - a.offset);
  const mix = (from: number, to: number) => from + (to - from) * t;
  return (
    Math.abs(mix(a.x, b.x) - middle.x) <= POSITION_TOLERANCE &&
    Math.abs(mix(a.y, b.y) - middle.y) <= POSITION_TOLERANCE &&
    Math.abs(mix(a.scale, b.scale) - middle.scale) <= SCALE_TOLERANCE &&
    Math.abs(mix(a.opacity, b.opacity) - middle.opacity) <= OPACITY_TOLERANCE
  );
}

/**
 * Drop every sample a straight line between its neighbours already describes.
 * A dot that stands still for most of a loop ends up with a handful of frames
 * instead of hundreds, and curves keep only as many as they need.
 */
function simplify(frames: SampledFrame[]): SampledFrame[] {
  const kept: SampledFrame[] = [frames[0]!];
  let anchor = 0;

  while (anchor < frames.length - 1) {
    let end = anchor + 1;
    while (end + 1 < frames.length) {
      const candidate = end + 1;
      let fits = true;
      for (let middle = anchor + 1; middle < candidate; middle += 1) {
        if (!withinTolerance(frames[anchor]!, frames[candidate]!, frames[middle]!)) {
          fits = false;
          break;
        }
      }
      if (!fits) break;
      end = candidate;
    }
    kept.push(frames[end]!);
    anchor = end;
  }

  return kept;
}

/**
 * How much a movement shows, 0 to 1: the mean over the loop and over the dots
 * of opacity times area. A movement whose dots shrink with depth or fade while
 * they wrap draws less than one whose dots are always whole.
 */
export function inkOf(dots: readonly SampledDot[]): number {
  let total = 0;
  for (const dot of dots) {
    for (let index = 1; index < dot.frames.length; index += 1) {
      const a = dot.frames[index - 1]!;
      const b = dot.frames[index]!;
      const mean = (a.opacity * a.scale ** 2 + b.opacity * b.scale ** 2) / 2;
      total += mean * (b.offset - a.offset);
    }
  }
  return total / dots.length;
}

/** Turn a choreography into per-dot keyframes ready for the Web Animations API. */
export function sampleChoreography(choreography: Choreography): SampledDot[] {
  const samples = choreography.samples ?? DEFAULT_SAMPLES;

  return choreography.dots.map((dot) => {
    const frames: SampledFrame[] = [];
    for (let index = 0; index <= samples; index += 1) {
      // The last frame repeats the first so the loop closes without a seam.
      frames.push(frameOf(dot.at(index === samples ? 0 : index / samples), index / samples));
    }
    return {
      cell: dot.cell,
      durationMs: choreography.loopMs / (dot.cycles ?? 1),
      frames: simplify(frames).map((frame) => ({
        offset: Math.round(frame.offset * 10000) / 10000,
        x: round(frame.x),
        y: round(frame.y),
        scale: round(frame.scale),
        opacity: round(frame.opacity),
      })),
    };
  });
}
