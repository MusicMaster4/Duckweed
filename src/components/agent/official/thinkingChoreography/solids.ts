import {
  C,
  type Dot,
  easeIO,
  fade,
  family,
  type Family,
  frac,
  project,
  rotX,
  rotY,
  rotZ,
  TAU,
  type Vec3,
} from "./kit";

/* Things with depth: size and brightness stand in for the third dimension. */

const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/* -- Globe: points on a turning sphere ------------------------------------ */

type GlobeLayout = "fibonacci" | "bands" | "poles" | "crown";

function globePoints(layout: GlobeLayout): Vec3[] {
  const at = (latitude: number, longitude: number): Vec3 => [
    Math.cos(latitude) * Math.cos(longitude),
    Math.sin(latitude),
    Math.cos(latitude) * Math.sin(longitude),
  ];
  if (layout === "fibonacci") {
    return Array.from({ length: 9 }, (_, i) => {
      const y = 1 - (2 * (i + 0.5)) / 9;
      const r = Math.sqrt(1 - y * y);
      return [r * Math.cos(i * GOLDEN), y, r * Math.sin(i * GOLDEN)] as Vec3;
    });
  }
  if (layout === "bands") {
    return Array.from({ length: 9 }, (_, i) => {
      const band = Math.floor(i / 3);
      return at((band - 1) * 0.84, ((i % 3) * TAU) / 3 + band * 0.7);
    });
  }
  if (layout === "poles") {
    // Tipped off the spin axis, so the two poles circle instead of standing still.
    return [
      at(Math.PI / 2, 0),
      at(-Math.PI / 2, 0),
      ...Array.from({ length: 7 }, (_, i) => at(0, (i * TAU) / 7)),
    ].map((point) => rotX(point, 0.6));
  }
  return [
    at(Math.PI / 2, 0),
    ...Array.from({ length: 4 }, (_, i) => at(0.6, (i * TAU) / 4)),
    ...Array.from({ length: 4 }, (_, i) => at(-0.6, (i * TAU) / 4 + Math.PI / 4)),
  ];
}

const GLOBE_TILTS: ReadonlyArray<readonly [string, number, number]> = [
  ["level", 0.42, 0],
  ["leaning", -0.5, 0.35],
  ["polar", 0.95, 0],
  ["rolling", 0.2, -0.8],
];

const globe = family<{ layout: GlobeLayout; tiltX: number; tiltZ: number }>(
  "globe",
  true,
  (["fibonacci", "bands", "poles", "crown"] as const).flatMap((layout) =>
    GLOBE_TILTS.map(
      ([name, tiltX, tiltZ]) => [`${layout}-${name}`, { layout, tiltX, tiltZ }] as const,
    ),
  ),
  ({ layout, tiltX, tiltZ }) => ({
    loopMs: 4200,
    samples: 72,
    dots: globePoints(layout).map((point, i): Dot => ({
      cell: i,
      at: (u) => project(rotZ(rotX(rotY(point, TAU * u), tiltX), tiltZ), 6.4),
    })),
  }),
);

/* -- Polyhedra: wireless wireframes, corners only ------------------------- */

type Shape =
  | "cube"
  | "prism"
  | "antiprism"
  | "bipyramid"
  | "pyramid"
  | "tri-stack"
  | "gem"
  | "jack";

