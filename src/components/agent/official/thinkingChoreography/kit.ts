/**
 * Building blocks for the thinking indicator's choreographies.
 *
 * A choreography moves nine dots, one per cell of the old 3 by 3 matrix, along
 * looping paths inside an 18 by 18 box. It only decides where a dot is; which
 * dot is lit, and when, still comes from the thinking pulse pattern.
 */

export const BOX = 18;
/** Middle of the box on both axes. */
export const C = 9;
export const TAU = Math.PI * 2;
/** Dot diameter in px. Every dot in every choreography uses it. */
export const DOT = 2.2;
/** Resting positions: the 3 by 3 matrix a settled indicator shows. */
export const REST = [5, 9, 13] as const;
/** Grid spacing used by the grid based choreographies while they run. */
export const G = 4.6;

export type Vec2 = readonly [number, number];
export type Vec3 = readonly [number, number, number];

export interface Pose {
  x: number;
  y: number;
  /** Depth cue only: near dots grow, far dots shrink. Defaults to 1. */
  s?: number;
  /** Depth or entrance fade. Defaults to 1. */
  o?: number;
}

export interface Dot {
  /** Matrix cell (0 to 8) whose lighting this dot carries. */
  cell: number;
  /** Times this dot's own loop repeats per choreography loop. Defaults to 1. */
  cycles?: number;
  /** Pose over one pass of the dot's own loop; u runs 0 to 1 and must wrap. */
  at(u: number): Pose;
}

export interface Choreography {
  loopMs: number;
  /** Samples taken per dot loop before simplification. Defaults to 96. */
  samples?: number;
  dots: Dot[];
}

export interface ChoreographyEntry {
  id: string;
  family: string;
  build(): Choreography;
}

export interface Family {
  name: string;
  /** Whether a mirror image reads as a different movement. */
  chiral: boolean;
  entries: ChoreographyEntry[];
}

export function family<P>(
  name: string,
  chiral: boolean,
  variants: ReadonlyArray<readonly [string, P]>,
  build: (params: P) => Choreography,
): Family {
  return {
    name,
    chiral,
    entries: variants.map(([variant, params]) => ({
      id: `${name}-${variant}`,
      family: name,
      build: () => build(params),
    })),
  };
}

/* -- Math ---------------------------------------------------------------- */

export const frac = (v: number) => v - Math.floor(v);
export const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

export function smooth(t: number): number {
  const c = clamp01(t);
  return c * c * (3 - 2 * c);
}

export function easeIO(t: number): number {
  const c = clamp01(t);
  return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2;
}

export function easeOutBack(t: number): number {
  const c = clamp01(t);
  const k = 1.70158;
  return 1 + (k + 1) * Math.pow(c - 1, 3) + k * Math.pow(c - 1, 2);
}

export function bounceOut(t: number): number {
  let c = clamp01(t);
  const n = 7.5625;
  const d = 2.75;
  if (c < 1 / d) return n * c * c;
  if (c < 2 / d) return n * (c -= 1.5 / d) * c + 0.75;
  if (c < 2.5 / d) return n * (c -= 2.25 / d) * c + 0.9375;
  return n * (c -= 2.625 / d) * c + 0.984375;
}

/** Triangle wave with period 1: 1 at v = 0, -1 at v = 0.5. */
export const tri = (v: number) => 2 * Math.abs(2 * frac(v) - 1) - 1;

/** 0 at both ends of p in 0..1, 1 in between. Hides a dot while it wraps. */
export function fade(p: number, head = 0.12, tail = 0.14): number {
  return smooth(p / head) * (1 - smooth((p - (1 - tail)) / tail));
}

/** One smooth bump of the given width at the start of p in 0..1, else 0. */
export function bump(p: number, width: number): number {
  return p < width ? Math.sin((Math.PI * p) / width) ** 2 : 0;
}

/** Deterministic pseudo random value in 0..1 for an index. */
export function hash(i: number, salt = 0): number {
  const v = Math.sin(i * 127.1 + salt * 311.7) * 43758.5453;
  return v - Math.floor(v);
}

/* -- Layout -------------------------------------------------------------- */

/** Matrix perimeter, clockwise from the top-left corner. */
export const RING = [0, 1, 2, 5, 8, 7, 6, 3] as const;
/** All nine cells, perimeter first and the centre last. */
export const RING9 = [1, 2, 5, 8, 7, 6, 3, 0, 4] as const;

