import {
  C,
  col,
  curvePath,
  type Dot,
  easeIO,
  family,
  type Family,
  frac,
  G,
  gridXY,
  hash,
  polar,
  polygon,
  polyPath,
  RING,
  row,
  still,
  TAU,
  tri,
  type Vec2,
} from "./kit";

/* Dots riding lines and curves: waves, outlines, knots drawn flat. */

/** Nine evenly spread columns across the box. */
const lane = (i: number) => 1.6 + 1.85 * i;

/* -- Pendulum wave: each pendulum a little faster than the last ----------- */

type Order = "rising" | "falling" | "wings";

const pendulum = family<{ base: number; order: Order; sharp: boolean }>(
  "pendulum",
  false,
  (["rising", "falling", "wings"] as const).flatMap((order) =>
    ([
      ["slow", 6, false],
      ["steady", 8, false],
      ["quick", 10, false],
      ["sharp", 8, true],
    ] as const).map(
      ([name, base, sharp]) => [`${order}-${name}`, { base, order, sharp }] as const,
    ),
  ),
  ({ base, order, sharp }) => ({
    loopMs: base * 1250,
    samples: 32,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const rank = order === "rising" ? i : order === "falling" ? 8 - i : Math.abs(i - 4);
      return {
        cell: i,
        cycles: base + rank,
        at: (u) => ({
          x: lane(i),
          y: C + 6.3 * (sharp ? -tri(u + 0.25) : Math.sin(TAU * u)),
        }),
      };
    }),
  }),
);

/* -- Bounce line: a row of balls dropping in a pattern -------------------- */

type BounceKind = "wave" | "ripple" | "alternate" | "centre-out" | "stairs" | "popcorn";

const bounceLine = family<BounceKind>(
  "bounce-line",
  false,
  [
    ["wave", "wave"],
    ["ripple", "ripple"],
    ["alternate", "alternate"],
    ["centre-out", "centre-out"],
    ["stairs", "stairs"],
    ["popcorn", "popcorn"],
  ],
  (kind) => ({
    loopMs: 2800,
    samples: 48,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      let phase = i / 9;
      let height = 12.4;
      if (kind === "ripple") phase = i / 18;
      else if (kind === "alternate") phase = (i % 2) * 0.5;
      else if (kind === "centre-out") phase = Math.abs(i - 4) / 8;
      else if (kind === "stairs") height = 5 + 0.95 * i;
      else if (kind === "popcorn") {
        phase = hash(i, 3);
        height = 6 + 6.6 * hash(i, 8);
      }
      return {
        cell: i,
        cycles: 2,
        at: (u) => {
          const q = frac(u + phase);
          return { x: lane(i), y: 15.6 - height * 4 * q * (1 - q) };
        },
      };
    }),
  }),
);

/* -- String: nine beads on a vibrating string ----------------------------- */

type StringKind =
  | "fundamental"
  | "second"
  | "third"
  | "travelling"
  | "travelling-short"
  | "pulse"
  | "whip"
  | "beating";

const string = family<StringKind>(
  "string",
  false,
  [
    ["fundamental", "fundamental"],
    ["second", "second"],
    ["third", "third"],
    ["travelling", "travelling"],
    ["travelling-short", "travelling-short"],
    ["pulse", "pulse"],
    ["whip", "whip"],
    ["beating", "beating"],
  ],
  (kind) => ({
    loopMs: kind === "pulse" ? 2800 : 2100,
    samples: 72,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const along = i / 8;
      const mode = kind === "second" ? 2 : kind === "third" ? 3 : 1;
      return {
        cell: i,
        at: (u) => {
          let y = 0;
          if (kind === "fundamental" || kind === "second" || kind === "third") {
            // Loose ends, so every bead moves even in the fundamental.
            y = 6.2 * Math.cos(mode * Math.PI * along) * Math.cos(TAU * u);
          } else if (kind === "travelling") y = 5.8 * Math.sin(TAU * (along - u));
          else if (kind === "travelling-short") y = 5.2 * Math.sin(TAU * (2 * along - u));
          else if (kind === "pulse") {
            const centre = 0.5 + 0.5 * tri(u);
            y = -6.2 * Math.exp(-(((along - centre) / 0.17) ** 2)) + 2.2;
          } else if (kind === "whip") y = 6.2 * along * Math.sin(TAU * (1.2 * along - u));
          else y = 3.1 * (Math.sin(TAU * (along - u)) + Math.sin(TAU * (2 * along + u)));
          return { x: lane(i), y: C + y };
        },
      };
    }),
  }),
);

