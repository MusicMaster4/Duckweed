import { createCooldownPicker } from "../../../lib/cooldownPicker";
import { CHOREOGRAPHIES } from "./thinkingChoreography/catalog";

/**
 * How a lit dot brightens and dims. The names, and the bank notes further
 * down, date from when each one also nudged a matrix cell in place; movement
 * now belongs to the choreography, and a motion is only its light envelope.
 */
export type ThinkingPulseMotion =
  | "chase"
  | "blink"
  | "ripple"
  | "comet"
  | "breathe"
  | "flicker"
  | "swell"
  | "drift"
  | "sway"
  | "spark"
  | "settle"
  | "echo"
  | "triplet"
  | "bloom"
  | "shimmer"
  | "throb"
  | "cascade"
  | "stutter"
  | "orbit"
  | "quiver"
  | "pop"
  | "gleam"
  | "tumble"
  | "surge"
  | "wobble"
  | "flare"
  | "sink"
  | "skid"
  | "halo"
  | "crackle"
  | "undertow"
  | "beacon"
  | "swing"
  | "sprout"
  | "lamp"
  | "wink"
  | "ember"
  | "morse"
  | "fade"
  | "bob"
  | "jolt"
  | "glide"
  | "bounce"
  | "zigzag"
  | "spiral"
  | "vault"
  | "flip"
  | "chime"
  | "flutter"
  | "recoil"
  | "dart"
  | "waft"
  | "ratchet"
  | "drip"
  | "inhale"
  | "exhale"
  | "vortex"
  | "heartbeat"
  | "ricochet"
  | "pinch"
  | "squeeze"
  | "shear"
  | "lean"
  | "rock";

export type ThinkingPulseTurn = 0 | 90 | 180 | 270;

/**
 * One thinking indicator. The choreography decides how the nine dots move; the
 * rest is the lighting that plays over them, carried over from the 3 by 3
 * matrix this indicator used to be.
 */
export interface ThinkingPulsePattern {
  id: string;
  /** Lighting step for each of the nine dots. -1 keeps a dot dark. */
  steps: readonly number[];
  /** How a dot brightens and dims when its step comes up. */
  motion: ThinkingPulseMotion;
  durationMs: number;
  stepMs: number;
  /** Id of the movement in the choreography catalog. */
  choreography: string;
  /** Clockwise turn applied to the whole movement. */
  turn: ThinkingPulseTurn;
}

/** A pattern before it is given a movement of its own. */
type LitPattern = Omit<ThinkingPulsePattern, "choreography" | "turn">;

interface BasePattern {
  id: string;
  steps: readonly number[];
}

/**
 * One cycle length for the whole catalog. What sets a matrix apart is its
 * formation, its motion, and the stagger between cells, never how fast it runs,
 * so nothing reads slower than the pane next to it.
 */
const PULSE_DURATION_MS = 1400;

function stepsFromSequence(sequence: readonly number[]): number[] {
  const steps = Array.from({ length: 9 }, () => 0);
  sequence.forEach((cell, step) => {
    steps[cell] = step;
  });
  return steps;
}

function invertSteps(steps: readonly number[]): number[] {
  const maximum = Math.max(...steps);
  return steps.map((step) => maximum - step);
}

/** Rotate a row-major 3 by 3 timing grid 90 degrees clockwise. */
function rotateStepsClockwise(steps: readonly number[]): number[] {
  const rotated = Array.from({ length: 9 }, () => 0);

  for (let source = 0; source < steps.length; source += 1) {
    const row = Math.floor(source / 3);
    const column = source % 3;
    const targetRow = column;
    const targetColumn = 2 - row;
    rotated[targetRow * 3 + targetColumn] = steps[source]!;
  }

  return rotated;
}

function patternSignature(pattern: LitPattern): string {
  return JSON.stringify([
    pattern.steps,
    pattern.motion,
    pattern.durationMs,
    pattern.stepMs,
  ]);
}

/**
 * Add every clockwise quarter-turn wherever it creates a genuinely different
 * animation. Symmetric rotations and rotations already represented in the
 * pool are skipped. A rotated pattern keeps its source's movement and turns it
 * by the same angle, so the lighting and the motion stay locked together.
 */
function withRotatedVariants(
  patterns: readonly ThinkingPulsePattern[],
): ThinkingPulsePattern[] {
  const signatures = new Set(patterns.map(patternSignature));
  const rotatedPatterns: ThinkingPulsePattern[] = [];

  for (const pattern of patterns) {
    let steps = pattern.steps;

    for (const angle of [90, 180, 270] as const) {
      steps = rotateStepsClockwise(steps);
      const rotatedPattern: ThinkingPulsePattern = {
        ...pattern,
        id: `${pattern.id}-rotated-${angle}`,
        steps,
        turn: angle,
      };
      const signature = patternSignature(rotatedPattern);

      if (signatures.has(signature)) continue;
      signatures.add(signature);
      rotatedPatterns.push(rotatedPattern);
    }
  }

  return [...patterns, ...rotatedPatterns];
}