/** Column and row of a cell, each -1, 0 or 1. */
export const col = (cell: number) => (cell % 3) - 1;
export const row = (cell: number) => Math.floor(cell / 3) - 1;

/** Offset of a cell from the centre on the running grid. */
export const gridOff = (cell: number, spacing = G): Vec2 => [
  col(cell) * spacing,
  row(cell) * spacing,
];

export const gridXY = (cell: number, spacing = G): Vec2 => [
  C + col(cell) * spacing,
  C + row(cell) * spacing,
];

/** Angle of the k-th perimeter cell, as seen from the centre. */
export const ringAngle = (k: number) => (-135 + 45 * k) * (Math.PI / 180);

export const polar = (r: number, a: number): Vec2 => [
  C + r * Math.cos(a),
  C + r * Math.sin(a),
];

export const still = (cell: number, x = C, y = C): Dot => ({
  cell,
  at: () => ({ x, y }),
});

/* -- Three dimensions ---------------------------------------------------- */

export const rotX = ([x, y, z]: Vec3, a: number): Vec3 => [
  x,
  y * Math.cos(a) - z * Math.sin(a),
  y * Math.sin(a) + z * Math.cos(a),
];

export const rotY = ([x, y, z]: Vec3, a: number): Vec3 => [
  x * Math.cos(a) + z * Math.sin(a),
  y,
  -x * Math.sin(a) + z * Math.cos(a),
];

export const rotZ = ([x, y, z]: Vec3, a: number): Vec3 => [
  x * Math.cos(a) - y * Math.sin(a),
  x * Math.sin(a) + y * Math.cos(a),
  z,
];

/**
 * Project a point given in units of `radius` px. z runs -1 (far) to 1 (near)
 * and only shows as size and brightness.
 */
export function project([x, y, z]: Vec3, radius: number): Pose {
  const depth = (clamp01((z + 1) / 2));
  return {
    x: C + x * radius,
    y: C + y * radius,
    // Far dots stay well visible: depth is a hint, not a fade to nothing.
    s: 0.8 + 0.35 * depth,
    o: 0.72 + 0.28 * depth,
  };
}

/* -- Paths --------------------------------------------------------------- */

/** Closed polyline walked at constant speed; p runs 0 to 1 around it. */
export function polyPath(points: readonly Vec2[]): (p: number) => Vec2 {
  const lengths: number[] = [];
  let total = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    lengths.push(length);
    total += length;
  }
  return (p) => {
    let distance = frac(p) * total;
    for (let i = 0; i < points.length; i += 1) {
      const length = lengths[i]!;
      if (distance <= length || i === points.length - 1) {
        const a = points[i]!;
        const b = points[(i + 1) % points.length]!;
        const t = length === 0 ? 0 : Math.min(1, distance / length);
        return [lerp(a[0], b[0], t), lerp(a[1], b[1], t)];
      }
      distance -= length;
    }
    return points[0]!;
  };
}

/** Sample a parametric closed curve into a polyline for constant speed travel. */
export function curvePath(
  curve: (t: number) => Vec2,
  segments = 120,
): (p: number) => Vec2 {
  const points: Vec2[] = [];
  for (let i = 0; i < segments; i += 1) points.push(curve(i / segments));
  return polyPath(points);
}

/** Regular polygon or star outline around the centre. */
export function polygon(
  sides: number,
  radius: number,
  options: { skip?: number; inner?: number; turn?: number } = {},
): Vec2[] {
  const { skip = 1, inner, turn = -Math.PI / 2 } = options;
  const points: Vec2[] = [];
  const count = inner === undefined ? sides : sides * 2;
  for (let i = 0; i < count; i += 1) {
    const r = inner !== undefined && i % 2 === 1 ? inner : radius;
    const a = turn + (i * skip * TAU) / count;
    points.push(polar(r, a));
  }
  return points;
}

/* -- Engines ------------------------------------------------------------- */

export type SwapArc = "alternate" | "clockwise";

/**
 * Dots trade places in pairs, phase after phase. `phases` names positions, not
 * dots: each phase swaps whoever currently sits on the listed pairs. The list
 * repeats until every dot is home again, which is what makes the loop seamless.
 */