/* -- Cradle: Newton's cradle hung from a rail ----------------------------- */

const cradle = family<{ swinging: number }>(
  "cradle",
  false,
  [
    ["single", { swinging: 1 }],
    ["pair", { swinging: 2 }],
    ["triple", { swinging: 3 }],
  ],
  ({ swinging }) => {
    const pivotY = 3.4;
    const length = 6.4;
    const reach = 0.42;
    const dots = Array.from({ length: 5 }, (_, j): Dot => ({
      cell: j,
      at: (u) => {
        const left = j < swinging;
        const right = j >= 5 - swinging;
        let a = 0;
        if (left && u < 0.5) a = -reach * Math.sin(TAU * u);
        if (right && u >= 0.5) a = reach * Math.sin(TAU * (u - 0.5));
        const x = C + (j - 2) * 2.5;
        return { x: x + length * Math.sin(a), y: pivotY + length * Math.cos(a) };
      },
    }));
    [5.25, 7.75, 10.25, 12.75].forEach((x, k) => dots.push(still(5 + k, x, pivotY)));
    return { loopMs: 2100, samples: 96, dots };
  },
);

/* -- Weave: two combs passing through each other -------------------------- */

type WeaveKind = "zipper" | "zipper-wave" | "checker" | "shuttle" | "lattice";

const weave = family<WeaveKind>(
  "weave",
  false,
  [
    ["zipper", "zipper"],
    ["zipper-wave", "zipper-wave"],
    ["checker", "checker"],
    ["shuttle", "shuttle"],
    ["lattice", "lattice"],
  ],
  (kind) => ({
    loopMs: 2800,
    samples: 72,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const side = i % 2 ? 1 : -1;
      return {
        cell: i,
        at: (u) => {
          if (kind === "zipper") return { x: lane(i), y: C + side * 5.8 * Math.cos(TAU * u) };
          if (kind === "zipper-wave") {
            return { x: lane(i), y: C + side * 5.8 * Math.cos(TAU * u - i * 0.42) };
          }
          if (kind === "shuttle") {
            return { x: C + side * 6.4 * Math.sin(TAU * u + i * 0.35), y: lane(i) };
          }
          const beat = Math.sin(TAU * u);
          if (kind === "checker") {
            const scale = 1 + 0.42 * side * beat;
            return { x: C + col(i) * 3.6 * scale, y: C + row(i) * 3.6 * scale };
          }
          const [x, y] = gridXY(i);
          return side < 0
            ? { x: x + 2 * beat, y }
            : { x, y: y + 2 * Math.cos(TAU * u) };
        },
      };
    }),
  }),
);

/* -- Slinky: a chain that compresses, sloshes and leaps ------------------- */

type SlinkyKind = "compress" | "slosh" | "leap";

const slinky = family<SlinkyKind>(
  "slinky",
  false,
  [
    ["compress", "compress"],
    ["slosh", "slosh"],
    ["leap", "leap"],
  ],
  (kind) => ({
    loopMs: kind === "leap" ? 5600 : 2800,
    samples: kind === "leap" ? 280 : 96,
    dots: Array.from({ length: 9 }, (_, i): Dot => ({
      cell: i,
      at: (u) => {
        if (kind === "compress") {
          return { x: 3 + 1.5 * i + 1.4 * Math.sin(TAU * (u - i / 9)), y: C };
        }
        if (kind === "slosh") {
          const swing = Math.sin(TAU * u);
          return { x: C + 3.2 * swing + (i - 4) * (1.5 - 0.7 * swing * swing), y: C };
        }
        // One by one the dots arc from a stack on the left to one on the right.
        const leftY = 15.5 - 1.55 * i;
        const rightY = 15.5 - 1.55 * (8 - i);
        const out = easeIO((u - (8 - i) * 0.045) / 0.13);
        const back = easeIO((u - 0.5 - i * 0.045) / 0.13);
        const t = out - back;
        const y = leftY + (rightY - leftY) * t;
        return {
          x: 3.4 + 11.2 * t,
          y: Math.max(1.6, y - 6.5 * Math.sin(Math.PI * t) * (0.4 + (0.6 * Math.min(leftY, rightY)) / 15.5)),
        };
      },
    })),
  }),
);