const PATHS: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["rows", [0, 1, 2, 3, 4, 5, 6, 7, 8]],
  ["row-snake", [0, 1, 2, 5, 4, 3, 6, 7, 8]],
  ["columns", [0, 3, 6, 1, 4, 7, 2, 5, 8]],
  ["column-snake", [0, 3, 6, 7, 4, 1, 2, 5, 8]],
  ["spiral-clockwise", [0, 1, 2, 5, 8, 7, 6, 3, 4]],
  ["spiral-counter", [2, 5, 8, 7, 6, 3, 0, 1, 4]],
  ["center-cross", [4, 1, 5, 7, 3, 0, 2, 8, 6]],
  ["center-diagonals", [4, 0, 2, 8, 6, 1, 5, 7, 3]],
  ["corner-orbit", [0, 2, 8, 6, 1, 5, 7, 3, 4]],
  ["main-diagonals", [0, 4, 8, 2, 6, 1, 3, 5, 7]],
  ["split-diagonals", [2, 4, 6, 0, 8, 1, 5, 7, 3]],
  ["diagonal-zigzag", [0, 1, 3, 6, 4, 2, 5, 7, 8]],
  ["diagonal-zag", [2, 1, 5, 8, 4, 0, 3, 7, 6]],
  ["knight-one", [0, 5, 6, 1, 8, 3, 2, 7, 4]],
  ["knight-two", [2, 3, 8, 1, 6, 5, 0, 7, 4]],
  ["pinwheel", [1, 2, 5, 8, 7, 6, 3, 0, 4]],
  ["edge-weave", [0, 4, 8, 5, 2, 1, 3, 6, 7]],
  ["outer-inner", [0, 2, 8, 6, 4, 1, 3, 5, 7]],
  ["rows-bottom-up", [6, 7, 8, 3, 4, 5, 0, 1, 2]],
  ["columns-right-first", [2, 5, 8, 1, 4, 7, 0, 3, 6]],
  ["spiral-in-counter", [0, 3, 6, 7, 8, 5, 2, 1, 4]],
  ["spiral-out-clockwise", [4, 0, 1, 2, 5, 8, 7, 6, 3]],
  ["letter-z", [0, 1, 2, 4, 6, 7, 8, 3, 5]],
  ["letter-s", [2, 1, 0, 4, 8, 7, 6, 3, 5]],
  ["letter-n", [6, 3, 0, 4, 8, 5, 2, 1, 7]],
  ["bowtie", [0, 6, 4, 2, 8, 1, 7, 3, 5]],
  ["perimeter-from-bottom", [7, 6, 3, 0, 1, 2, 5, 8, 4]],
  ["opposite-pairs", [0, 8, 2, 6, 1, 7, 3, 5, 4]],
  ["plus-sweep", [4, 3, 5, 1, 7, 0, 2, 6, 8]],
  ["knight-center-first", [4, 0, 5, 6, 1, 8, 3, 2, 7]],
  ["edge-then-corner", [1, 7, 3, 5, 0, 2, 6, 8, 4]],
  ["column-converge", [0, 2, 3, 5, 6, 8, 1, 7, 4]],
  ["row-converge", [0, 6, 1, 7, 2, 8, 3, 5, 4]],
  ["middle-out-rows", [3, 4, 5, 0, 1, 2, 6, 7, 8]],
  ["middle-out-columns", [1, 4, 7, 0, 3, 6, 2, 5, 8]],
  ["hourglass", [0, 2, 4, 6, 8, 1, 7, 3, 5]],
  ["helix", [0, 5, 6, 2, 3, 8, 7, 4, 1]],
  ["diagonal-fan", [0, 3, 1, 6, 4, 2, 7, 5, 8]],
  ["ricochet", [0, 4, 8, 5, 1, 3, 7, 6, 2]],
  ["starburst", [4, 0, 2, 6, 8, 1, 3, 5, 7]],
  ["funnel", [0, 2, 3, 5, 1, 7, 6, 8, 4]],
];

const WAVES: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["row-wave", [0, 0, 0, 1, 1, 1, 2, 2, 2]],
  ["column-wave", [0, 1, 2, 0, 1, 2, 0, 1, 2]],
  ["diagonal-down", [0, 1, 2, 1, 2, 3, 2, 3, 4]],
  ["diagonal-up", [2, 1, 0, 3, 2, 1, 4, 3, 2]],
  ["center-ripple", [2, 1, 2, 1, 0, 1, 2, 1, 2]],
  ["corner-ripple", [0, 1, 0, 1, 2, 1, 0, 1, 0]],
  ["checker", [0, 1, 0, 1, 0, 1, 0, 1, 0]],
  ["frame-wave", [0, 0, 0, 0, 1, 0, 0, 0, 0]],
  ["row-fold", [0, 0, 0, 1, 1, 1, 0, 0, 0]],
  ["column-fold", [0, 1, 0, 0, 1, 0, 0, 1, 0]],
  ["row-snake-wave", [0, 1, 2, 2, 1, 0, 0, 1, 2]],
  ["diagonal-pairs", [0, 2, 1, 2, 3, 2, 1, 2, 0]],
  ["sweep-wave", [0, 0, 1, 3, 2, 1, 3, 2, 2]],
  ["top-arc", [1, 0, 1, 2, 1, 2, 3, 2, 3]],
  ["bottom-arc", [3, 2, 3, 2, 1, 2, 1, 0, 1]],
  ["left-arc", [1, 2, 3, 0, 1, 2, 1, 2, 3]],
  ["right-arc", [3, 2, 1, 2, 1, 0, 3, 2, 1]],
  ["rain-wave", [0, 2, 1, 1, 3, 2, 2, 4, 3]],
  ["corner-block-wave", [0, 1, 2, 1, 1, 2, 2, 2, 2]],
  ["main-diagonal-fold", [0, 1, 2, 1, 0, 1, 2, 1, 0]],
  ["anti-diagonal-fold", [2, 1, 0, 1, 0, 1, 0, 1, 2]],
  ["spiral-band", [0, 0, 1, 3, 3, 1, 2, 2, 2]],
];