/** Each corner, plus the direction it spins relative to the rest. */
function shapePoints(shape: Shape): Array<readonly [Vec3, number]> {
  const ring = (count: number, radius: number, y: number, turn = 0, dir = 1) =>
    Array.from({ length: count }, (_, i): readonly [Vec3, number] => [
      [
        radius * Math.cos((i * TAU) / count + turn),
        y,
        radius * Math.sin((i * TAU) / count + turn),
      ],
      dir,
    ]);
  const point = (x: number, y: number, z: number, dir = 1): readonly [Vec3, number] => [
    [x, y, z],
    dir,
  ];

  switch (shape) {
    case "cube":
      return [...ring(4, 1.41, -1, Math.PI / 4), ...ring(4, 1.41, 1, Math.PI / 4), point(0, 0, 0)];
    case "prism":
      return [...ring(3, 1.3, -1.1), ...ring(3, 1.3, 1.1), point(0, -1.1, 0), point(0, 0, 0), point(0, 1.1, 0)];
    case "antiprism":
      return [...ring(4, 1.4, -0.9), ...ring(4, 1.4, 0.9, Math.PI / 4), point(0, 0, 0)];
    case "bipyramid":
      return [...ring(6, 1.5, 0), point(0, -1.6, 0), point(0, 1.6, 0), point(0, 0, 0)];
    case "pyramid":
      return [...ring(4, 1.5, 1, Math.PI / 4), ...ring(4, 1.05, -0.15), point(0, -1.5, 0)];
    case "tri-stack":
      return [...ring(3, 1.3, -1.15), ...ring(3, 1.5, 0, Math.PI / 3, -1), ...ring(3, 1.3, 1.15)];
    case "gem":
      return [...ring(3, 0.7, -1.05), ...ring(5, 1.5, -0.25), point(0, 1.5, 0)];
    default:
      return [
        point(1.6, 0, 0), point(-1.6, 0, 0), point(0, 1.6, 0), point(0, -1.6, 0),
        point(0, 0, 1.6), point(0, 0, -1.6), point(0, 0.8, 0), point(0, -0.8, 0), point(0, 0, 0),
      ];
  }
}

type Axis = "spin" | "lean" | "tumble" | "precess";

const SHAPES: readonly Shape[] = [
  "cube",
  "prism",
  "antiprism",
  "bipyramid",
  "pyramid",
  "tri-stack",
  "gem",
  "jack",
];
const AXES: readonly Axis[] = ["spin", "lean", "tumble", "precess"];

const polyhedra = family<{ shape: Shape; axis: Axis }>(
  "polyhedron",
  true,
  SHAPES.flatMap((shape) =>
    AXES.map((axis) => [`${shape}-${axis}`, { shape, axis }] as const),
  ),
  ({ shape, axis }) => {
    const corners = shapePoints(shape);
    const reach = Math.max(...corners.map(([p]) => Math.hypot(p[0], p[1], p[2])));
    return {
      loopMs: axis === "tumble" ? 7000 : 5600,
      samples: 96,
      dots: corners.map(([raw, dir], i): Dot => {
        const scaled: Vec3 = [raw[0] / reach, raw[1] / reach, raw[2] / reach];
        // Counter-turning parts keep their own axis; everything else is tipped
        // off the spin axis, so corners that lie on it still travel.
        const point = dir < 0 ? scaled : rotZ(rotX(scaled, 0.5), 0.35);
        return {
          cell: i,
          at: (u) => {
            let p = rotY(point, dir * TAU * u);
            if (axis === "spin") p = rotX(p, 0.56);
            else if (axis === "lean") p = rotZ(rotX(p, -0.4), 0.5);
            // Rolls in the picture plane while it spins: never seen face-on.
            else if (axis === "tumble") p = rotZ(rotX(p, 0.6), TAU * u);
            else p = rotY(rotX(p, 0.7), 0.9 * Math.sin(TAU * u));
            return project(p, 6.3);
          },
        };
      }),
    };
  },
);

/* -- Corkscrew: a turning strand that seems to climb forever -------------- */

type Profile = "column" | "cone" | "funnel" | "hourglass" | "barrel";

function profileRadius(profile: Profile, y: number): number {
  if (profile === "cone") return 0.12 + 0.88 * ((y + 1) / 2);
  if (profile === "funnel") return 0.12 + 0.88 * ((1 - y) / 2);
  if (profile === "hourglass") return 0.16 + 0.84 * Math.abs(y);
  if (profile === "barrel") return Math.sqrt(1 - 0.85 * y * y);
  return 1;
}

