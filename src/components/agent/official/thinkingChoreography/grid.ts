import {
  bounceOut,
  bump,
  C,
  clamp01,
  col,
  type Dot,
  easeIO,
  easeOutBack,
  family,
  type Family,
  frac,
  G,
  gridOff,
  gridXY,
  lerp,
  polyPath,
  RING,
  RING9,
  row,
  shiftDots,
  type ShiftMove,
  smooth,
  still,
  swapDots,
  type SwapArc,
  TAU,
  type Vec2,
} from "./kit";

/* The matrix itself, set in motion: regrouping, shuffling, rippling. */

const UP = -Math.PI / 2;

/* -- Formations: where each of the nine cells stands, as centre offsets --- */

type Formation = (cell: number) => Vec2;

/** Position of a cell in a reading order, e.g. its place along a line. */
const rankIn = (order: readonly number[]) => (cell: number) => order.indexOf(cell);

const BY_COLUMN = [0, 3, 6, 1, 4, 7, 2, 5, 8];
const BY_DIAGONAL = [0, 3, 1, 6, 4, 2, 7, 5, 8];
const SPIRAL_OUT = [4, 1, 2, 5, 8, 7, 6, 3, 0];

const offPolar = (radius: number, angle: number): Vec2 => [
  radius * Math.cos(angle),
  radius * Math.sin(angle),
];

const trianglePath = polyPath([[0, -7.2], [6.6, 5], [-6.6, 5]]);

const FORMATIONS: Record<string, Formation> = {
  grid: (cell) => gridOff(cell),
  ring9: (cell) => offPolar(6.9, UP + (rankIn(RING9)(cell) * TAU) / 9),
  ring8: (cell) =>
    cell === 4 ? [0, 0] : offPolar(6.9, (-135 + 45 * RING.indexOf(cell as 0)) * (Math.PI / 180)),
  plus: (cell) => {
    if (cell === 4) return [0, 0];
    const k = RING.indexOf(cell as 0);
    const arm = Math.floor(((k + 1) % 8) / 2);
    return offPolar(k % 2 ? 3.5 : 7, UP + (arm * Math.PI) / 2);
  },
  cross: (cell) => {
    if (cell === 4) return [0, 0];
    const k = RING.indexOf(cell as 0);
    const arm = Math.floor(k / 2);
    return offPolar(k % 2 ? 3.5 : 7, UP - Math.PI / 4 + (arm * Math.PI) / 2);
  },
  diagonal: (cell) => {
    const t = (rankIn(BY_DIAGONAL)(cell) - 4) * 1.32;
    return [t, t];
  },
  line: (cell) => [(rankIn(BY_COLUMN)(cell) - 4) * 1.85, 0],
  triangle: (cell) => trianglePath(rankIn(RING9)(cell) / 9),
  diamond: (cell) => [(col(cell) - row(cell)) * 3.4, (col(cell) + row(cell)) * 3.4],
  target: (cell) => {
    if (cell === 4) return [0, 0];
    const k = RING.indexOf(cell as 0);
    return offPolar(k % 2 ? 3.2 : 7.2, (-135 + 45 * k + 45) * (Math.PI / 180));
  },
  vee: (cell) => {
    const rank = rankIn(BY_COLUMN)(cell) - 4;
    return [rank * 1.75, 5.5 - Math.abs(rank) * 2.75];
  },
  wave: (cell) => {
    const rank = rankIn(BY_COLUMN)(cell);
    return [(rank - 4) * 1.8, 4.2 * Math.sin((rank * TAU) / 8)];
  },
  columns: (cell) => {
    if (cell === 4) return [0, 0];
    const k = RING.indexOf(cell as 0);
    const left = k >= 4;
    const slot = left ? 7 - k : k;
    return [left ? -5 : 5, (slot - 1.5) * 3.7 * (left ? 1 : 1)];
  },
  spiral: (cell) => {
    const rank = rankIn(SPIRAL_OUT)(cell);
    return offPolar(1.2 + 0.78 * rank, UP + rank * 1.25);
  },
  core: (cell) =>
    cell === 4 ? [0, 0] : offPolar(4.4, (-112.5 + 45 * RING.indexOf(cell as 0)) * (Math.PI / 180)),
};

