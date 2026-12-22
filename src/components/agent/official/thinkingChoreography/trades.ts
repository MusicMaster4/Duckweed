import {
  C,
  type Cycle,
  cycleDots,
  type Dot,
  EASES,
  type EaseName,
  easeIO,
  easeOutBack,
  family,
  type Family,
  frac,
  gridXY,
  lerp,
  pair,
  RING,
  shiftDots,
  type ShiftMove,
  still,
  TAU,
  thereAndBack,
} from "./kit";

/* Dots changing cells: they trade places, march round a belt, or slide by rows
   and columns. Between moves the matrix is always whole. */

/* -- Swap dance: two dots waltzing through the matrix from opposite ends -- */

const SWAP_PATHS: ReadonlyArray<readonly [string, readonly number[]]> = [
  ["snake", [0, 1, 2, 5, 4, 3, 6, 7, 8]],
  ["spiral", [0, 1, 2, 5, 8, 7, 6, 3, 4]],
  ["knight", [0, 5, 6, 1, 8, 3, 2, 7, 4]],
  ["zigzag", [0, 1, 3, 6, 4, 2, 5, 7, 8]],
  ["perimeter", [0, 1, 2, 5, 8, 7, 6, 3]],
];

const swapDance = family<{ path: readonly number[]; waltz: boolean; long: boolean }>(
  "swap-dance",
  true,
  SWAP_PATHS.flatMap(([name, path]) => {
    // Knight and zigzag hops cross more than one cell, so they get more time.
    const long = name === "knight" || name === "zigzag";
    return [
      [`${name}-waltz`, { path, waltz: true, long }] as const,
      [`${name}-reel`, { path, waltz: false, long }] as const,
    ];
  }),
  ({ path, waltz, long }) => {
    // Where the two dancers would meet, only the first one steps.
    const there = path.slice(0, -1).map((cell, i) => {
      const to = path[i + 1]!;
      const way = waltz && i % 2 === 1 ? -1 : 1;
      const clash = new Set([cell, to, 8 - cell, 8 - to]).size < 4;
      return clash ? [pair(cell, to, way)] : [pair(cell, to, way), pair(8 - cell, 8 - to, way)];
    });
    const { dots, phaseCount } = cycleDots(thereAndBack(there), easeIO);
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
const STAGGER_A: Pairs = [[0, 1], [4, 5], [6, 7]];
const STAGGER_B: Pairs = [[1, 2], [3, 4], [7, 8]];
const CORNERS: Pairs = [[0, 8], [2, 6]];
const EDGES: Pairs = [[1, 7], [5, 3]];

const REELS: ReadonlyArray<readonly [string, readonly Pairs[]]> = [
  ["rows", [ROW_A, ROW_B]],
  ["staggered", [STAGGER_A, STAGGER_B]],
  ["rows-and-columns", [ROW_A, COL_A, ROW_B, COL_B]],
  ["contra", [RING_A, RING_B]],
  ["corners-and-edges", [CORNERS, EDGES]],
  ["ring-and-corners", [RING_A, CORNERS, RING_B, EDGES]],
];

const reel = family<{ phases: readonly Pairs[]; spin: "waltz" | "spinning" | "mirror" }>(
  "reel",
  true,
  (["waltz", "spinning", "mirror"] as const).flatMap((spin) =>
    REELS.map(([name, phases]) => [`${name}-${spin}`, { phases, spin }] as const),
  ),
  ({ phases, spin }) => {
    const cycles = phases.map((pairs, phase) =>
      pairs.map(([a, b], index): Cycle => {
        if (spin === "waltz") return pair(a, b, phase % 2 ? -1 : 1);
        if (spin === "mirror") return pair(a, b, index % 2 ? -1 : 1);
        return pair(a, b);
      }),
    );
    const { dots, phaseCount } = cycleDots(cycles, easeIO);
    return { loopMs: phaseCount * 620, samples: phaseCount * 18, dots };
  },
);

/* -- Belt: dots marching cell to cell round a closed track ---------------- */

const TRACKS = {
  /** The square perimeter, with the middle dot as the hub. */
  frame: RING,
  /** All nine cells: down the last side the track cuts in through the middle. */
  loop: [0, 1, 2, 5, 8, 7, 6, 3, 4],
} as const;

type March = "flow" | "step" | "spring" | "ripple" | "surge" | "two-step" | "sway" | "relay";
const MARCHES: readonly March[] = [
  "flow", "step", "spring", "ripple", "surge", "two-step", "sway", "relay",
];

const belt = family<{ track: readonly number[]; march: March }>(
  "belt",
  true,
  (Object.keys(TRACKS) as (keyof typeof TRACKS)[]).flatMap((track) =>
    MARCHES.map((march) => [`${track}-${march}`, { track: TRACKS[track], march }] as const),
  ),
  ({ track, march }) => {
    const count = track.length;
    /** Cells advanced by the dot at `place`, over a loop of `count` cells. */
    const advanced = (u: number, place: number): number => {
      const beat = u * count;
      const whole = Math.floor(beat);
      const f = beat - whole;
      switch (march) {
        case "flow":
          return beat;
        case "step":
          return whole + easeIO(f / 0.94);
        case "spring":
          return whole + easeOutBack(f / 0.94);
        case "ripple":
          return whole + easeIO((f - 0.045 * place) / 0.6);
        case "surge":
          return beat + 0.5 * Math.sin(TAU * u * 2);
        case "two-step":
          // Two cells on, one back.
          return whole + (f < 0.62 ? 2 * easeIO(f / 0.6) : 2 - easeIO((f - 0.62) / 0.36));
        case "sway":
          return beat + 0.42 * Math.sin(TAU * beat);
        default:
          // Odd places lead, even ones follow before the gap closes.
          return whole + easeIO((f - (place % 2 ? 0 : 0.14)) / 0.8);
      }
    };
    const dots = track.map((cell, place): Dot => ({
      cell,
      at: (u) => {
        const at = place + advanced(u, place) + count;
        const from = gridXY(track[Math.floor(at) % count]!);
        const to = gridXY(track[(Math.floor(at) + 1) % count]!);
        const t = frac(at);
        return { x: lerp(from[0], to[0], t), y: lerp(from[1], to[1], t) };
      },
    }));
    if (count === 8) dots.push(still(4, C, C));
    const beatMs = march === "flow" || march === "surge" ? 560 : march === "two-step" ? 900 : 680;
    return { loopMs: count * beatMs, samples: count * 40, dots };
  },
);

/* -- Slide: rows and columns shifting one cell, wrapping round the edges -- */

const rows = (...dirs: [number, number, number]): ShiftMove => ({ axis: "row", dirs });
const cols = (...dirs: [number, number, number]): ShiftMove => ({ axis: "col", dirs });
const thrice = (move: ShiftMove) => [move, move, move];

const SLIDES: ReadonlyArray<readonly [string, readonly ShiftMove[]]> = [
  ["rows-then-columns", [...thrice(rows(1, -1, 1)), ...thrice(cols(1, -1, 1))]],
  ["alternating", [rows(1, -1, 1), cols(1, -1, 1)]],
  ["conveyor", [rows(1, 1, 1)]],
  ["contrary", [rows(1, -1, 1)]],
  ["stagger", [rows(1, 1, -1), cols(1, -1, -1)]],
  ["shuffle", [rows(1, -1, 0), cols(0, 1, -1)]],
  ["relay", [rows(1, -1, 0), rows(0, 1, -1), rows(-1, 0, 1)]],
  ["diagonal", [rows(1, 1, 1), cols(1, 1, 1)]],
  ["pinwheel", [rows(1, 0, -1), cols(-1, 0, 1)]],
  ["split", [rows(1, 1, -1)]],
];

const slide = family<{ moves: readonly ShiftMove[]; ease: EaseName }>(
  "slide",
  true,
  (["glide", "spring", "clack"] as const).flatMap((ease) =>
    SLIDES.map(([name, moves]) => [`${name}-${ease}`, { moves, ease }] as const),
  ),
  ({ moves, ease }) => {
    const { dots, moveCount } = shiftDots(moves, EASES[ease]);
    return { loopMs: moveCount * 700, samples: moveCount * 36, dots };
  },
);

export const TRADE_FAMILIES: Family[] = [swapDance, reel, belt, slide];
