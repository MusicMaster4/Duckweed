import {
  C,
  clamp01,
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
  G,
  gridOff,
  gridXY,
  lerp,
  RING,
  smooth,
  still,
  TAU,
  thereAndBack,
  type Vec2,
} from "./kit";

/* The matrix as machinery: it turns whole, in rings, in blocks, or in gears. */

/** Corners sit at even places round the perimeter, edges at odd ones. */
const isCorner = (k: number) => k % 2 === 0;

/* -- Pirouette: the whole matrix snapping round in steps ------------------ */

type LagKind = "together" | "wave" | "half";

const STEPS = { quarter: 4, eighth: 8, half: 2 } as const;
/** Corners may never lag edges as a group, or the reverse: see Mesh below. */
const LAGS: readonly LagKind[] = ["together", "wave", "half"];
/** How far corners and edges pull in or swing out in the middle of a turn. */
const SHAPES = {
  plain: [1, 1],
  squeeze: [0.78, 0.8],
  swell: [1.13, 1.2],
} as const;

const pirouette = family<{ steps: number; lag: LagKind; corner: number; edge: number; ease: EaseName }>(
  "pirouette",
  true,
  (Object.keys(SHAPES) as (keyof typeof SHAPES)[]).flatMap((shape) =>
    LAGS.flatMap((lag) =>
      (Object.keys(STEPS) as (keyof typeof STEPS)[]).map((step) => {
        const [corner, edge] = SHAPES[shape];
        const ease = lag === "together" && shape === "plain" ? "glide" : "spring";
        return [`${step}-${lag}-${shape}`, { steps: STEPS[step], lag, corner, edge, ease }] as const;
      }),
    ),
  ),
  ({ steps, lag, corner, edge, ease }) => {
    const dots = RING.map((cell, k): Dot => {
      const [dx, dy] = gridOff(cell);
      const radius = Math.hypot(dx, dy);
      const start = Math.atan2(dy, dx);
      let delay = 0;
      if (lag === "wave") delay = k * 0.028;
      else if (lag === "half") delay = k < 4 ? 0 : 0.14;
      const reach = radius * (isCorner(k) ? corner : edge);
      return {
        cell,
        at: (u) => {
          const v = (frac(u * steps) - delay) / 0.8;
          const a = start + (TAU / steps) * (Math.floor(u * steps) + EASES[ease](v));
          const r = lerp(radius, reach, Math.sin(Math.PI * clamp01(v)));
          return { x: C + r * Math.cos(a), y: C + r * Math.sin(a) };
        },
      };
    });
    dots.push(still(4));
    const stepMs = { 2: 1600, 4: 1100, 8: 700 }[steps]!;
    return { loopMs: steps * stepMs, samples: steps * 70, dots };
  },
);

/* -- Mesh: corners and edges changing places while the matrix turns ------- */

type MeshRhythm = "flow" | "step" | "spring";

/** Where corners and edges reach to at the top of a breath, in px. */
const BREATHS = {
  /** They trade distances, so the matrix comes out stood on its corner. */
  trade: [G, G * Math.SQRT2],
  /** Corners draw in until all eight ring the hub. */
  ring: [G * 1.1, G * 1.1],
  /** Everything opens out. */
  open: [7.6, 6],
  /** Everything gathers in. */
  gather: [5, 3.5],
} as const;

const mesh = family<{ corner: number; edge: number; breaths: number; rhythm: MeshRhythm }>(
  "mesh",
  true,
  (["flow", "spring", "step"] as const).flatMap((rhythm) =>
    (Object.keys(BREATHS) as (keyof typeof BREATHS)[]).flatMap((breath) =>
      ([2, 3, 4] as const).map((breaths) => {
        const [corner, edge] = BREATHS[breath];
        return [`${breath}-${breaths}-${rhythm}`, { corner, edge, breaths, rhythm }] as const;
      }),
    ),
  ),
  ({ corner, edge, breaths, rhythm }) => {
    const dots = RING.map((cell, k): Dot => {
      const [dx, dy] = gridOff(cell);
      const radius = Math.hypot(dx, dy);
      const start = Math.atan2(dy, dx);
      return {
        cell,
        at: (u) => {
          // Corners and edges always share one angle of turn: only their reach
          // changes. Let one ring slip past the other and the dots line up as
          // four bent arms, a figure this indicator must never draw.
          const beat = u * breaths;
          const ease = rhythm === "spring" ? easeOutBack : easeIO;
          const turned =
            rhythm === "flow" ? u : (Math.floor(beat) + ease(frac(beat) / 0.94)) / breaths;
          const breath = 0.5 - 0.5 * Math.cos(TAU * beat);
          const r = lerp(radius, isCorner(k) ? corner : edge, breath);
          const a = start + TAU * turned;
          return { x: C + r * Math.cos(a), y: C + r * Math.sin(a) };
        },
      };
    });
    dots.push(still(4));
    return { loopMs: breaths * 1500, samples: breaths * 70, dots };
  },
);