function morphDots(names: readonly string[], swirl: boolean): Dot[] {
  const stages = names.length;
  return Array.from({ length: 9 }, (_, cell): Dot => ({
    cell,
    at: (u) => {
      // Each dot runs a little behind the last, and takes most of a stage to
      // travel: a regroup is a rolling wave, never a pose and a pause.
      const clock = frac(u) * stages - ((cell * 4) % 9) * 0.05 + stages;
      const stage = Math.floor(clock) % stages;
      const t = easeIO(frac(clock) / 0.86);
      const [x0, y0] = FORMATIONS[names[stage]!]!(cell);
      const [x1, y1] = FORMATIONS[names[(stage + 1) % stages]!]!(cell);
      const r0 = Math.hypot(x0, y0);
      const r1 = Math.hypot(x1, y1);
      if (!swirl || r0 < 0.4 || r1 < 0.4) {
        return { x: C + lerp(x0, x1, t), y: C + lerp(y0, y1, t) };
      }
      // Sweep round the centre instead of cutting straight across.
      const a0 = Math.atan2(y0, x0);
      let turn = Math.atan2(y1, x1) - a0;
      if (turn > Math.PI) turn -= TAU;
      if (turn < -Math.PI) turn += TAU;
      const radius = lerp(r0, r1, t);
      const hold = (v: number) => Math.max(-7.6, Math.min(7.6, v));
      return {
        x: C + hold(radius * Math.cos(a0 + turn * t)),
        y: C + hold(radius * Math.sin(a0 + turn * t)),
      };
    },
  }));
}

const SHIFT_SEQUENCES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["classic", ["grid", "ring8", "plus", "cross", "diagonal"]],
  ["gem", ["grid", "diamond", "core"]],
  ["trace", ["ring9", "triangle", "line"]],
  ["unfurl", ["grid", "target", "spiral"]],
  ["compass", ["plus", "cross", "core"]],
  ["ribbon", ["line", "vee", "wave"]],
  ["gather", ["grid", "columns", "line"]],
  ["pulse", ["ring8", "core", "target"]],
  ["journey", ["diagonal", "ring9", "columns", "grid"]],
  ["coil", ["spiral", "ring9", "core"]],
  ["facet", ["triangle", "diamond", "ring8"]],
  ["drift", ["grid", "wave", "vee", "diagonal"]],
  ["dial", ["cross", "target", "ring8", "plus"]],
  ["fold", ["grid", "line", "diagonal"]],
  ["wander", ["columns", "ring8", "triangle", "spiral"]],
  ["bloom", ["vee", "plus", "wave", "diamond"]],
];

const shapeshift = family<{ names: readonly string[]; swirl: boolean }>(
  "shapeshift",
  true,
  SHIFT_SEQUENCES.map(
    ([name, names], index) => [name, { names, swirl: index % 2 === 1 }] as const,
  ),
  ({ names, swirl }) => ({
    loopMs: names.length * 1300,
    samples: names.length * 60,
    dots: morphDots(names, swirl),
  }),
);

/* -- Swap dance: two dots waltzing through the grid, trading places ------- */

const ALL_CELLS = [0, 1, 2, 3, 4, 5, 6, 7, 8];
const GRID_HOME = ALL_CELLS.map((cell) => gridXY(cell));

const SWAP_PATHS: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["snake", [0, 1, 2, 5, 4, 3, 6, 7, 8]],
  ["spiral", [0, 1, 2, 5, 8, 7, 6, 3, 4]],
  ["knight", [0, 5, 6, 1, 8, 3, 2, 7, 4]],
  ["zigzag", [0, 1, 3, 6, 4, 2, 5, 7, 8]],
  ["perimeter", [0, 1, 2, 5, 8, 7, 6, 3]],
];