/**
 * Patterns with an explicit motion. -1 keeps a cell dark for the whole cycle;
 * every mask of lit cells is symmetric under a 180 degree rotation so partial
 * grids read as designed instead of broken. The echo and triplet motions make
 * each lit cell fire more than once per cycle.
 *
 * Anything that used to light fewer than half the cells now runs the bloom
 * motion instead: a springy pop that starts on the cells the sparse mask lit
 * first, then keeps going until all nine cells have bloomed.
 */
const ACCENTS: ReadonlyArray<
  readonly [string, readonly number[], ThinkingPulseMotion]
> = [
  ["corners-alternate", [0, 4, 2, 5, 6, 7, 3, 8, 1], "bloom"],
  ["corners-orbit-solo", [0, 4, 1, 5, 6, 7, 3, 8, 2], "bloom"],
  ["x-bloom", [1, -1, 1, -1, 0, -1, 1, -1, 1], "ripple"],
  ["x-chase", [0, -1, 1, -1, 2, -1, 3, -1, 4], "comet"],
  ["plus-bloom", [-1, 1, -1, 1, 0, 1, -1, 1, -1], "breathe"],
  ["plus-orbit", [-1, 0, -1, 3, 2, 1, -1, 4, -1], "triplet"],
  ["edge-orbit", [4, 0, 5, 3, 6, 1, 7, 2, 8], "bloom"],
  ["edge-pairs", [4, 0, 5, 2, 6, 3, 7, 1, 8], "bloom"],
  ["ring-orbit", [0, 1, 2, 7, -1, 3, 6, 5, 4], "comet"],
  ["ring-counter", [0, 7, 6, 1, -1, 5, 2, 3, 4], "spark"],
  ["ring-converge", [0, 1, 2, 3, -1, 3, 2, 1, 0], "ripple"],
  ["diagonal-solo", [0, 3, 4, 5, 1, 6, 7, 8, 2], "bloom"],
  ["anti-diagonal-solo", [3, 4, 0, 5, 1, 6, 2, 7, 8], "bloom"],
  ["rows-apart", [0, 0, 0, -1, -1, -1, 1, 1, 1], "blink"],
  ["rows-clap", [0, 1, 0, -1, -1, -1, 0, 1, 0], "echo"],
  ["columns-apart", [0, -1, 1, 0, -1, 1, 0, -1, 1], "swell"],
  ["columns-clap", [0, -1, 0, 1, -1, 1, 0, -1, 0], "triplet"],
  ["middle-row-pulse", [3, 4, 5, 0, 2, 1, 6, 7, 8], "bloom"],
  ["middle-column-pulse", [3, 0, 4, 5, 2, 6, 7, 1, 8], "bloom"],
  ["center-beat", [5, 1, 6, 2, 0, 3, 7, 4, 8], "bloom"],
  ["corner-pair-main", [0, 2, 3, 4, 5, 6, 7, 8, 1], "bloom"],
  ["corner-pair-anti", [2, 3, 0, 4, 5, 6, 1, 7, 8], "bloom"],
  ["vertical-gates", [2, 0, 3, 4, 5, 6, 7, 1, 8], "bloom"],
  ["horizontal-gates", [2, 3, 4, 0, 5, 1, 6, 7, 8], "bloom"],
  ["diamond-spin", [4, 0, 5, 1, 6, 3, 7, 2, 8], "bloom"],
  ["checker-echo", [0, 1, 0, 1, 0, 1, 0, 1, 0], "echo"],
  ["frame-echo", [0, 0, 0, 0, 1, 0, 0, 0, 0], "echo"],
  ["x-alternate", [0, -1, 0, -1, 1, -1, 0, -1, 0], "blink"],
  ["ring-skip", [0, 4, 1, 7, -1, 5, 3, 6, 2], "spark"],
  ["h-bridge", [0, -1, 0, 1, 2, 1, 0, -1, 0], "swell"],
  ["i-beam", [0, 0, 0, -1, 1, -1, 2, 2, 2], "settle"],
  ["x-collapse", [0, -1, 1, -1, 4, -1, 2, -1, 3], "comet"],
  ["plus-collapse", [-1, 0, -1, 3, 4, 1, -1, 2, -1], "ripple"],
  ["ring-beat", [0, 0, 0, 0, -1, 0, 0, 0, 0], "triplet"],
  ["x-beat", [0, -1, 0, -1, 0, -1, 0, -1, 0], "echo"],
  ["plus-beat", [-1, 0, -1, 0, 0, 0, -1, 0, -1], "triplet"],
  ["corner-beat", [0, 4, 1, 5, 6, 7, 2, 8, 3], "bloom"],
];

/**
 * Ten new timing formations paired with five distinct animation profiles.
 * Keeping the formations and profiles separate makes the 50 authored patterns
 * easy to audit while still giving each one a unique motion.
 */
const MATRIX_FORMATIONS: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["radial-burst", [4, 2, 4, 2, 0, 2, 4, 2, 4]],
  ["radial-collapse", [0, 2, 0, 2, 4, 2, 0, 2, 0]],
  ["corner-pinwheel", [0, 3, 1, 7, 8, 4, 2, 6, 5]],
  ["edge-pinwheel", [3, 0, 4, 7, 8, 1, 6, 5, 2]],
  ["double-helix", [0, 4, 8, 6, 2, 1, 5, 7, 3]],
  ["cross-stitch", [0, 5, 2, 7, 4, 1, 6, 3, 8]],
  ["corner-cascade", [0, 1, 3, 2, 4, 6, 5, 7, 8]],
  ["center-switchback", [5, 1, 6, 3, 0, 7, 4, 2, 8]],
  ["orbit-hop", [0, 3, 6, 7, 4, 1, 2, 5, 8]],
  ["woven-diamond", [2, 0, 4, 6, 1, 8, 5, 3, 7]],
];