const corkscrew = family<{ profile: Profile; turns: number }>(
  "corkscrew",
  false,
  (["column", "cone", "funnel", "hourglass", "barrel"] as const).flatMap((profile) =>
    ([
      ["single", 1],
      ["double", 2],
      ["lazy", 0.5],
    ] as const).map(
      ([name, turns]) => [`${profile}-${name}`, { profile, turns }] as const,
    ),
  ),
  ({ profile, turns }) => ({
    loopMs: 2800,
    samples: 72,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const y = (i - 4) / 4;
      const radius = profileRadius(profile, y);
      return {
        cell: i,
        at: (u) => {
          const a = TAU * (u + (turns * i) / 9);
          return project([radius * Math.cos(a), y * 1.16, radius * Math.sin(a)], 6.2);
        },
      };
    }),
  }),
);

/* -- Helix: two or three strands twisting round one axis ------------------ */

const helix = family<{ strands: number; turns: number; flow: boolean; barrel?: boolean }>(
  "helix",
  true,
  [
    ["double", { strands: 2, turns: 0.75, flow: false }],
    ["double-tight", { strands: 2, turns: 1.5, flow: false }],
    ["double-coiled", { strands: 2, turns: 2.25, flow: false }],
    ["triple", { strands: 3, turns: 1, flow: false }],
    ["triple-tight", { strands: 3, turns: 2, flow: false }],
    ["double-barrel", { strands: 2, turns: 1.2, flow: false, barrel: true }],
    ["double-flowing", { strands: 2, turns: 1.1, flow: true }],
    ["triple-flowing", { strands: 3, turns: 1.4, flow: true }],
    ["triple-barrel", { strands: 3, turns: 1.6, flow: false, barrel: true }],
    ["double-rising", { strands: 2, turns: 1.8, flow: true, barrel: true }],
  ],
  ({ strands, turns, flow, barrel }) => ({
    loopMs: flow ? 4200 : 2800,
    samples: 96,
    dots: Array.from({ length: 9 }, (_, i): Dot => ({
      cell: i,
      at: (u) => {
        const p = flow ? frac(u + i / 9) : i / 8;
        const y = 2 * p - 1;
        const radius = barrel ? Math.sqrt(1 - 0.8 * y * y) : 1;
        const a = TAU * (turns * p + (flow ? 0 : u)) + ((i % strands) * TAU) / strands;
        const pose = project([radius * Math.cos(a), y * 1.16, radius * Math.sin(a)], 6.2);
        if (flow) pose.o = (pose.o ?? 1) * fade(p, 0.08, 0.08);
        return pose;
      },
    })),
  }),
);

/* -- Twist: rows flip like cards, then columns do ------------------------- */

const twist = family<{ lag: number; signs: number[]; spin: boolean }>(
  "twist",
  false,
  [
    ["cascade", { lag: 0.06, signs: [1, 1, 1], spin: false }],
    ["sweep", { lag: 0.11, signs: [1, 1, 1], spin: false }],
    ["louvre", { lag: 0.33, signs: [1, 1, 1], spin: true }],
    ["scissor", { lag: 0.09, signs: [1, -1, 1], spin: false }],
  ],
  ({ lag, signs, spin }) => ({
    loopMs: spin ? 4200 : 5600,
    samples: 280,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const c = (i % 3) - 1;
      const r = Math.floor(i / 3) - 1;
      return {
        cell: i,
        at: (u) => {
          let ax: number;
          let ay: number;
          if (spin) {
            ax = TAU * u * signs[r + 1]! + lag * r * Math.PI;
            ay = TAU * u * signs[c + 1]! + lag * c * Math.PI + Math.PI / 3;
          } else {
            // Rows and columns each flip twice a loop, half a beat apart, and a
            // flip lasts nearly the whole beat: some line is always turning.
            const rowClock = 2 * u - lag * (r + 1) + 2;
            const colClock = 2 * u - 0.5 - lag * (c + 1) + 2;
            ax = Math.PI * signs[r + 1]! * (Math.floor(rowClock) + easeIO(frac(rowClock) / 0.92));
            ay = Math.PI * signs[c + 1]! * (Math.floor(colClock) + easeIO(frac(colClock) / 0.92));
          }
          const z = Math.max(-1, Math.min(1, c * Math.sin(ax) + r * Math.sin(ay)));
          return {
            x: C + 4.8 * c * Math.cos(ax),
            y: C + 4.8 * r * Math.cos(ay),
            s: 1 + 0.14 * z,
            o: 0.8 + 0.2 * ((z + 1) / 2),
          };
        },
      };
    }),
  }),
);

