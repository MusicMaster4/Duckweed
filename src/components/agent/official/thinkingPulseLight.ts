import type { ThinkingPulseMotion } from "./thinkingPulsePatterns";

/**
 * Mean brightness of each light envelope over one cycle, 0 to 1, as its
 * keyframes and timing function in OfficialExperiences.css draw it. A test
 * recomputes every value from the stylesheet, so an edited keyframe cannot
 * drift away from this table unnoticed.
 */
export const MOTION_MEAN: Record<ThinkingPulseMotion, number> = {
  chase: 0.446,
  blink: 0.376,
  ripple: 0.468,
  comet: 0.432,
  breathe: 0.520,
  flicker: 0.381,
  swell: 0.621,
  drift: 0.481,
  sway: 0.550,
  spark: 0.357,
  settle: 0.297,
  echo: 0.477,
  triplet: 0.386,
  bloom: 0.542,
  shimmer: 0.438,
  throb: 0.598,
  cascade: 0.477,
  stutter: 0.444,
  orbit: 0.665,
  quiver: 0.632,
  pop: 0.382,
  gleam: 0.590,
  tumble: 0.585,
  surge: 0.681,
  wobble: 0.640,
  flare: 0.472,
  sink: 0.527,
  skid: 0.703,
  halo: 0.475,
  crackle: 0.546,
  undertow: 0.671,
  beacon: 0.493,
  swing: 0.600,
  sprout: 0.632,
  lamp: 0.642,
  wink: 0.510,
  ember: 0.382,
  morse: 0.494,
  fade: 0.510,
  bob: 0.567,
  jolt: 0.558,
  glide: 0.590,
  bounce: 0.631,
  zigzag: 0.622,
  spiral: 0.630,
  vault: 0.600,
  flip: 0.565,
  chime: 0.459,
  flutter: 0.652,
  recoil: 0.433,
  dart: 0.554,
  waft: 0.563,
  ratchet: 0.619,
  drip: 0.661,
  inhale: 0.524,
  exhale: 0.515,
  vortex: 0.495,
  heartbeat: 0.375,
  ricochet: 0.503,
  pinch: 0.505,
  squeeze: 0.501,
  shear: 0.491,
  lean: 0.525,
  rock: 0.625,
};

/**
 * Mean visibility every indicator is levelled to: brightness times ink,
 * averaged over time and over the nine dots. Set just under the brightest
 * envelope, so levelling only ever adds light and never has to take any away.
 */
export const VISIBILITY_TARGET = 0.68;

export interface PulseLight {
  /** Opacity of the steady body under each lit dot. */
  body: number;
  /** Opacity of a dot the pattern never lights. */
  rest: number;
}

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

/**
 * Level one indicator. A dim envelope, or a movement that draws little ink,
 * would make a faint indicator; a steady body under every dot makes up the
 * difference. The dot's flashes still play on top of it.
 *
 * With a body of opacity b under an envelope of mean m, a dot shows
 * 1 - (1 - b)(1 - m) on average. Solving that for the brightness this
 * movement needs gives b.
 */
export function pulseLight(motion: ThinkingPulseMotion, ink: number): PulseLight {
  const mean = MOTION_MEAN[motion];
  const needed = clamp01(VISIBILITY_TARGET / Math.max(ink, 0.01));
  return {
    body: clamp01(1 - (1 - needed) / (1 - mean)),
    // An unlit dot sits at the envelope's own mean, so it shows as much as a lit one.
    rest: mean,
  };
}

/** Predicted mean visibility of an indicator after levelling. */
export function levelledVisibility(motion: ThinkingPulseMotion, ink: number): number {
  const { body } = pulseLight(motion, ink);
  return ink * (1 - (1 - body) * (1 - MOTION_MEAN[motion]));
}