const MATRIX_PROFILES: ReadonlyArray<
  readonly [string, ThinkingPulseMotion, number]
> = [
  ["quick", "chase", 48],
  ["soft", "breathe", 60],
  ["bright", "spark", 54],
  ["trailing", "echo", 66],
  ["elastic", "bloom", 72],
];

const MATRIX_PULSE_PATTERNS: readonly LitPattern[] =
  MATRIX_FORMATIONS.flatMap(([formationId, steps], formationIndex) =>
    MATRIX_PROFILES.map(([profileId, motion, stepMs]) => ({
      id: `${formationId}-${profileId}`,
      steps,
      motion,
      durationMs: PULSE_DURATION_MS,
      stepMs: stepMs + formationIndex,
    })),
  );

/**
 * A second bank of ten formations, paired with five motions that exist only
 * here. A brand new motion per profile means none of these 50 can collide with
 * an earlier signature, and the matrix gains five shapes of movement the first
 * bank never had: a glint, a heavy swell, a falling trail, a stepped climb, and
 * a circling wobble.
 */
const EXTRA_MATRIX_FORMATIONS: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["tide-fold", [0, 1, 2, 3, 4, 5, 8, 7, 6]],
  ["corner-braid", [0, 4, 1, 5, 8, 3, 2, 7, 6]],
  ["spiral-tri", [2, 3, 4, 1, 0, 5, 8, 7, 6]],
  ["zigzag-weave", [0, 5, 2, 7, 4, 1, 6, 3, 8]],
  ["star-sweep", [1, 6, 3, 8, 0, 7, 4, 5, 2]],
  ["ladder-climb", [8, 6, 7, 5, 3, 4, 2, 0, 1]],
  ["diamond-cascade", [3, 0, 3, 2, 1, 2, 5, 4, 5]],
  ["twin-comet", [0, 2, 4, 1, 3, 5, 6, 8, 7]],
  ["petal-open", [5, 2, 5, 3, 0, 3, 4, 1, 4]],
  ["lattice-hop", [0, 6, 1, 7, 4, 8, 2, 5, 3]],
];

const EXTRA_MATRIX_PROFILES: ReadonlyArray<
  readonly [string, ThinkingPulseMotion, number]
> = [
  ["glint", "shimmer", 45],
  ["heavy", "throb", 64],
  ["falling", "cascade", 56],
  ["stepped", "stutter", 44],
  ["circling", "orbit", 58],
];

const EXTRA_MATRIX_PULSE_PATTERNS: readonly LitPattern[] =
  EXTRA_MATRIX_FORMATIONS.flatMap(([formationId, steps], formationIndex) =>
    EXTRA_MATRIX_PROFILES.map(([profileId, motion, stepMs]) => ({
      id: `${formationId}-${profileId}`,
      steps,
      motion,
      durationMs: PULSE_DURATION_MS,
      stepMs: stepMs + formationIndex,
    })),
  );

/**
 * A third bank of ten formations with five more motions of its own. The same
 * trick as the bank above keeps its 50 signatures clear of everything else:
 * the motions exist nowhere but here. The moves it adds are a nervous tremble,
 * a hard snap, a smooth polish, a rolling lean, and a rising push.
 */
const THIRD_MATRIX_FORMATIONS: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["pulse-gate", [0, 2, 0, 4, 6, 4, 0, 2, 0]],
  ["tilt-sweep", [0, 2, 4, 1, 3, 5, 2, 4, 6]],
  ["chevron-run", [0, 3, 0, 1, 4, 1, 2, 5, 2]],
  ["quarter-turn", [3, 6, 7, 0, 8, 4, 2, 1, 5]],
  ["twin-arc", [2, 0, 2, 4, 1, 4, 6, 3, 6]],
  ["scatter-hop", [5, 0, 7, 2, 4, 6, 1, 8, 3]],
  ["fold-in", [0, 4, 1, 5, 8, 6, 2, 7, 3]],
  ["rung-climb", [6, 7, 8, 3, 5, 4, 0, 2, 1]],
  ["swirl-out", [4, 5, 6, 3, 0, 7, 2, 1, 8]],
  ["beacon-sweep", [0, 1, 0, 3, 2, 3, 4, 5, 4]],
];

const THIRD_MATRIX_PROFILES: ReadonlyArray<
  readonly [string, ThinkingPulseMotion, number]
> = [
  ["tremor", "quiver", 52],
  ["snap", "pop", 61],
  ["polish", "gleam", 68],
  ["rolling", "tumble", 43],
  ["rising", "surge", 70],
];

const THIRD_MATRIX_PULSE_PATTERNS: readonly LitPattern[] =
  THIRD_MATRIX_FORMATIONS.flatMap(([formationId, steps], formationIndex) =>
    THIRD_MATRIX_PROFILES.map(([profileId, motion, stepMs]) => ({
      id: `${formationId}-${profileId}`,
      steps,
      motion,
      durationMs: PULSE_DURATION_MS,
      stepMs: stepMs + formationIndex,
    })),
  );

/**
 * A fourth bank of ten formations, again with five motions of its own. Same
 * construction as the two banks above: exclusive motions keep its 50
 * signatures clear of the rest of the catalog. The moves it adds are a loose
 * wobble, a flare that blows out and recovers, a sink that drops away,
 * a sideways skid, and a halo that swells past its own edge.
 */