/* -- Atom: tilted orbits, gimbals and spinning coins ---------------------- */

type AtomKind =
  | "classic"
  | "racing"
  | "duo"
  | "saturn"
  | "precessing"
  | "gimbal"
  | "coin"
  | "system"
  | "crossed"
  | "wobble";

const atom = family<AtomKind>(
  "atom",
  true,
  [
    ["classic", "classic"],
    ["racing", "racing"],
    ["duo", "duo"],
    ["saturn", "saturn"],
    ["precessing", "precessing"],
    ["gimbal", "gimbal"],
    ["coin", "coin"],
    ["system", "system"],
    ["crossed", "crossed"],
    ["wobble", "wobble"],
  ],
  (kind) => {
    const dots: Dot[] = [];
    const orbit = (
      count: number,
      radius: number,
      incline: number,
      roll: (u: number) => number,
      cycles: number,
      phase = 0,
    ) => {
      for (let j = 0; j < count; j += 1) {
        dots.push({
          cell: dots.length,
          cycles: Math.abs(cycles) || 1,
          at: (u) => {
            const a = Math.sign(cycles) * TAU * u + (j * TAU) / count + phase;
            const flat: Vec3 = [radius * Math.cos(a), 0, radius * Math.sin(a)];
            return project(rotZ(rotX(flat, incline), roll(u)), 7);
          },
        });
      }
    };
    const core = () => dots.push({ cell: dots.length, at: () => ({ x: C, y: C }) });
    const fixed = (angle: number) => () => angle;

    if (kind === "classic" || kind === "racing") {
      for (let k = 0; k < 3; k += 1) {
        orbit(3, 1, 0.38, fixed((k * Math.PI) / 3), kind === "racing" ? k + 1 : 1, k * 0.7);
      }
    } else if (kind === "duo") {
      orbit(4, 1, 0.38, fixed(Math.PI / 4), 1);
      orbit(4, 1, 0.38, fixed(-Math.PI / 4), -1, 0.4);
      core();
    } else if (kind === "saturn") {
      orbit(8, 1, 0.34, fixed(0.35), 1);
      core();
    } else if (kind === "precessing") {
      // The dots lap the ring twice while the ring itself swings once round.
      for (let j = 0; j < 8; j += 1) {
        dots.push({
          cell: dots.length,
          at: (u) => {
            const a = TAU * 2 * u + (j * TAU) / 8;
            const flat: Vec3 = [Math.cos(a), 0, Math.sin(a)];
            return project(rotZ(rotX(flat, 0.42), TAU * u), 7);
          },
        });
      }
      core();
    } else if (kind === "gimbal") {
      const hoop = (radius: number, turn: (p: Vec3, u: number) => Vec3) => {
        for (let j = 0; j < 3; j += 1) {
          const a = (j * TAU) / 3 + radius;
          const flat: Vec3 = [radius * Math.cos(a), radius * Math.sin(a), 0];
          dots.push({ cell: dots.length, at: (u) => project(turn(flat, u), 7) });
        }
      };
      hoop(1, (p, u) => rotY(p, TAU * u));
      hoop(0.7, (p, u) => rotX(p, TAU * 2 * u));
      hoop(0.4, (p, u) => rotY(p, -TAU * u));
    } else if (kind === "coin") {
      // Rocks hard from side to side but never turns fully edge-on, where the
      // ring would collapse into a line.
      for (let j = 0; j < 8; j += 1) {
        dots.push({
          cell: dots.length,
          at: (u) => {
            const a = (j * TAU) / 8 + TAU * u;
            const flat: Vec3 = [Math.cos(a), Math.sin(a), 0];
            return project(rotY(flat, 1.1 * Math.sin(TAU * u)), 7);
          },
        });
      }
      core();
    } else if (kind === "system") {
      orbit(3, 1, 0.42, fixed(0.2), 1);
      orbit(3, 0.68, 0.42, fixed(0.2), 2, 0.5);
      orbit(3, 0.36, 0.42, fixed(0.2), 3, 1);
    } else if (kind === "crossed") {
      orbit(4, 1, 0.3, fixed(0), 1);
      orbit(4, 1, 0.3, fixed(Math.PI / 2), 1, 0.4);
      core();
    } else {
      // A spun plate settling: the ring's lean circles while it keeps turning.
      for (let j = 0; j < 8; j += 1) {
        dots.push({
          cell: dots.length,
          at: (u) => {
            const a = (j * TAU) / 8 + TAU * u;
            const flat: Vec3 = [Math.cos(a), 0, Math.sin(a)];
            return project(rotX(rotY(rotX(flat, 0.4), TAU * 2 * u), 0.95), 7);
          },
        });
      }
      core();
    }
    return { loopMs: 4900, samples: 96, dots };
  },
);