const swapDance = family<{ path: readonly number[]; arc: SwapArc; long?: boolean }>(
  "swap-dance",
  true,
  SWAP_PATHS.flatMap(([name, path]) => {
    // Knight and zigzag hops cross more than one cell, so they get more time.
    const long = name === "knight" || name === "zigzag";
    return [
      [`${name}-waltz`, { path, arc: "alternate" as const, long }] as const,
      [`${name}-reel`, { path, arc: "clockwise" as const, long }] as const,
    ];
  }),
  ({ path, arc, long }) => {
    // A second dancer walks the same path from the opposite corner. Where the
    // two would meet, only the first one steps.
    const there = path.slice(0, -1).map((cell, i) => {
      const first = [cell, path[i + 1]!] as const;
      const second = [8 - first[0], 8 - first[1]] as const;
      const clash = new Set([...first, ...second]).size < 4;
      return clash ? [first] : [first, second];
    });
    // Every phase undoes itself, so walking the list back restores the grid.
    const { dots, phaseCount } = swapDots(
      GRID_HOME,
      ALL_CELLS,
      [...there, ...[...there].reverse()],
      arc,
    );
    return { loopMs: phaseCount * (long ? 520 : 400), samples: phaseCount * 14, dots };
  },
);

/* -- Reel: many pairs trading places at once ------------------------------ */

type Pairs = ReadonlyArray<readonly [number, number]>;

const ROW_A: Pairs = [[0, 1], [3, 4], [6, 7]];
const ROW_B: Pairs = [[1, 2], [4, 5], [7, 8]];
const COL_A: Pairs = [[0, 3], [1, 4], [2, 5]];
const COL_B: Pairs = [[3, 6], [4, 7], [5, 8]];
const RING_A: Pairs = [[0, 1], [2, 5], [8, 7], [6, 3]];
const RING_B: Pairs = [[1, 2], [5, 8], [7, 6], [3, 0]];

const reel = family<{ phases: readonly Pairs[]; arc: SwapArc }>(
  "reel",
  true,
  [
    ["rows", { phases: [ROW_A, ROW_B], arc: "alternate" }],
    ["rows-spinning", { phases: [ROW_A, ROW_B], arc: "clockwise" }],
    ["staggered", { phases: [[[0, 1], [4, 5], [6, 7]], [[1, 2], [3, 4], [7, 8]]], arc: "alternate" }],
    ["rows-and-columns", { phases: [ROW_A, COL_A, ROW_B, COL_B], arc: "alternate" }],
    ["contra", { phases: [RING_A, RING_B], arc: "alternate" }],
    ["contra-spinning", { phases: [RING_A, RING_B], arc: "clockwise" }],
    ["corners-and-edges", { phases: [[[0, 8], [2, 6]], [[1, 7], [5, 3]]], arc: "clockwise" }],
  ],
  ({ phases, arc }) => {
    const { dots, phaseCount } = swapDots(GRID_HOME, ALL_CELLS, phases, arc);
    return { loopMs: phaseCount * 620, samples: phaseCount * 18, dots };
  },
);

/* -- Rubik shift: rows and columns sliding, wrapping round the edges ------ */

const rowMove = (...dirs: [number, number, number]): ShiftMove => ({ axis: "row", dirs });
const colMove = (...dirs: [number, number, number]): ShiftMove => ({ axis: "col", dirs });
const thrice = (move: ShiftMove) => [move, move, move];

const rubik = family<readonly ShiftMove[]>(
  "rubik",
  true,
  [
    ["rows-then-columns", [...thrice(rowMove(1, -1, 1)), ...thrice(colMove(1, -1, 1))]],
    ["alternating", [rowMove(1, -1, 1), colMove(1, -1, 1)]],
    ["conveyor", [rowMove(1, 1, 1)]],
    ["stagger", [rowMove(1, 1, -1), colMove(1, -1, -1)]],
    ["shuffle", [rowMove(1, -1, 0), colMove(0, 1, -1)]],
    ["relay", [rowMove(1, -1, 0), rowMove(0, 1, -1), rowMove(-1, 0, 1)]],
    ["diagonal-drift", [rowMove(1, 1, 1), colMove(1, 1, 1)]],
    ["pinwheel", [rowMove(1, 0, -1), colMove(-1, 0, 1)]],
  ],
  (moves) => {
    const { dots, moveCount } = shiftDots(moves);
    return { loopMs: moveCount * 700, samples: moveCount * 24, dots };
  },
);