const FOURTH_MATRIX_FORMATIONS: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["arrow-north", [4, 0, 4, 3, 1, 3, 2, 5, 2]],
  ["arrow-east", [4, 3, 2, 0, 1, 5, 4, 3, 2]],
  ["comb-teeth", [0, 4, 0, 2, 6, 2, 1, 5, 1]],
  ["nested-square", [0, 1, 2, 5, 8, 3, 4, 7, 6]],
  ["clover-turn", [1, 5, 2, 6, 0, 7, 3, 8, 4]],
  ["step-ladder", [8, 5, 2, 7, 4, 1, 6, 3, 0]],
  ["wave-crest", [2, 0, 1, 5, 3, 4, 8, 6, 7]],
  ["cross-fade", [3, 1, 3, 0, 2, 0, 3, 1, 3]],
  ["corner-drift", [0, 2, 5, 1, 4, 7, 3, 6, 8]],
  ["pivot-swing", [6, 2, 0, 8, 4, 1, 7, 5, 3]],
];

const FOURTH_MATRIX_PROFILES: ReadonlyArray<
  readonly [string, ThinkingPulseMotion, number]
> = [
  ["wobbling", "wobble", 57],
  ["flaring", "flare", 72],
  ["sinking", "sink", 64],
  ["skidding", "skid", 49],
  ["haloing", "halo", 75],
];

const FOURTH_MATRIX_PULSE_PATTERNS: readonly LitPattern[] =
  FOURTH_MATRIX_FORMATIONS.flatMap(([formationId, steps], formationIndex) =>
    FOURTH_MATRIX_PROFILES.map(([profileId, motion, stepMs]) => ({
      id: `${formationId}-${profileId}`,
      steps,
      motion,
      durationMs: PULSE_DURATION_MS,
      stepMs: stepMs + formationIndex,
    })),
  );

/**
 * A fifth bank of ten formations with five more motions of its own. Every
 * formation here is a permutation of 0 through 8, so no cell shares a step
 * with another and each one has three genuinely different quarter-turns. The
 * moves it adds are a hard electrical crackle, a sideways drag and return, a
 * lighthouse sweep, a swing that crosses the cell, and a spring upward.
 */
const FIFTH_MATRIX_FORMATIONS: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["tide-race", [0, 5, 1, 6, 2, 7, 3, 8, 4]],
  ["anchor-drop", [2, 6, 3, 7, 0, 8, 4, 1, 5]],
  ["reef-fan", [5, 8, 6, 0, 3, 1, 7, 4, 2]],
  ["net-haul", [8, 3, 5, 1, 6, 0, 4, 7, 2]],
  ["gull-turn", [1, 4, 7, 8, 2, 5, 3, 6, 0]],
  ["mast-climb", [7, 2, 8, 4, 5, 3, 1, 6, 0]],
  ["keel-roll", [3, 7, 0, 5, 8, 2, 6, 1, 4]],
  ["harbour-sweep", [6, 1, 4, 2, 7, 8, 0, 5, 3]],
  ["lantern-swing", [4, 8, 2, 3, 1, 6, 5, 0, 7]],
  ["undercurrent", [2, 0, 7, 4, 6, 5, 8, 3, 1]],
];

const FIFTH_MATRIX_PROFILES: ReadonlyArray<
  readonly [string, ThinkingPulseMotion, number]
> = [
  ["crackling", "crackle", 52],
  ["dragging", "undertow", 78],
  ["beaming", "beacon", 67],
  ["swinging", "swing", 45],
  ["sprouting", "sprout", 74],
];

const FIFTH_MATRIX_PULSE_PATTERNS: readonly LitPattern[] =
  FIFTH_MATRIX_FORMATIONS.flatMap(([formationId, steps], formationIndex) =>
    FIFTH_MATRIX_PROFILES.map(([profileId, motion, stepMs]) => ({
      id: `${formationId}-${profileId}`,
      steps,
      motion,
      durationMs: PULSE_DURATION_MS,
      stepMs: stepMs + formationIndex,
    })),
  );

/**
 * A sixth bank of ten formations, again with five motions of its own. Unlike
 * every bank above it, none of these motions move a cell: they only take it
 * from dark to lit and back, so the matrix stays still and reads as a grid of
 * lamps rather than a grid in motion. The moves it adds are a soft lamp, a
 * wink, an ember that flares and decays, a stepped signal, and a long fade.
 * Each formation is a permutation of 0 through 8, so all three quarter-turns
 * of it stay distinct animations.
 */
const SIXTH_MATRIX_FORMATIONS: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["window-lights", [0, 4, 8, 5, 1, 6, 3, 7, 2]],
  ["street-lamps", [6, 2, 7, 0, 5, 3, 8, 1, 4]],
  ["marquee-blink", [1, 3, 5, 7, 0, 2, 4, 6, 8]],
  ["signal-box", [4, 7, 1, 8, 3, 0, 5, 2, 6]],
  ["porch-light", [3, 5, 0, 6, 8, 2, 1, 4, 7]],
  ["circuit-test", [7, 0, 6, 2, 4, 8, 5, 3, 1]],
  ["switch-board", [5, 1, 3, 4, 7, 6, 0, 8, 2]],
  ["relay-click", [2, 8, 4, 3, 6, 1, 7, 0, 5]],
  ["filament-warm", [8, 3, 1, 5, 2, 7, 6, 4, 0]],
  ["dial-glow", [1, 6, 2, 0, 7, 4, 8, 5, 3]],
];

const SIXTH_MATRIX_PROFILES: ReadonlyArray<
  readonly [string, ThinkingPulseMotion, number]