/* -- Gears: the matrix breaks into three meshing triads and locks again --- */

/** Pair every gear tooth with the matrix cell nearest to it. */
function nearestCells(points: readonly Vec2[]): number[] {
  const cells: number[] = points.map(() => -1);
  const options = points.flatMap(([x, y], tooth) =>
    points.map((_, cell) => {
      const [gx, gy] = gridXY(cell);
      return { tooth, cell, distance: Math.hypot(gx - x, gy - y) };
    }),
  );
  options.sort((a, b) => a.distance - b.distance);
  for (const { tooth, cell } of options) {
    if (cells[tooth] === -1 && !cells.includes(cell)) cells[tooth] = cell;
  }
  return cells;
}

const gears = family<{ ratio: number; R: number; r: number }>(
  "gears",
  true,
  [
    ["meshing", { ratio: -2, R: 4.5, r: 2.6 }],
    ["ferris", { ratio: -1, R: 4.6, r: 2.7 }],
    ["overdrive", { ratio: 2, R: 4.5, r: 2.6 }],
    ["whirring", { ratio: -4, R: 4.8, r: 2.3 }],
    ["tumbling", { ratio: 3, R: 4.4, r: 2.8 }],
    ["reverse", { ratio: -3, R: 4.6, r: 2.6 }],
    ["wide", { ratio: -2, R: 3.4, r: 3.9 }],
    ["tight", { ratio: 4, R: 5.2, r: 2.1 }],
  ],
  ({ ratio, R, r }) => {
    const tooth = (index: number, u: number): Vec2 => {
      const phase = (Math.floor(index / 3) * TAU) / 3;
      const a = TAU * u + phase - Math.PI / 2;
      const b = ratio * TAU * u + ((index % 3) * TAU) / 3 + phase;
      return [C + R * Math.cos(a) + r * Math.cos(b), C + R * Math.sin(a) + r * Math.sin(b)];
    };
    const cells = nearestCells(Array.from({ length: 9 }, (_, index) => tooth(index, 0)));
    return {
      loopMs: 5600,
      samples: 168,
      dots: cells.map((cell, index): Dot => {
        const [gx, gy] = gridXY(cell);
        return {
          cell,
          at: (u) => {
            const [x, y] = tooth(index, u);
            const loose = smooth(u / 0.16) * (1 - smooth((u - 0.84) / 0.16));
            return { x: lerp(gx, x, loose), y: lerp(gy, y, loose) };
          },
        };
      }),
    };
  },
);

/* -- Blocks: two by two corners of the matrix turning like cogs ----------- */

/** The four blocks, clockwise from the top left, each listed clockwise. */
const BLOCKS = { a: [0, 1, 4, 3], b: [1, 2, 5, 4], c: [4, 5, 8, 7], d: [3, 4, 7, 6] } as const;

/** Letters name blocks; a capital turns clockwise, a small one the other way. */
function blockPhases(script: string): Cycle[][] {
  return [...script].map((letter) => {
    const cells = BLOCKS[letter.toLowerCase() as keyof typeof BLOCKS];
    return [{ cells: letter === letter.toUpperCase() ? cells : [...cells].reverse() }];
  });
}

const BLOCK_SCRIPTS = [
  "ABCD", "AbCd", "ACBD", "AcBd", "ABDC", "AbDc", "ABcd", "ABC", "AbC", "ACB",
  "ABAC", "AbAc", "ABDb",
] as const;

const blocks = family<{ script: string; ease: EaseName }>(
  "blocks",
  true,
  (["spring", "glide", "clack"] as const).flatMap((ease) =>
    BLOCK_SCRIPTS.map((script) => {
      const name = [...script]
        .map((letter) => (letter === letter.toUpperCase() ? letter.toLowerCase() : `${letter}x`))
        .join("-");
      return [`${name}-${ease}`, { script, ease }] as const;
    }),
  ),
  ({ script, ease }) => {
    const { dots, phaseCount } = cycleDots(thereAndBack(blockPhases(script)), EASES[ease]);
    return { loopMs: phaseCount * 560, samples: phaseCount * 20, dots };
  },
);

export const TURN_FAMILIES: Family[] = [pirouette, mesh, gears, blocks];