export function swapDots(
  home: readonly Vec2[],
  cells: readonly number[],
  phases: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
  arc: SwapArc = "alternate",
): { dots: Dot[]; phaseCount: number } {
  const count = home.length;
  const where = Array.from({ length: count }, (_, i) => i);
  const before: number[][] = Array.from({ length: count }, () => []);
  const partner: (number | null)[][] = Array.from({ length: count }, () => []);
  let total = 0;

  for (let repeat = 0; repeat < 24; repeat += 1) {
    for (const phase of phases) {
      for (let dot = 0; dot < count; dot += 1) {
        before[dot]![total] = where[dot]!;
        partner[dot]![total] = null;
      }
      for (const [a, b] of phase) {
        const dotA = where.indexOf(a);
        const dotB = where.indexOf(b);
        partner[dotA]![total] = b;
        partner[dotB]![total] = a;
        where[dotA] = b;
        where[dotB] = a;
      }
      total += 1;
    }
    if (where.every((position, dot) => position === dot)) break;
  }

  if (!where.every((position, dot) => position === dot)) {
    throw new Error("swapDots: the phases never bring every dot home");
  }

  const phaseCount = total;
  const dots = Array.from({ length: count }, (_, dot): Dot => ({
    cell: cells[dot]!,
    at(u) {
      const phase = Math.floor(frac(u) * phaseCount) % phaseCount;
      const from = home[before[dot]![phase]!]!;
      const other = partner[dot]![phase];
      if (other === null || other === undefined) return { x: from[0], y: from[1] };
      const to = home[other]!;
      const t = easeIO(frac(frac(u) * phaseCount) / 0.96);
      const mx = (from[0] + to[0]) / 2;
      const my = (from[1] + to[1]) / 2;
      const sign = arc === "clockwise" || phase % 2 === 0 ? 1 : -1;
      const angle = Math.PI * t * sign;
      const dx = from[0] - mx;
      const dy = from[1] - my;
      return {
        x: mx + dx * Math.cos(angle) - dy * Math.sin(angle),
        y: my + dx * Math.sin(angle) + dy * Math.cos(angle),
      };
    },
  }));

  return { dots, phaseCount };
}

export interface ShiftMove {
  axis: "row" | "col";
  /** Direction per row (or column): -1, 0 or 1. */
  dirs: readonly [number, number, number];
}

/**
 * Rows and columns slide one cell at a time; a dot pushed off one edge comes
 * back in on the opposite one. The move list repeats until the grid is whole.
 */
export function shiftDots(moves: readonly ShiftMove[]): {
  dots: Dot[];
  moveCount: number;
} {
  const state = Array.from({ length: 9 }, (_, i): [number, number] => [
    i % 3,
    Math.floor(i / 3),
  ]);
  const before: [number, number][][] = Array.from({ length: 9 }, () => []);
  const plan: ShiftMove[] = [];
  const isHome = () =>
    state.every(([c, r], i) => c === i % 3 && r === Math.floor(i / 3));

  for (let repeat = 0; repeat < 16; repeat += 1) {
    for (const move of moves) {
      for (let dot = 0; dot < 9; dot += 1) {
        const [c, r] = state[dot]!;
        before[dot]![plan.length] = [c, r];
        state[dot] =
          move.axis === "row"
            ? [(c + move.dirs[r]! + 3) % 3, r]
            : [c, (r + move.dirs[c]! + 3) % 3];
      }
      plan.push(move);
    }
    if (isHome()) break;
  }

  if (!isHome()) throw new Error("shiftDots: the moves never restore the grid");

  const moveCount = plan.length;
  const slot = (index: number) => C + (index - 1) * G;
  const dots = Array.from({ length: 9 }, (_, dot): Dot => ({
    cell: dot,
    at(u) {
      const index = Math.floor(frac(u) * moveCount) % moveCount;
      const move = plan[index]!;
      const [c, r] = before[dot]![index]!;
      const horizontal = move.axis === "row";
      const dir = horizontal ? move.dirs[r]! : move.dirs[c]!;
      const from = horizontal ? c : r;
      if (dir === 0) return { x: slot(c), y: slot(r) };

      const v = easeIO(frac(frac(u) * moveCount) / 0.96);
      const raw = from + dir;
      let position: number;
      let size = 1;
      if (raw >= 0 && raw <= 2) {
        position = lerp(slot(from), slot(raw), v);
      } else {
        const wrapped = (raw + 3) % 3;
        position =
          v < 0.5 ? slot(from) + dir * G * v : slot(wrapped) - dir * G * (1 - v);
        size = smooth((Math.abs(v - 0.5) - 0.06) / 0.4);
      }
      return horizontal
        ? { x: position, y: slot(r), o: size }
        : { x: slot(c), y: position, o: size };
    },
  }));

  return { dots, moveCount };
}