> = [
  ["lamping", "lamp", 58],
  ["winking", "wink", 50],
  ["smouldering", "ember", 66],
  ["signalling", "morse", 47],
  ["dimming", "fade", 71],
];

const SIXTH_MATRIX_PULSE_PATTERNS: readonly LitPattern[] =
  SIXTH_MATRIX_FORMATIONS.flatMap(([formationId, steps], formationIndex) =>
    SIXTH_MATRIX_PROFILES.map(([profileId, motion, stepMs]) => ({
      id: `${formationId}-${profileId}`,
      steps,
      motion,
      durationMs: PULSE_DURATION_MS,
      stepMs: stepMs + formationIndex,
    })),
  );

/**
 * A seventh bank of ten formations with five motions of its own, built like
 * the banks above: exclusive motions keep its 50 signatures clear of the rest
 * of the catalog, and every formation is a permutation of 0 through 8 so all
 * three quarter-turns stay distinct animations. The moves it adds are a float
 * up and down, a shove that drifts back, a diagonal glide, a landing bounce,
 * and a three-hop zigzag across the cell. Cadence matches the rest of the
 * catalog: one cycle length, staggers in the same band.
 */
const SEVENTH_MATRIX_FORMATIONS: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["cog-turn", [2, 5, 8, 1, 4, 7, 0, 3, 6]],
  ["escapement", [0, 7, 2, 5, 4, 3, 6, 1, 8]],
  ["ratchet-step", [6, 0, 3, 7, 1, 4, 8, 2, 5]],
  ["flywheel", [1, 2, 3, 0, 8, 4, 7, 6, 5]],
  ["piston-run", [3, 4, 5, 2, 1, 0, 6, 7, 8]],
  ["cam-lobe", [5, 6, 7, 4, 8, 0, 3, 2, 1]],
  ["spindle-wind", [8, 1, 6, 3, 5, 7, 0, 4, 2]],
  ["governor-swing", [4, 0, 5, 7, 2, 8, 1, 6, 3]],
  ["chain-drive", [0, 1, 2, 7, 8, 3, 6, 5, 4]],
  ["bellows-fold", [7, 3, 8, 0, 4, 6, 2, 5, 1]],
];

const SEVENTH_MATRIX_PROFILES: ReadonlyArray<
  readonly [string, ThinkingPulseMotion, number]
> = [
  ["bobbing", "bob", 46],
  ["jolting", "jolt", 63],
  ["gliding", "glide", 55],
  ["bouncing", "bounce", 69],
  ["zigzagging", "zigzag", 51],
];

const SEVENTH_MATRIX_PULSE_PATTERNS: readonly LitPattern[] =
  SEVENTH_MATRIX_FORMATIONS.flatMap(([formationId, steps], formationIndex) =>
    SEVENTH_MATRIX_PROFILES.map(([profileId, motion, stepMs]) => ({
      id: `${formationId}-${profileId}`,
      steps,
      motion,
      durationMs: PULSE_DURATION_MS,
      stepMs: stepMs + formationIndex,
    })),
  );

/**
 * An eighth bank of ten formations with five motions of its own, built to the
 * same rules as the banks above: exclusive motions keep its 50 signatures clear
 * of the rest of the catalog, and every formation is a permutation of 0 through
 * 8 so all three quarter-turns stay distinct animations. The moves it adds are
 * an outward spiral, an arc up and over, a turn edge-on and back, a struck
 * note ringing out, and a wingbeat. Cadence matches the rest of the catalog:
 * one cycle length, staggers in the same band.
 */
const EIGHTH_MATRIX_FORMATIONS: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["shuttle-pass", [0, 3, 6, 7, 8, 5, 4, 1, 2]],
  ["heddle-lift", [6, 3, 0, 4, 7, 8, 5, 2, 1]],
  ["reed-beat", [1, 0, 5, 8, 4, 2, 3, 7, 6]],
  ["treadle-fall", [8, 4, 0, 2, 6, 3, 5, 1, 7]],
  ["bobbin-wind", [3, 8, 1, 6, 0, 4, 2, 7, 5]],
  ["selvedge-turn", [5, 2, 7, 0, 3, 6, 8, 4, 1]],
  ["twill-climb", [7, 1, 4, 5, 2, 0, 6, 8, 3]],
  ["warp-cross", [4, 6, 3, 1, 5, 8, 7, 0, 2]],
  ["damask-fold", [2, 7, 8, 3, 1, 5, 0, 6, 4]],
  ["carder-comb", [1, 5, 6, 8, 7, 2, 4, 3, 0]],
];

const EIGHTH_MATRIX_PROFILES: ReadonlyArray<
  readonly [string, ThinkingPulseMotion, number]
> = [
  ["spiralling", "spiral", 47],
  ["vaulting", "vault", 59],
  ["flipping", "flip", 65],
  ["chiming", "chime", 53],
  ["fluttering", "flutter", 44],
];

const EIGHTH_MATRIX_PULSE_PATTERNS: readonly LitPattern[] =
  EIGHTH_MATRIX_FORMATIONS.flatMap(([formationId, steps], formationIndex) =>
    EIGHTH_MATRIX_PROFILES.map(([profileId, motion, stepMs]) => ({
      id: `${formationId}-${profileId}`,
      steps,
      motion,
      durationMs: PULSE_DURATION_MS,
      stepMs: stepMs + formationIndex,
    })),
  );