/* -- Knot: dots threading a torus knot ------------------------------------ */

const knot = family<readonly [number, number]>(
  "knot",
  true,
  [
    ["trefoil", [2, 3]],
    ["trefoil-flat", [3, 2]],
    ["cinquefoil", [2, 5]],
    ["quatrefoil", [3, 4]],
    ["quatrefoil-flat", [4, 3]],
    ["star", [3, 5]],
    ["crown", [1, 4]],
    ["ripple", [1, 3]],
    ["septfoil", [2, 7]],
  ],
  ([p, q]) => ({
    loopMs: 4200 + 700 * p,
    samples: 48 * Math.max(p, q),
    dots: Array.from({ length: 9 }, (_, i): Dot => ({
      cell: i,
      at: (u) => {
        // Nine dots on a three-fold knot would stack in threes; nudge the spacing.
        const a = TAU * (u + i / 9 + (p % 3 === 0 ? i * 0.0123 : 0));
        const tube = 2 + Math.cos(q * a);
        return project(
          [(tube * Math.cos(p * a)) / 3, (tube * Math.sin(p * a)) / 3, Math.sin(q * a)],
          7.2,
        );
      },
    })),
  }),
);

/* -- Braid: strands weaving over and under -------------------------------- */

type BraidKind = "stream" | "pair" | "plait" | "rope" | "wreath" | "wreath-counter";