/* -- Lissajous: the figure eight and its relatives ------------------------ */

const lissajous = family<readonly [a: number, b: number, shift: number, ax: number, ay: number]>(
  "lissajous",
  false,
  [
    ["infinity", [1, 2, 0, 7.2, 3.9]],
    ["bow", [1, 2, 0, 6.8, 7]],
    ["pretzel", [3, 2, Math.PI / 2, 7.2, 7.2]],
    ["ess", [1, 3, Math.PI / 2, 7, 7.2]],
    ["lattice", [3, 4, Math.PI / 2, 7.2, 7.2]],
    ["weave", [3, 5, Math.PI / 2, 7.2, 7.2]],
    ["mesh", [5, 4, Math.PI / 2, 7.2, 7.2]],
    ["zed", [1, 3, 0, 7, 7.2]],
    ["knot", [2, 3, Math.PI / 4, 7.2, 7.2]],
    ["comb", [1, 4, Math.PI / 2, 7.2, 7]],
  ],
  ([a, b, shift, ax, ay]) => ({
    loopMs: 2800 + 700 * Math.max(a, b),
    samples: 40 * Math.max(a, b),
    dots: Array.from({ length: 9 }, (_, i): Dot => ({
      cell: i,
      at: (u) => {
        const t = TAU * (u + i / 9);
        return {
          x: C + ax * Math.sin(a * t + shift),
          y: C + ay * Math.sin(b * t),
          s: 1 + 0.14 * Math.cos(t),
        };
      },
    })),
  }),
);

/* -- Rose: petals traced through the centre ------------------------------- */

const rose = family<readonly [n: number, d: number]>(
  "rose",
  true,
  [
    ["four-petal", [2, 1]],
    ["three-petal", [3, 1]],
    ["eight-petal", [4, 1]],
    ["five-petal", [5, 1]],
    ["overlapping", [3, 2]],
    ["tangled", [5, 2]],
    ["folium", [1, 2]],
    ["wreath", [4, 3]],
    ["clover", [2, 3]],
  ],
  ([n, d]) => ({
    loopMs: 3500 + 1400 * d + 350 * n,
    samples: 60 * Math.max(n, d * 2),
    dots: Array.from({ length: 9 }, (_, i): Dot => ({
      cell: i,
      at: (u) => {
        const a = d * TAU * (u + i / 9);
        const radius = 7.4 * Math.cos((n / d) * a);
        return { x: C + radius * Math.cos(a), y: C + radius * Math.sin(a) };
      },
    })),
  }),
);

/* -- Spirograph: one circle rolling on another ---------------------------- */

const spirograph = family<readonly [lobes: number, reach: number]>(
  "spirograph",
  true,
  [
    ["rounded-triangle", [-2, 0.5]],
    ["rounded-square", [-3, 0.35]],
    ["rounded-pentagon", [-4, 0.25]],
    ["limacon", [2, 0.5]],
    ["double-loop", [3, 0.5]],
    ["deltoid", [-2, 1]],
    ["triple-loop", [4, 0.4]],
    ["rounded-hexagon", [-5, 0.2]],
    ["looped-limacon", [2, 1.4]],
    ["looped-star", [-4, 1.5]],
    ["looped-triangle", [-2, 1.6]],
    ["looped-square", [-3, 1.5]],
    ["quad-loop", [5, 0.45]],
    ["five-cusp", [-4, 1]],
  ],
  ([lobes, reach]) => ({
    loopMs: 4900,
    samples: 48 * (Math.abs(lobes) + 1),
    dots: Array.from({ length: 9 }, (_, i): Dot => ({
      cell: i,
      at: (u) => {
        const a = TAU * (u + i / 9);
        const scale = 7.4 / (1 + reach);
        return {
          x: C + scale * (Math.cos(a) + reach * Math.cos(lobes * a)),
          y: C + scale * (Math.sin(a) + reach * Math.sin(lobes * a)),
        };
      },
    })),
  }),
);