/**
 * A ninth bank of ten formations with five motions of its own, built to the
 * same rules as the banks above: exclusive motions keep its 50 signatures clear
 * of the rest of the catalog, and every formation is a permutation of 0 through
 * 8 so all three quarter-turns stay distinct animations. The moves it adds are
 * a slow wind up and snap open, a dart across the cell, a rise that drifts off,
 * a climb in even steps, and a drop hanging and letting go. Cadence matches
 * the rest of the catalog: one cycle length, staggers in the same band.
 */
const NINTH_MATRIX_FORMATIONS: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["furrow-turn", [0, 5, 6, 1, 4, 7, 2, 3, 8]],
  ["seed-drill", [3, 0, 4, 8, 1, 5, 7, 6, 2]],
  ["vine-climb", [8, 5, 2, 6, 4, 1, 7, 3, 0]],
  ["blossom-set", [4, 1, 7, 2, 0, 8, 6, 3, 5]],
  ["graft-join", [1, 6, 3, 8, 2, 0, 5, 7, 4]],
  ["trellis-weave", [2, 7, 5, 0, 3, 8, 4, 1, 6]],
  ["sap-rise", [6, 2, 8, 4, 7, 1, 3, 0, 5]],
  ["orchard-row", [5, 8, 1, 3, 6, 2, 0, 4, 7]],
  ["windfall-drop", [7, 4, 0, 5, 8, 3, 1, 2, 6]],
  ["hedge-clip", [3, 1, 8, 6, 5, 4, 2, 0, 7]],
];

const NINTH_MATRIX_PROFILES: ReadonlyArray<
  readonly [string, ThinkingPulseMotion, number]
> = [
  ["winding", "recoil", 56],
  ["darting", "dart", 48],
  ["wafting", "waft", 73],
  ["ratcheting", "ratchet", 62],
  ["dripping", "drip", 67],
];

const NINTH_MATRIX_PULSE_PATTERNS: readonly LitPattern[] =
  NINTH_MATRIX_FORMATIONS.flatMap(([formationId, steps], formationIndex) =>
    NINTH_MATRIX_PROFILES.map(([profileId, motion, stepMs]) => ({
      id: `${formationId}-${profileId}`,
      steps,
      motion,
      durationMs: PULSE_DURATION_MS,
      stepMs: stepMs + formationIndex,
    })),
  );

/**
 * A tenth bank of ten formations with five motions of its own: a rise that
 * lingers on the way down, a quick flash with a long tail, a clean single
 * pulse, a double heartbeat, and a bright hit with an echo. Every formation is
 * a permutation of 0 through 8, so all three quarter-turns stay distinct
 * animations.
 */
const TENTH_MATRIX_FORMATIONS: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["storm-eye", [8, 1, 5, 4, 0, 2, 7, 3, 6]],
  ["trade-wind", [1, 4, 6, 0, 2, 7, 3, 5, 8]],
  ["jet-stream", [3, 4, 2, 8, 1, 5, 0, 7, 6]],
  ["cloud-burst", [1, 5, 3, 7, 0, 8, 4, 6, 2]],
  ["fork-lightning", [7, 0, 6, 2, 1, 5, 8, 3, 4]],
  ["rain-shadow", [5, 2, 0, 7, 4, 1, 8, 6, 3]],
  ["monsoon-turn", [6, 5, 4, 7, 2, 3, 8, 1, 0]],
  ["aurora-veil", [4, 5, 8, 2, 3, 7, 0, 1, 6]],
  ["crosswind", [4, 2, 6, 0, 8, 1, 7, 3, 5]],
  ["doldrums", [4, 3, 8, 5, 0, 7, 6, 1, 2]],
];

const TENTH_MATRIX_PROFILES: ReadonlyArray<
  readonly [string, ThinkingPulseMotion, number]
> = [
  ["inhaling", "inhale", 54],
  ["exhaling", "exhale", 66],
  ["swirling", "vortex", 50],
  ["beating", "heartbeat", 70],
  ["ricocheting", "ricochet", 58],
];

const TENTH_MATRIX_PULSE_PATTERNS: readonly LitPattern[] =
  TENTH_MATRIX_FORMATIONS.flatMap(([formationId, steps], formationIndex) =>
    TENTH_MATRIX_PROFILES.map(([profileId, motion, stepMs]) => ({
      id: `${formationId}-${profileId}`,
      steps,
      motion,
      durationMs: PULSE_DURATION_MS,
      stepMs: stepMs + formationIndex,
    })),
  );

/**
 * An eleventh bank of ten formations with five motions of its own: five more
 * single and double pulses that differ in how soon they peak and how long they
 * hold. Same construction rules: exclusive motions, permutation formations.
 */
const ELEVENTH_MATRIX_FORMATIONS: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["downbeat", [0, 3, 6, 7, 1, 4, 5, 8, 2]],
  ["syncopation", [1, 0, 2, 4, 3, 5, 7, 6, 8]],
  ["arpeggio", [5, 8, 2, 7, 1, 4, 0, 3, 6]],
  ["glissando", [7, 5, 0, 6, 1, 3, 2, 4, 8]],
  ["fermata", [1, 6, 2, 5, 0, 7, 4, 8, 3]],
  ["staccato", [0, 2, 4, 7, 8, 6, 5, 3, 1]],
  ["crescendo", [6, 3, 7, 1, 8, 2, 4, 0, 5]],
  ["counterpoint", [1, 6, 0, 3, 8, 2, 5, 7, 4]],
  ["rubato", [3, 1, 7, 5, 8, 0, 2, 6, 4]],
  ["coda", [2, 0, 4, 6, 8, 7, 5, 1, 3]],
];

const ELEVENTH_MATRIX_PROFILES: ReadonlyArray<
  readonly [string, ThinkingPulseMotion, number]