/* -- Flag wave: each dot a beat behind its neighbour ---------------------- */

type Lag = "diagonal" | "column" | "radial" | "angular" | "checker";
type Stroke = "circle" | "wide" | "bob";

const flagWave = family<{ lag: Lag; stroke: Stroke }>(
  "flag-wave",
  true,
  [
    ["diagonal-circle", { lag: "diagonal", stroke: "circle" }],
    ["diagonal-wide", { lag: "diagonal", stroke: "wide" }],
    ["diagonal-bob", { lag: "diagonal", stroke: "bob" }],
    ["pistons", { lag: "column", stroke: "bob" }],
    ["column-circle", { lag: "column", stroke: "circle" }],
    ["ripple", { lag: "radial", stroke: "circle" }],
    ["swirl", { lag: "angular", stroke: "circle" }],
    ["checker-circle", { lag: "checker", stroke: "circle" }],
    ["checker-bob", { lag: "checker", stroke: "bob" }],
    ["swirl-wide", { lag: "angular", stroke: "wide" }],
  ],
  ({ lag, stroke }) => ({
    loopMs: 2100,
    samples: 48,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const c = col(i);
      const r = row(i);
      const [gx, gy] = gridXY(i);
      let delay = 1.05 * c + 0.6 * r;
      if (lag === "column") delay = 1.2 * c;
      else if (lag === "radial") delay = 1.6 * Math.hypot(c, r);
      else if (lag === "angular") delay = i === 4 ? 0 : Math.atan2(r, c);
      else if (lag === "checker") delay = Math.PI * Math.abs(c + r);
      const [ax, ay] = stroke === "circle" ? [1.5, 1.5] : stroke === "wide" ? [2.2, 0.8] : [0, 1.9];
      return {
        cell: i,
        at: (u) => {
          const a = TAU * u - delay;
          return { x: gx + ax * Math.cos(a), y: gy + ay * Math.sin(a) };
        },
      };
    }),
  }),
);

/* -- Jelly: the grid wobbling in its natural modes ------------------------ */

type Mode =
  | "saddle"
  | "twist"
  | "shear"
  | "rhombus"
  | "jello"
  | "turning-saddle"
  | "eddies"
  | "compression"
  | "diagonal-compression"
  | "ripple"
  | "torsion"
  | "drum";

const jelly = family<Mode>(
  "jelly",
  true,
  [
    ["saddle", "saddle"],
    ["twist", "twist"],
    ["shear", "shear"],
    ["rhombus", "rhombus"],
    ["jello", "jello"],
    ["turning-saddle", "turning-saddle"],
    ["eddies", "eddies"],
    ["compression", "compression"],
    ["diagonal-compression", "diagonal-compression"],
    ["ripple", "ripple"],
    ["torsion", "torsion"],
    ["drum", "drum"],
  ],
  (mode) => ({
    loopMs: mode === "turning-saddle" ? 4200 : 2100,
    samples: 72,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const c = col(i);
      const r = row(i);
      const distance = Math.hypot(c, r);
      return {
        cell: i,
        at: (u) => {
          const beat = Math.sin(TAU * u);
          let dx = 0;
          let dy = 0;
          if (mode === "saddle") [dx, dy] = [1.8 * c * beat, -1.8 * r * beat];
          else if (mode === "twist") {
            const a = 0.55 * beat;
            dx = G * (c * Math.cos(a) - r * Math.sin(a) - c);
            dy = G * (c * Math.sin(a) + r * Math.cos(a) - r);
          } else if (mode === "shear") [dx, dy] = [1.8 * r * beat, 1.1 * c * Math.cos(TAU * u)];
          else if (mode === "rhombus") [dx, dy] = [1.6 * r * beat, 1.6 * c * beat];
          else if (mode === "jello") [dx, dy] = [1.7 * c * beat, 1.7 * r * Math.cos(TAU * u)];
          else if (mode === "turning-saddle") {
            const a = TAU * u;
            dx = 1.8 * (c * Math.cos(a) + r * Math.sin(a));
            dy = 1.8 * (c * Math.sin(a) - r * Math.cos(a));
          } else if (mode === "eddies") {
            const dir = (c + r) % 2 === 0 ? 1 : -1;
            const radius = i === 4 ? 0 : 1.7;
            dx = radius * Math.cos(dir * TAU * u);
            dy = radius * Math.sin(dir * TAU * u);
          } else if (mode === "compression") dx = 1.8 * Math.sin(TAU * (u - (c + 1) / 3));
          else if (mode === "diagonal-compression") {
            dx = 1.4 * Math.sin(TAU * (u - (c + r + 2) / 5));
            dy = dx;
          } else if (mode === "ripple" || mode === "torsion") {
            const push = 1.8 * Math.sin(TAU * (u - distance / 2.6));
            const a = Math.atan2(r, c) + (mode === "torsion" ? Math.PI / 2 : 0);
            if (i !== 4) [dx, dy] = [push * Math.cos(a), push * Math.sin(a)];
          } else dy = 1.9 * (1 - 0.6 * c * c) * Math.sin(TAU * u - r * 0.9);
          return { x: C + c * G + dx, y: C + r * G + dy };
        },
      };
    }),
  }),
);

