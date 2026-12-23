import {
  bump,
  C,
  clamp01,
  col,
  type Dot,
  easeIO,
  family,
  type Family,
  frac,
  G,
  gridOff,
  lerp,
  RING,
  row,
  smooth,
  TAU,
  type Vec2,
} from "./kit";

/* The matrix as a surface you could touch: every dot keeps its own cell and
   leans off it, a beat before or after its neighbours. */

/* -- Lags: the order in which a push reaches the nine cells --------------- */

const SPIRAL = [4, 1, 2, 5, 8, 7, 6, 3, 0];
const SNAKE = [0, 1, 2, 5, 4, 3, 6, 7, 8];
const SCATTER = [4, 0, 7, 2, 3, 8, 1, 6, 5];

/** Fraction of a beat each cell runs behind the first one. */
const LAGS: Record<string, (cell: number) => number> = {
  columns: (cell) => 0.22 * (col(cell) + 1),
  rows: (cell) => 0.22 * (row(cell) + 1),
  diagonal: (cell) => 0.12 * (col(cell) + row(cell) + 2),
  outward: (cell) => 0.24 * Math.hypot(col(cell), row(cell)),
  inward: (cell) => 0.24 * (Math.SQRT2 - Math.hypot(col(cell), row(cell))),
  clock: (cell) => (cell === 4 ? 0 : RING.indexOf(cell as 0) / 8),
  checker: (cell) => 0.5 * (Math.abs(col(cell) + row(cell)) % 2),
  spiral: (cell) => SPIRAL.indexOf(cell) / 9,
  snake: (cell) => SNAKE.indexOf(cell) / 9,
  scatter: (cell) => SCATTER.indexOf(cell) / 9,
};

/* -- Touches: how a dot leaves its cell and settles back ------------------ */

/** Displacement in px over one beat, p running 0 to 1. */
const TOUCHES: Record<string, (p: number) => number> = {
  /** An even swing either side of the cell. */
  swing: (p) => 1.5 * Math.sin(TAU * p),
  /** A quick press and a slow release. */
  press: (p) => 2.25 * (p < 0.2 ? smooth(p / 0.2) : 1 - smooth((p - 0.2) / 0.78)),
  /** Two taps, the second softer. */
  knock: (p) => 2.3 * bump(p, 0.42) + 1.5 * bump(clamp01(p - 0.4), 0.42),
  /** Plucked, then ringing itself still. */
  pluck: (p) => 2.9 * Math.exp(-3.4 * p) * Math.sin(TAU * 2 * p) * (1 - smooth((p - 0.8) / 0.2)),
};

/* -- Strokes: the direction a push takes --------------------------------- */

const STROKES: Record<string, (cell: number) => Vec2> = {
  lift: () => [0, -1],
  push: (cell) => {
    const reach = Math.hypot(col(cell), row(cell)) || 1;
    return [col(cell) / reach, row(cell) / reach];
  },
  /** Neighbours give way in turn, one along the row, the next along the column. */
  weave: (cell) => (cell % 2 ? [0, 1] : [1, 0]),
  slant: () => [Math.SQRT1_2, -Math.SQRT1_2],
  /** Pulls wide while it presses flat, like squeezing a rubber tile. */
  knead: (cell) => {
    const give = cell % 2 ? 0.95 : 0.7;
    return [col(cell) * give, -row(cell) * give];
  },
};

/**
 * Orders each stroke leaves out. Push and knead look the same after a quarter
 * turn, so rows would only repeat columns. The rest line the dots up, for an
 * instant, as four bent arms, a figure this indicator must never draw.
 */
const SKIPPED: Record<string, readonly string[]> = {
  lift: ["diagonal", "scatter"],
  push: ["rows"],
  weave: ["columns", "rows", "diagonal", "spiral", "scatter"],
  slant: ["diagonal", "scatter"],
  knead: ["rows", "diagonal"],
};

const strokeFamily = (stroke: string): Family => {
  const lags = Object.keys(LAGS).filter((lag) => !SKIPPED[stroke]!.includes(lag));
  const variants = Object.keys(TOUCHES).flatMap((touch) =>
    lags.map((lag) => [`${lag}-${touch}`, { lag, touch }] as const),
  );
  return family<{ lag: string; touch: string }>(stroke, true, variants, ({ lag, touch }) => ({
    loopMs: touch === "swing" ? 2100 : 2400,
    samples: 120,
    dots: Array.from({ length: 9 }, (_, cell): Dot => {
      const [gx, gy] = gridOff(cell);
      const [sx, sy] = STROKES[stroke]!(cell);
      const delay = LAGS[lag]!(cell);
      return {
        cell,
        at: (u) => {
          const shift = TOUCHES[touch]!(frac(u - delay));
          return { x: C + gx + sx * shift, y: C + gy + sy * shift };
        },
      };
    }),
  }));
};

/* -- Stir: each dot circling its own cell --------------------------------- */

const LOOPS: Record<string, (a: number) => Vec2> = {
  round: (a) => [1.4 * Math.cos(a), 1.4 * Math.sin(a)],
  wide: (a) => [2 * Math.cos(a), 0.8 * Math.sin(a)],
  /** A figure eight lying on its side. */
  eight: (a) => [1.9 * Math.sin(a), 1.2 * Math.sin(2 * a)],
  /** A small square track, echoing the big one. */
  square: (a) => {
    const hold = (v: number) => 1.2 * Math.max(-1, Math.min(1, 1.5 * v));
    return [hold(Math.cos(a)), hold(Math.sin(a))];
  },
};

/** Orders in which neighbours stay nearly in step, so the matrix ripples as one
    cloth. A scattered order would only make nine dots mill about. */
