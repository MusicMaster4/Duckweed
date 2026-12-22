/**
 * Building blocks for the thinking indicator's choreographies.
 *
 * A choreography sets the 3 by 3 matrix in motion. Its nine dots, one per cell,
 * start from the matrix, turn, trade, slide or ripple, and come back to it, all
 * inside an 18 by 18 box. It never draws some other picture with the dots: at
 * any moment the figure should still read as the matrix being handled.
 *
 * It only decides where a dot is; which dot is lit, and when, still comes from
 * the thinking pulse pattern.
 */

export const BOX = 18;
/** Middle of the box on both axes. */
export const C = 9;
export const TAU = Math.PI * 2;
/** Dot diameter in px. Every dot in every choreography uses it. */
export const DOT = 2.2;
/** Resting positions: the 3 by 3 matrix a settled indicator shows. */
export const REST = [5, 9, 13] as const;
/** Matrix spacing while a choreography runs, a touch wider than at rest. */
export const G = 4.6;

export type Vec2 = readonly [number, number];

export interface Pose {
  x: number;
  y: number;
  /** Fade while a dot wraps round an edge. Defaults to 1. */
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

function bounceOut(t: number): number {
  let c = clamp01(t);
  const n = 7.5625;
  const d = 2.75;
  if (c < 1 / d) return n * c * c;
  if (c < 2 / d) return n * (c -= 1.5 / d) * c + 0.75;
  if (c < 2.5 / d) return n * (c -= 2.25 / d) * c + 0.9375;
  return n * (c -= 2.625 / d) * c + 0.984375;
}

/** One smooth bump of the given width at the start of p in 0..1, else 0. */
export function bump(p: number, width: number): number {
  return p < width ? Math.sin((Math.PI * p) / width) ** 2 : 0;
}

/* -- Layout -------------------------------------------------------------- */

/** Matrix perimeter, clockwise from the top-left corner. */
export const RING = [0, 1, 2, 5, 8, 7, 6, 3] as const;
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

/** The hub: a dot that keeps the middle of the matrix. */
export const still = (cell: number, x = C, y = C): Dot => ({
  cell,
  at: () => ({ x, y }),
});

/* -- Engines ------------------------------------------------------------- */

export type Ease = (t: number) => number;

/** How a mechanical step lands: gliding in, overshooting, or clacking home. */
export const EASES = {
  glide: easeIO,
  spring: easeOutBack,
  clack: bounceOut,
} as const satisfies Record<string, Ease>;

export type EaseName = keyof typeof EASES;

export interface Cycle {
  /** Cells whose dots move on, each to the next one listed, the last to the first. */
  cells: readonly number[];
  /** Way round for a pair, where both ways are equally long. Clockwise is 1. */
  way?: 1 | -1;
}

/** A pair of cells trading places. */
export const pair = (a: number, b: number, way: 1 | -1 = 1): Cycle => ({ cells: [a, b], way });

/** Every way round reversed: the move that undoes a phase. */
const undo = (phase: readonly Cycle[]): Cycle[] =>
  phase.map(({ cells, way }) => ({
    cells: [...cells].reverse(),
    way: way === undefined ? undefined : way === 1 ? -1 : 1,
  }));

/** A list of phases followed by its own undoing, so it always ends at home. */
export const thereAndBack = (phases: readonly (readonly Cycle[])[]): Cycle[][] => [
  ...phases.map((phase) => [...phase]),
  ...[...phases].reverse().map(undo),
];

/** Phases beyond this make a loop too long to ever read as one. */
const MAX_PHASES = 28;

/**
 * Dots move between cells in cycles, phase after phase, each cycle swinging
 * round its own middle: a pair waltzes, a block of four turns like a cog. Cells
 * name positions, not dots. The list repeats until every dot is home, which is
 * what closes the loop.
 */
export function cycleDots(
  phases: readonly (readonly Cycle[])[],
  ease: Ease,
): { dots: Dot[]; phaseCount: number } {
  const where = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const before: number[][] = where.map(() => []);
  const swings: ({ x: number; y: number; angle: number } | null)[][] = where.map(() => []);
  let phaseCount = 0;

  do {
    for (const phase of phases) {
      const next = [...where];
      for (let dot = 0; dot < 9; dot += 1) {
        const from = where[dot]!;
        before[dot]![phaseCount] = from;
        swings[dot]![phaseCount] = null;
        const cycle = phase.find(({ cells }) => cells.includes(from));
        if (!cycle) continue;

        const { cells, way = 1 } = cycle;
        const to = cells[(cells.indexOf(from) + 1) % cells.length]!;
        const points = cells.map((cell) => gridXY(cell));
        const x = points.reduce((sum, point) => sum + point[0], 0) / points.length;
        const y = points.reduce((sum, point) => sum + point[1], 0) / points.length;
        const [fx, fy] = gridXY(from);
        const [tx, ty] = gridXY(to);
        let angle = Math.atan2(ty - y, tx - x) - Math.atan2(fy - y, fx - x);
        if (cells.length === 2) angle = Math.PI * way;
        else if (angle > Math.PI) angle -= TAU;
        else if (angle < -Math.PI) angle += TAU;
        swings[dot]![phaseCount] = { x, y, angle };
        next[dot] = to;
      }
      next.forEach((cell, dot) => {
        where[dot] = cell;
      });
      phaseCount += 1;
    }
  } while (phaseCount < MAX_PHASES && where.some((cell, dot) => cell !== dot));

  if (where.some((cell, dot) => cell !== dot)) {
    throw new Error("cycleDots: the phases never bring every dot home");
  }

  const dots = where.map((_, dot): Dot => ({
    cell: dot,
    at(u) {
      const clock = frac(u) * phaseCount;
      const phase = Math.floor(clock) % phaseCount;
      const [x, y] = gridXY(before[dot]![phase]!);
      const swing = swings[dot]![phase];
      if (!swing) return { x, y };
      const angle = swing.angle * ease(frac(clock) / 0.96);
      const dx = x - swing.x;
      const dy = y - swing.y;
      return {
        x: swing.x + dx * Math.cos(angle) - dy * Math.sin(angle),
        y: swing.y + dx * Math.sin(angle) + dy * Math.cos(angle),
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
export function shiftDots(
  moves: readonly ShiftMove[],
  ease: Ease,
): {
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

      const v = ease(frac(frac(u) * moveCount) / 0.96);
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