/* -- Pirouette: the grid snapping round in steps -------------------------- */

type LagKind = "corners" | "edges" | "wave" | "none";

const pirouette = family<{
  steps: number;
  lag: LagKind;
  spring: boolean;
  /** How far corners and edges pull in (below 1) or swing out (above 1) mid-turn. */
  corner: number;
  edge: number;
}>(
  "pirouette",
  true,
  [
    ["quarter-whip", { steps: 4, lag: "corners", spring: true, corner: 0.86, edge: 0.86 }],
    ["quarter-edges", { steps: 4, lag: "edges", spring: true, corner: 1.13, edge: 0.8 }],
    ["quarter-wave", { steps: 4, lag: "wave", spring: true, corner: 0.9, edge: 0.9 }],
    ["quarter-smooth", { steps: 4, lag: "none", spring: false, corner: 1, edge: 1 }],
    ["eighth-whip", { steps: 8, lag: "corners", spring: true, corner: 0.9, edge: 0.9 }],
    ["eighth-smooth", { steps: 8, lag: "none", spring: false, corner: 0.94, edge: 0.94 }],
    ["half-whip", { steps: 2, lag: "corners", spring: true, corner: 0.8, edge: 0.8 }],
    ["half-wave", { steps: 2, lag: "wave", spring: false, corner: 0.84, edge: 0.84 }],
    ["quarter-squeeze", { steps: 4, lag: "none", spring: true, corner: 0.7, edge: 0.7 }],
    ["eighth-wave", { steps: 8, lag: "wave", spring: true, corner: 0.92, edge: 0.92 }],
    ["half-edges", { steps: 2, lag: "edges", spring: true, corner: 1.13, edge: 0.76 }],
    ["quarter-bloom", { steps: 4, lag: "corners", spring: false, corner: 1.13, edge: 1.18 }],
  ],
  ({ steps, lag, spring, corner, edge }) => {
    const dots = RING.map((cell, k): Dot => {
      const [dx, dy] = gridOff(cell);
      const radius = Math.hypot(dx, dy);
      const start = Math.atan2(dy, dx);
      const isCorner = k % 2 === 0;
      const delay =
        lag === "corners"
          ? isCorner
            ? 0.22
            : 0
          : lag === "edges"
            ? isCorner
              ? 0
              : 0.22
            : lag === "wave"
              ? k * 0.03
              : 0;
      const reach = radius * (isCorner ? corner : edge);
      return {
        cell,
        at: (u) => {
          // The turn fills the whole step, so the grid never stands waiting.
          const v = (frac(u * steps) - delay) / 0.74;
          const turned = Math.floor(u * steps) + (spring ? easeOutBack(v) : easeIO(v));
          const a = start + (TAU / steps) * turned;
          const r = lerp(radius, reach, Math.sin(Math.PI * clamp01(v)));
          return { x: C + r * Math.cos(a), y: C + r * Math.sin(a) };
        },
      };
    });
    dots.push(still(4));
    return { loopMs: steps * (steps === 8 ? 700 : 1100), samples: steps * 70, dots };
  },
);