/* -- Outline: dots marching round a shape --------------------------------- */

const heart = (t: number): Vec2 => {
  const a = TAU * t;
  return [
    C + 0.44 * 16 * Math.sin(a) ** 3,
    C - 0.44 * (13 * Math.cos(a) - 5 * Math.cos(2 * a) - 2 * Math.cos(3 * a) - Math.cos(4 * a)) - 1,
  ];
};

const OUTLINES: ReadonlyArray<readonly [string, () => (p: number) => Vec2]> = [
  ["square", () => polyPath([[2.2, 2.2], [15.8, 2.2], [15.8, 15.8], [2.2, 15.8]])],
  ["triangle", () => polyPath([[9, 1.9], [16.3, 15], [1.7, 15]])],
  ["diamond", () => polyPath(polygon(4, 7.4))],
  ["pentagon", () => polyPath(polygon(5, 7.4))],
  ["hexagon", () => polyPath(polygon(6, 7.4))],
  ["pentagram", () => polyPath(polygon(5, 7.4, { skip: 2 }))],
  ["star", () => polyPath(polygon(5, 7.5, { inner: 3.3 }))],
  [
    "plus",
    () =>
      polyPath([
        [6.6, 1.8], [11.4, 1.8], [11.4, 6.6], [16.2, 6.6], [16.2, 11.4], [11.4, 11.4],
        [11.4, 16.2], [6.6, 16.2], [6.6, 11.4], [1.8, 11.4], [1.8, 6.6], [6.6, 6.6],
      ]),
  ],
  ["bowtie", () => polyPath([[2.2, 2.6], [15.8, 15.4], [15.8, 2.6], [2.2, 15.4]])],
  ["heart", () => curvePath(heart)],
  ["arrow", () => polyPath([[9, 1.8], [16.2, 9], [11.6, 9], [11.6, 16.2], [6.4, 16.2], [6.4, 9], [1.8, 9]])],
  ["crown", () => polyPath([[2, 4], [5.5, 9.5], [9, 3], [12.5, 9.5], [16, 4], [14.6, 15], [3.4, 15]])],
  ["burst", () => polyPath(polygon(8, 7.5, { inner: 4.6 }))],
];

const outline = family<{ path: () => (p: number) => Vec2; stepped: boolean }>(
  "outline",
  true,
  OUTLINES.flatMap(([name, path]) => [
    [`${name}-gliding`, { path, stepped: false }] as const,
    [`${name}-stepping`, { path, stepped: true }] as const,
  ]),
  ({ path, stepped }) => {
    const walk = path();
    return {
      loopMs: stepped ? 5400 : 4900,
      samples: stepped ? 270 : 240,
      dots: Array.from({ length: 9 }, (_, i): Dot => ({
        cell: i,
        at: (u) => {
          const p = stepped
            ? (i + Math.floor(u * 9) + easeIO(frac(u * 9) / 0.6)) / 9
            : u + i / 9;
          const [x, y] = walk(p);
          return { x, y };
        },
      })),
    };
  },
);

/* -- Snake: a tight chain following a winding track ----------------------- */