const braid = family<BraidKind>(
  "braid",
  true,
  [
    ["stream", "stream"],
    ["pair", "pair"],
    ["plait", "plait"],
    ["rope", "rope"],
    ["wreath", "wreath"],
    ["wreath-counter", "wreath-counter"],
  ],
  (kind) => {
    const dots: Dot[] = [];
    if (kind === "wreath" || kind === "wreath-counter") {
      for (let i = 0; i < 9; i += 1) {
        const strand = i % 3;
        const dir = kind === "wreath-counter" && strand === 1 ? -1 : 1;
        dots.push({
          cell: i,
          at: (u) => {
            const a = dir * TAU * (u + Math.floor(i / 3) / 3) + strand * 0.7;
            const weave = 3 * a + (strand * TAU) / 3;
            const radius = (5.4 + 1.7 * Math.sin(weave)) / 7.2;
            return project([radius * Math.cos(a), radius * Math.sin(a), Math.cos(weave)], 7.2);
          },
        });
      }
      return { loopMs: 5600, samples: 144, dots };
    }
    const strands = kind === "pair" ? 2 : 3;
    for (let i = 0; i < 9; i += 1) {
      const strand = i % strands;
      const order = Math.floor(i / strands);
      const perStrand = Math.ceil(9 / strands);
      dots.push({
        cell: i,
        at: (u) => {
          const p = frac(u + order / perStrand + strand / 9);
          const a =
            kind === "plait"
              ? TAU * (p + strand / 3)
              : TAU * 1.5 * p + (strand * TAU) / strands - (kind === "rope" ? TAU * u : 0);
          const z = kind === "plait" ? Math.sin(2 * a) : Math.cos(a);
          const pose = project([0.86 * Math.sin(a), 2.28 * p - 1.14, z], 6.5);
          pose.o = (pose.o ?? 1) * fade(p, 0.08, 0.08);
          return pose;
        },
      });
    }
    return { loopMs: 4200, samples: 144, dots };
  },
);

/* -- Runway: lanes of dots rushing toward the viewer ---------------------- */

type RunwayKind = "approach" | "retreat" | "swerve" | "hills";

const runway = family<RunwayKind>(
  "runway",
  false,
  [
    ["approach", "approach"],
    ["retreat", "retreat"],
    ["swerve", "swerve"],
    ["hills", "hills"],
  ],
  (kind) => ({
    loopMs: 2800,
    samples: 120,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const lane = (i % 3) - 1;
      const order = Math.floor(i / 3);
      return {
        cell: i,
        at: (u) => {
          const raw = frac(u + order / 3);
          const p = kind === "retreat" ? 1 - raw : raw;
          const swerve = kind === "swerve" ? 1.5 * p * Math.sin(TAU * u) : 0;
          const hill = kind === "hills" ? -1.6 * Math.sin(TAU * 1.5 * p) * p : 0;
          return {
            x: C + lane * (1.1 + (kind === "swerve" ? 4.4 : 5.6) * Math.pow(p, 1.3)) + swerve,
            y: 3.2 + 12.6 * Math.pow(p, 1.8) + hill,
            s: 0.72 + 0.43 * p,
            o: fade(raw, 0.1, 0.12),
          };
        },
      };
    }),
  }),
);

/* -- Parallax: three depths drifting past at three speeds ----------------- */

const parallax = family<{ rows: number[]; dirs: number[] }>(
  "parallax",
  false,
  [
    ["layers", { rows: [3.6, 9, 14.4], dirs: [1, 1, 1] }],
    ["scattered", { rows: [5.4, 12.6, 9], dirs: [1, 1, 1] }],
    ["two-way", { rows: [3.6, 9, 14.4], dirs: [1, -1, 1] }],
    ["crossing", { rows: [9, 4.2, 13.8], dirs: [-1, 1, 1] }],
  ],
  ({ rows, dirs }) => ({
    loopMs: 8400,
    samples: 72,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const layer = Math.floor(i / 3);
      const order = i % 3;
      const scatter = ((order * 7 + layer * 3) % 5) * 0.55 - 1.1;
      return {
        cell: i,
        cycles: layer + 1,
        at: (u) => {
          const p = frac(u + order / 3 + layer * 0.13);
          const travel = dirs[layer]! > 0 ? p : 1 - p;
          return {
            x: 1.6 + 14.8 * travel,
            y: rows[layer]! + scatter,
            s: 0.82 + 0.15 * layer,
            o: fade(p, 0.1, 0.1),
          };
        },
      };
    }),
  }),
);

export const SOLID_FAMILIES: Family[] = [
  globe,
  polyhedra,
  corkscrew,
  helix,
  twist,
  atom,
  knot,
  braid,
  runway,
  parallax,
];