> = [
  ["pinching", "pinch", 52],
  ["squeezing", "squeeze", 61],
  ["shearing", "shear", 47],
  ["leaning", "lean", 64],
  ["rocking", "rock", 56],
];

const ELEVENTH_MATRIX_PULSE_PATTERNS: readonly LitPattern[] =
  ELEVENTH_MATRIX_FORMATIONS.flatMap(([formationId, steps], formationIndex) =>
    ELEVENTH_MATRIX_PROFILES.map(([profileId, motion, stepMs]) => ({
      id: `${formationId}-${profileId}`,
      steps,
      motion,
      durationMs: PULSE_DURATION_MS,
      stepMs: stepMs + formationIndex,
    })),
  );

const BASE_PATTERNS: readonly BasePattern[] = [
  ...PATHS.map(([id, sequence]) => ({ id, steps: stepsFromSequence(sequence) })),
  ...WAVES.map(([id, steps]) => ({ id, steps })),
];

const MOTIONS: readonly ThinkingPulseMotion[] = [
  "chase",
  "blink",
  "ripple",
  "comet",
  "breathe",
  "flicker",
  "swell",
  "drift",
  "sway",
  "spark",
  "settle",
];

/**
 * Every base path and wave in both directions, plus the accent set.
 *
 * Every pattern shares one cycle length, so what keeps a signature unique is the
 * formation, the motion, and the stagger. In the base pool motion and stagger
 * step through cycles of 11 and 6, which only realign after 66 entries, and a
 * reverse offsets its stagger by 7 so it can never land on a forward value.
 * Accents carry their own motion and a stagger series that misses the base one
 * entirely. The matrix banks are unique by formation and motion alone.
 */
const LIT_PULSE_PATTERNS: readonly LitPattern[] = [
  ...BASE_PATTERNS.flatMap((base, index) => {
    const stepMs = 42 + (index % 6) * 13;
    return [
      {
        id: `${base.id}-forward`,
        steps: base.steps,
        motion: MOTIONS[index % MOTIONS.length],
        durationMs: PULSE_DURATION_MS,
        stepMs,
      },
      {
        id: `${base.id}-reverse`,
        steps: invertSteps(base.steps),
        motion: MOTIONS[(index + 2) % MOTIONS.length],
        durationMs: PULSE_DURATION_MS,
        stepMs: stepMs + 7,
      },
    ];
  }),
  ...ACCENTS.map(([id, steps, motion], index) => ({
    id,
    steps,
    motion,
    durationMs: PULSE_DURATION_MS,
    stepMs: 48 + (index % 5) * 16,
  })),
  ...MATRIX_PULSE_PATTERNS,
  ...EXTRA_MATRIX_PULSE_PATTERNS,
  ...THIRD_MATRIX_PULSE_PATTERNS,
  ...FOURTH_MATRIX_PULSE_PATTERNS,
  ...FIFTH_MATRIX_PULSE_PATTERNS,
  ...SIXTH_MATRIX_PULSE_PATTERNS,
  ...SEVENTH_MATRIX_PULSE_PATTERNS,
  ...EIGHTH_MATRIX_PULSE_PATTERNS,
  ...NINTH_MATRIX_PULSE_PATTERNS,
  ...TENTH_MATRIX_PULSE_PATTERNS,
  ...ELEVENTH_MATRIX_PULSE_PATTERNS,
];

if (CHOREOGRAPHIES.length < LIT_PULSE_PATTERNS.length) {
  throw new Error("The choreography catalog is smaller than the lighting pool");
}

/**
 * Every authored pattern gets a movement of its own, dealt in catalog order so
 * neighbours in the pool come from different families.
 */
const ORIGINAL_PULSE_PATTERNS: readonly ThinkingPulsePattern[] =
  LIT_PULSE_PATTERNS.map((pattern, index) => ({
    ...pattern,
    choreography: CHOREOGRAPHIES[index]!.id,
    turn: 0,
  }));

/**
 * The authored pool plus every distinct 90, 180, and 270 degree variant.
 * Rotating the timing grid keeps all lighting and masks valid while giving
 * directional movements every possible orientation.
 */
export const THINKING_PULSE_PATTERNS: readonly ThinkingPulsePattern[] =
  withRotatedVariants(ORIGINAL_PULSE_PATTERNS);

const pickPattern = createCooldownPicker(
  THINKING_PULSE_PATTERNS,
  THINKING_PULSE_PATTERNS[0]!,
  Math.random,
  { poolId: "thinking-pulse-patterns" },
);

/** Shared across panes, matching the greeting selector's 70% pool cooldown. */
export function nextThinkingPulsePattern(): ThinkingPulsePattern {
  return pickPattern();
}

/** Enough for any plausible number of live thinking clusters. */
const REGISTRY_LIMIT = 128;

/**
 * Thinking clusters remount when a pane is re-parented (tab switch, split).
 * Component state cannot survive that; keying the draw off a stable cluster id
 * keeps the same matrix running instead of rolling a new pattern mid-wait.
 */
const patternAssignments = new Map<string, ThinkingPulsePattern>();

/** Same pattern for the same cluster across remounts; a new id draws again. */
export function thinkingPulsePatternFor(clusterId: string): ThinkingPulsePattern {
  const existing = patternAssignments.get(clusterId);
  if (existing) return existing;

  const pattern = nextThinkingPulsePattern();
  if (patternAssignments.size >= REGISTRY_LIMIT) {
    const oldest = patternAssignments.keys().next().value;
    if (oldest !== undefined) patternAssignments.delete(oldest);
  }
  patternAssignments.set(clusterId, pattern);
  return pattern;
}