const SNAKE_TRACKS: ReadonlyArray<readonly [string, () => (p: number) => Vec2]> = [
  [
    "rounded-square",
    () =>
      curvePath((t) => {
        const a = TAU * t;
        const squash = (v: number) => Math.sign(v) * Math.abs(v) ** 0.45;
        return [C + 7.2 * squash(Math.cos(a)), C + 7.2 * squash(Math.sin(a))];
      }, 200),
  ],
  ["figure-eight", () => curvePath((t) => [C + 7.2 * Math.sin(TAU * t), C + 4.4 * Math.sin(2 * TAU * t)])],
  [
    "meander",
    () =>
      polyPath([
        [2.4, 2.4], [15.6, 2.4], [15.6, 6.8], [6.8, 6.8], [6.8, 11.2], [15.6, 11.2], [15.6, 15.6], [2.4, 15.6],
      ]),
  ],
  [
    "spiral",
    () =>
      curvePath((t) => {
        const radius = 7.4 * (1 - 2 * t);
        const a = 3 * Math.PI * t;
        return [C + radius * Math.cos(a), C + radius * Math.sin(a)];
      }, 200),
  ],
  ["pretzel", () => curvePath((t) => [C + 7.2 * Math.cos(3 * TAU * t), C + 7.2 * Math.sin(2 * TAU * t)], 240)],
  ["heart", () => curvePath(heart)],
  [
    "clover",
    () =>
      curvePath((t) => {
        const a = TAU * t;
        const radius = 7.4 * Math.cos(2 * a);
        return [C + radius * Math.cos(a), C + radius * Math.sin(a)];
      }, 200),
  ],
  [
    "trefoil",
    () =>
      curvePath((t) => {
        const a = TAU * t;
        return [
          C + 2.45 * (Math.sin(a) + 2 * Math.sin(2 * a)),
          C + 2.45 * (Math.cos(a) - 2 * Math.cos(2 * a)),
        ];
      }, 200),
  ],
  ["zigzag", () => polyPath([[2, 3], [6.7, 15], [11.3, 3], [16, 15], [16, 3], [11.3, 15], [6.7, 3], [2, 15]])],
];

const snake = family<() => (p: number) => Vec2>(
  "snake",
  true,
  SNAKE_TRACKS,
  (track) => {
    const walk = track();
    return {
      loopMs: 4900,
      samples: 280,
      dots: Array.from({ length: 9 }, (_, i): Dot => ({
        cell: i,
        at: (u) => {
          const [x, y] = walk(u - i * 0.05);
          return { x, y, o: 1 - 0.06 * i };
        },
      })),
    };
  },
);

/* -- Billiards: bouncing off the walls of the box ------------------------- */

const billiards = family<readonly [a: number, b: number, shift: number, chain: boolean]>(
  "billiards",
  false,
  [
    ["chain-2-3", [2, 3, 0, true]],
    ["chain-3-4", [3, 4, 0, true]],
    ["chain-1-2", [1, 2, 0.25, true]],
    ["chain-3-5", [3, 5, 0, true]],
    ["scatter-2-3", [2, 3, 0, false]],
    ["scatter-3-4", [3, 4, 0, false]],
    ["scatter-1-2", [1, 2, 0.25, false]],
    ["scatter-4-5", [4, 5, 0, false]],
  ],
  ([a, b, shift, chain]) => ({
    loopMs: 1400 * (a + b),
    samples: 40 * (a + b),
    dots: Array.from({ length: 9 }, (_, i): Dot => ({
      cell: i,
      at: (u) => {
        // A chain link apart: about one dot width along the path.
        const p = u - (chain ? (i * 2.7) / (29.2 * Math.hypot(a, b)) : i / 9);
        return {
          x: C + 7.3 * tri(a * p + shift),
          y: C + 7.3 * tri(b * p),
          o: chain ? 1 - 0.06 * i : 1,
        };
      },
    })),
  }),
);

/* -- Kaleidoscope: one path, mirrored and turned -------------------------- */

type KaleidoKind =
  | "mirror-ellipse"
  | "mirror-eight"
  | "mirror-swing"
  | "mirror-trill"
  | "quad-swing"
  | "quad-chase"
  | "tri-swing"
  | "tri-chase";