const STIR_LAGS = ["columns", "diagonal", "outward", "inward", "clock", "checker"];

const stir = family<{ loop: string; lag: string }>(
  "stir",
  true,
  Object.keys(LOOPS).flatMap((loop) =>
    STIR_LAGS.map((lag) => [`${lag}-${loop}`, { loop, lag }] as const),
  ),
  ({ loop, lag }) => ({
    loopMs: 2100,
    samples: 72,
    dots: Array.from({ length: 9 }, (_, cell): Dot => {
      const [gx, gy] = gridOff(cell);
      const delay = LAGS[lag]!(cell);
      return {
        cell,
        at: (u) => {
          const [dx, dy] = LOOPS[loop]!(TAU * (u - delay));
          return { x: C + gx + dx, y: C + gy + dy };
        },
      };
    }),
  }),
);

/* -- Whirl: the matrix turning while a push runs through it --------------- */

const whirl = family<{ lag: string; touch: string }>(
  "whirl",
  true,
  ["swing", "press", "knock"].flatMap((touch) =>
    ["outward", "clock", "checker", "scatter"].map(
      (lag) => [`${lag}-${touch}`, { lag, touch }] as const,
    ),
  ),
  ({ lag, touch }) => ({
    loopMs: 5600,
    samples: 220,
    dots: Array.from({ length: 9 }, (_, cell): Dot => {
      const [gx, gy] = gridOff(cell);
      const radius = Math.hypot(gx, gy);
      const start = Math.atan2(gy, gx);
      const delay = LAGS[lag]!(cell);
      return {
        cell,
        at: (u) => {
          if (cell === 4) return { x: C, y: C };
          const a = start + TAU * u;
          // Corners already reach nearly to the wall; they press inward instead.
          const way = radius > G * 1.2 ? -0.8 : 0.9;
          // The push dies down as the turn closes, so the matrix comes back whole.
          const strength = smooth(u / 0.1) * (1 - smooth((u - 0.9) / 0.1));
          const r = radius + way * strength * TOUCHES[touch]!(frac(3 * u - delay));
          return { x: C + r * Math.cos(a), y: C + r * Math.sin(a) };
        },
      };
    }),
  }),
);

/* -- Remold: the matrix pressed out of shape and back while it turns ------- */

const FORMS: Record<string, (cell: number) => Vec2> = {
  /** Rows half a cell out of step, like laid bricks. */
  bricks: (cell) => [(col(cell) + (row(cell) === 0 ? 0.25 : -0.25)) * G, row(cell) * G],
  courses: (cell) => [col(cell) * G, (row(cell) + (col(cell) === 0 ? 0.25 : -0.25)) * G],
  /** Leaning over, still in step. */
  slant: (cell) => [(col(cell) - 0.3 * row(cell)) * G, row(cell) * G],
  /** Edges bowed out. */
  cushion: (cell) => {
    const bow = cell % 2 ? 1.4 : 1;
    return [col(cell) * G * bow, row(cell) * G * bow];
  },
  /** Edges pinched in. */
  pinch: (cell) => {
    const nip = cell % 2 ? 0.64 : 1.1;
    return [col(cell) * G * nip, row(cell) * G * nip];
  },
  /** Drawn in tight. */
  huddle: (cell) => [col(cell) * 3.1, row(cell) * 3.1],
  /** Pressed flat and wide. */
  slab: (cell) => [col(cell) * 6.4, row(cell) * 3.1],
};

const FORM_NAMES = Object.keys(FORMS);

const remold = family<readonly string[]>(
  "remold",
  true,
  [
    ...FORM_NAMES.map((name) => [name, [name]] as const),
    ...FORM_NAMES.flatMap((first, index) =>
      FORM_NAMES.slice(index + 1).map(
        (second) => [`${first}-${second}`, [first, second]] as const,
      ),
    ),
    ...FORM_NAMES.flatMap((first, index) =>
      FORM_NAMES.slice(index + 1).flatMap((second, offset) =>
        FORM_NAMES.slice(index + offset + 2).map(
          (third) => [`${first}-${second}-${third}`, [first, second, third]] as const,
        ),
      ),
    ),
  ],
  (names) => {
    // Every other stage is the plain matrix.
    const pressed = names.length === 1 ? [names[0]!, names[0]!] : names;
    const stages = pressed.flatMap((name) => [null, name]);
    const place = (stage: number, cell: number): Vec2 => {
      const name = stages[stage % stages.length];
      return name ? FORMS[name]!(cell) : gridOff(cell);
    };
    return {
      loopMs: stages.length * 1100,
      samples: stages.length * 60,
      dots: Array.from({ length: 9 }, (_, cell): Dot => {
        const delay = SCATTER.indexOf(cell) * 0.022;
        return {
          cell,
          at: (u) => {
            const clock = frac(u) * stages.length;
            const stage = Math.floor(clock) % stages.length;
            const t = easeIO((frac(clock) - delay) / 0.8);
            const [x0, y0] = place(stage, cell);
            const [x1, y1] = place(stage + 1, cell);
            const x = lerp(x0, x1, t);
            const y = lerp(y0, y1, t);
            const a = TAU * u;
            return {
              x: C + x * Math.cos(a) - y * Math.sin(a),
              y: C + x * Math.sin(a) + y * Math.cos(a),
            };
          },
        };
      }),
    };
  },
);

export const WAVE_FAMILIES: Family[] = [
  strokeFamily("lift"),
  strokeFamily("push"),
  strokeFamily("weave"),
  strokeFamily("slant"),
  strokeFamily("knead"),
  stir,
  whirl,
  remold,
];