/* -- Stack: dots dropping into the grid, then falling away ---------------- */

type StackKind = "tetris" | "columns" | "spiral" | "scatter";

const stack = family<StackKind>(
  "stack",
  false,
  [
    ["tetris", "tetris"],
    ["columns", "columns"],
    ["spiral", "spiral"],
    ["scatter", "scatter"],
  ],
  (kind) => {
    const spiralOrder = [...RING, 4];
    const scatterOrder = [4, 0, 7, 2, 6, 5, 1, 8, 3];
    return {
      loopMs: 4200,
      samples: 420,
      dots: Array.from({ length: 9 }, (_, i): Dot => {
        const c = i % 3;
        const r = Math.floor(i / 3);
        let rank = (2 - r) * 3 + c;
        if (kind === "columns") rank = c * 3 + (2 - r);
        else if (kind === "spiral") rank = spiralOrder.indexOf(i);
        else if (kind === "scatter") rank = scatterOrder.indexOf(i);
        const [gx, gy] = gridXY(i);
        // Falls overlap, and the last dot lands as the first one leaves, so
        // several dots are always in the air.
        const enter = rank * 0.035;
        const leave = 0.6 + rank * 0.018;
        return {
          cell: i,
          at: (u) => {
            const arriving = clamp01((u - enter) / 0.32);
            const leaving = clamp01((u - leave) / 0.25);
            const shown = smooth(arriving / 0.25) * (1 - smooth(leaving / 0.9));
            return {
              x: gx,
              y: lerp(1.6, gy, bounceOut(arriving)) + (16.4 - gy) * leaving * leaving,
              o: shown,
            };
          },
        };
      }),
    };
  },
);

/* -- Burst: the grid thrown outward and pulled back while it turns -------- */

type BurstKind = "radial" | "spiral" | "sequence" | "implode" | "heartbeat" | "counter";

const burst = family<BurstKind>(
  "burst",
  true,
  [
    ["radial", "radial"],
    ["spiral", "spiral"],
    ["sequence", "sequence"],
    ["implode", "implode"],
    ["heartbeat", "heartbeat"],
    ["counter", "counter"],
  ],
  (kind) => ({
    loopMs: 4200,
    samples: 210,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const [dx, dy] = gridOff(i);
      const k = RING.indexOf(i as 0);
      const start = Math.atan2(dy, dx);
      const radius = Math.hypot(dx, dy);
      const isCorner = k % 2 === 0;
      return {
        cell: i,
        at: (u) => {
          if (i === 4) return { x: C, y: C };
          // The whole figure keeps turning, so no dot ever waits for the next burst.
          let a = start + TAU * u;
          let reach = radius;
          const pulse = 0.5 - 0.5 * Math.cos(TAU * 2 * u);
          if (kind === "radial") reach = lerp(radius, 7.3, pulse);
          else if (kind === "spiral") {
            const swell = 0.5 - 0.5 * Math.cos(TAU * u);
            reach = lerp(radius, 7.3, swell);
            a += (Math.PI / 2) * swell;
          } else if (kind === "sequence") {
            reach = lerp(radius, 7.3, bump(frac(2 * u - k / 8), 0.6));
          } else if (kind === "implode") {
            reach = lerp(radius, radius * 0.62, pulse);
            a = start - TAU * u;
          } else if (kind === "heartbeat") {
            reach =
              radius *
              (1 + 0.2 * bump(frac(2 * u), 0.32) + 0.11 * bump(frac(2 * u - 0.36), 0.3));
          } else {
            a = start + (isCorner ? 1 : -1) * TAU * u;
            reach = isCorner ? lerp(radius, 7.4, pulse) : lerp(radius, 3.6, pulse);
          }
          return { x: C + reach * Math.cos(a), y: C + reach * Math.sin(a) };
        },
      };
    }),
  }),
);

export const GRID_FAMILIES: Family[] = [
  shapeshift,
  swapDance,
  reel,
  rubik,
  flagWave,
  jelly,
  pirouette,
  stack,
  burst,
];