const kaleidoscope = family<KaleidoKind>(
  "kaleidoscope",
  false,
  [
    ["mirror-ellipse", "mirror-ellipse"],
    ["mirror-eight", "mirror-eight"],
    ["mirror-swing", "mirror-swing"],
    ["mirror-trill", "mirror-trill"],
    ["quad-swing", "quad-swing"],
    ["quad-chase", "quad-chase"],
    ["tri-swing", "tri-swing"],
    ["tri-chase", "tri-chase"],
  ],
  (kind) => {
    const dots: Dot[] = [];
    const wedge = Math.PI / 8;
    if (kind.startsWith("mirror")) {
      RING.forEach((cell, k) => {
        const quarter = Math.floor(k / 2);
        const flip = k % 2 ? -1 : 1;
        dots.push({
          cell,
          at: (u) => {
            let radius = 4.7 + 2.6 * Math.cos(TAU * u);
            let offset = wedge * 0.9 * Math.sin(TAU * u);
            if (kind === "mirror-eight") radius = 4.7 + 2.6 * Math.cos(TAU * 2 * u);
            else if (kind === "mirror-swing") {
              radius = 4.7 + 2.6 * Math.sin(TAU * u);
              offset = wedge * 0.9 * Math.sin(TAU * 2 * u);
            } else if (kind === "mirror-trill") radius = 5 + 2.3 * Math.cos(TAU * 3 * u);
            const [x, y] = polar(radius, (quarter * Math.PI) / 2 + flip * (wedge + offset));
            return { x, y };
          },
        });
      });
      dots.push(still(4));
      return { loopMs: 3500, samples: 144, dots };
    }
    const folds = kind.startsWith("quad") ? 4 : 3;
    const perFold = kind.startsWith("quad") ? 2 : 3;
    const chase = kind.endsWith("chase");
    for (let fold = 0; fold < folds; fold += 1) {
      for (let member = 0; member < perFold; member += 1) {
        dots.push({
          cell: dots.length,
          at: (u) => {
            const t = TAU * (u + member / perFold);
            const radius = 4.7 + 2.7 * Math.cos(chase ? 2 * t : t);
            const swing = (Math.PI / folds) * 0.85 * Math.sin(t);
            const [x, y] = polar(radius, (fold * TAU) / folds + swing - Math.PI / 2);
            return { x, y };
          },
        });
      }
    }
    if (folds === 4) dots.push(still(8));
    return { loopMs: 4200, samples: 144, dots };
  },
);

/* -- Fireflies: every dot wandering its own small loop -------------------- */

type FlyKind = "grid" | "ring" | "swarm" | "row";

const fireflies = family<FlyKind>(
  "fireflies",
  false,
  [
    ["grid", "grid"],
    ["ring", "ring"],
    ["swarm", "swarm"],
    ["row", "row"],
  ],
  (kind) => ({
    loopMs: 8400,
    samples: 240,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const a = 1 + Math.floor(hash(i, 1) * 3);
      const b = 1 + Math.floor(hash(i, 2) * 3);
      const turnA = hash(i, 4) < 0.5 ? -1 : 1;
      let home: Vec2 = gridXY(i, G);
      let reach = 1.7;
      if (kind === "ring") home = polar(5.4, (i * TAU) / 9);
      else if (kind === "swarm") {
        home = polar(1.6, (i * TAU) / 9);
        reach = 5.2;
      } else if (kind === "row") {
        home = [2.6 + 1.6 * i, C];
        reach = 1.5 + 4 * hash(i, 6);
      }
      return {
        cell: i,
        at: (u) => ({
          x: home[0] + (kind === "row" ? 0.9 : reach) * Math.sin(TAU * (turnA * a * u + hash(i, 5))),
          y: home[1] + reach * Math.sin(TAU * (b * u + hash(i, 7))),
        }),
      };
    }),
  }),
);

export const CURVE_FAMILIES: Family[] = [
  pendulum,
  bounceLine,
  string,
  cradle,
  weave,
  slinky,
  lissajous,
  rose,
  spirograph,
  outline,
  snake,
  billiards,
  kaleidoscope,
  fireflies,
];
