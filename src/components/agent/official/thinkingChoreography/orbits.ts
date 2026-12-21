import {
  bump,
  C,
  clamp01,
  type Dot,
  easeIO,
  easeOutBack,
  family,
  type Family,
  frac,
  polar,
  RING,
  ringAngle,
  still,
  TAU,
} from "./kit";

/* Things that circle a centre: orbits, wheels, hands, spirals. */

const UP = -Math.PI / 2;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/* -- Orrery: nine orbits at nine speeds ----------------------------------- */

const orrery = family<{ cycles: number[]; spiral?: number; loopMs: number }>(
  "orrery",
  true,
  [
    ["inner-fast", { cycles: [9, 8, 7, 6, 5, 4, 3, 2, 1], loopMs: 8400 }],
    ["outer-fast", { cycles: [1, 2, 3, 4, 5, 6, 7, 8, 9], loopMs: 14000 }],
    ["counter", { cycles: [9, -8, 7, -6, 5, -4, 3, -2, 1], loopMs: 8400 }],
    ["two-speed", { cycles: [3, 3, 3, 3, -2, -2, -2, -2, -2], loopMs: 5600 }],
    ["waltz", { cycles: [4, 5, 6, 7, 8, 7, 6, 5, 4], loopMs: 9800 }],
    ["odd-steps", { cycles: [9, 7, 5, 3, 1, 3, 5, 7, 9], loopMs: 12600 }],
    ["spiral-start", { cycles: [9, 8, 7, 6, 5, 4, 3, 2, 1], spiral: 0.55, loopMs: 8400 }],
    ["thirds", { cycles: [6, 6, 6, 4, 4, 4, 2, 2, 2], loopMs: 7000 }],
    ["mirror-halves", { cycles: [5, -5, 4, -4, 3, -3, 2, -2, 1], loopMs: 7000 }],
    ["slow-core", { cycles: [1, 2, 4, 6, 6, 4, 2, 1, 1], spiral: 0.3, loopMs: 9800 }],
  ],
  ({ cycles, spiral = 0, loopMs }) => ({
    loopMs,
    samples: 48,
    dots: cycles.map((k, i): Dot => {
      const r = 1.7 + 0.73 * i;
      const sign = Math.sign(k);
      // Uneven starts: orbits this close would merge if they ever all lined up,
      // and evenly stepped starts always do at some point in the loop.
      const start = UP + i * i * GOLDEN + i * spiral;
      return {
        cell: i,
        cycles: Math.abs(k),
        at: (u) => {
          const [x, y] = polar(r, start + sign * TAU * u);
          return { x, y };
        },
      };
    }),
  }),
);

/* -- Gears: three spinning triangles on a shared orbit -------------------- */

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
    ["tight", { ratio: 4, R: 5.4, r: 1.9 }],
  ],
  ({ ratio, R, r }) => ({
    loopMs: 5600,
    samples: 144,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const group = Math.floor(i / 3);
      const member = i % 3;
      return {
        cell: i,
        at: (u) => {
          const a = TAU * u + (group * TAU) / 3 + UP;
          const b = ratio * TAU * u + (member * TAU) / 3 + (group * TAU) / 3;
          return {
            x: C + R * Math.cos(a) + r * Math.cos(b),
            y: C + R * Math.sin(a) + r * Math.sin(b),
          };
        },
      };
    }),
  }),
);

/* -- Binaries: pairs (or quartets) circling each other around the middle -- */

const binaries = family<{ size: 2 | 4; ratio: number; R: number; r: number }>(
  "binaries",
  true,
  [
    ["waltzing", { size: 2, ratio: -3, R: 5.2, r: 2 }],
    ["spinning", { size: 2, ratio: 3, R: 5.2, r: 2 }],
    ["dizzy", { size: 2, ratio: -5, R: 5.4, r: 1.8 }],
    ["lazy", { size: 2, ratio: 2, R: 5, r: 2.3 }],
    ["locked", { size: 2, ratio: -2, R: 4.6, r: 2.7 }],
    ["quartets", { size: 4, ratio: -2, R: 3.9, r: 3.2 }],
    ["quartets-fast", { size: 4, ratio: 3, R: 4.2, r: 2.9 }],
    ["quartets-counter", { size: 4, ratio: -4, R: 4.4, r: 2.7 }],
  ],
  ({ size, ratio, R, r }) => {
    const groups = 8 / size;
    const dots = RING.map((cell, k): Dot => {
      const group = Math.floor(k / size);
      const member = k % size;
      return {
        cell,
        at: (u) => {
          const a = TAU * u + (group * TAU) / groups + UP;
          const b = ratio * TAU * u + (member * TAU) / size;
          return {
            x: C + R * Math.cos(a) + r * Math.cos(b),
            y: C + R * Math.sin(a) + r * Math.sin(b),
          };
        },
      };
    });
    dots.push(still(4));
    return { loopMs: 5600, samples: 144, dots };
  },
);

/* -- Rings: concentric rings turning against each other ------------------- */

type RingSpec = readonly [count: number, radius: number, cycles: number];

function ringDots(specs: readonly RingSpec[], phaseStep = 0): Dot[] {
  const dots: Dot[] = [];
  specs.forEach(([count, radius, cycles], ringIndex) => {
    for (let j = 0; j < count; j += 1) {
      const cell = dots.length;
      if (radius === 0) {
        dots.push(still(cell));
        continue;
      }
      const start = UP + (j * TAU) / count + ringIndex * phaseStep;
      const sign = Math.sign(cycles);
      dots.push({
        cell,
        cycles: Math.abs(cycles),
        at: (u) => {
          const [x, y] = polar(radius, start + sign * TAU * u);
          return { x, y };
        },
      });
    }
  });
  return dots;
}

const rings = family<readonly RingSpec[]>(
  "rings",
  true,
  [
    ["three-six", [[3, 2.6, 2], [6, 6.9, -1]]],
    ["squares", [[1, 0, 1], [4, 3.4, -2], [4, 7.1, 1]]],
    ["triple", [[3, 2.4, 3], [3, 4.9, -2], [3, 7.4, 1]]],
    ["staircase", [[2, 2, -4], [3, 4.6, 3], [4, 7.2, -1]]],
    ["four-five", [[4, 3.3, 2], [5, 7, -1]]],
    ["pair-and-six", [[1, 0, 1], [2, 2.7, 3], [6, 7, -1]]],
    ["five-four", [[5, 6.9, 1], [4, 3.5, -1]]],
    ["twins", [[1, 0, 1], [4, 4, 3], [4, 7.2, -2]]],
    ["lone-runner", [[1, 3.4, -5], [8, 7.1, 1]]],
  ],
  (specs) => ({ loopMs: 7000, samples: 48, dots: ringDots(specs) }),
);

/* -- Galaxy: arms that wind up and unwind --------------------------------- */

const galaxy = family<{ arms: number; radii: number[]; cycles: number[]; core: boolean }>(
  "galaxy",
  true,
  [
    ["two-arm", { arms: 2, radii: [1.9, 3.7, 5.5, 7.3], cycles: [4, 3, 2, 1], core: true }],
    ["four-arm", { arms: 4, radii: [3.6, 7.2], cycles: [2, 1], core: true }],
    ["three-arm", { arms: 3, radii: [2.4, 4.9, 7.4], cycles: [3, 2, 1], core: false }],
    ["rim-led", { arms: 3, radii: [2.4, 4.9, 7.4], cycles: [1, 2, 3], core: false }],
    ["shearing", { arms: 2, radii: [1.9, 3.7, 5.5, 7.3], cycles: [2, -1, 2, -1], core: true }],
    ["barred", { arms: 2, radii: [1.9, 3.7, 5.5, 7.3], cycles: [1, 1, 2, 3], core: true }],
    ["pinwheel", { arms: 4, radii: [3.6, 7.2], cycles: [3, 1], core: true }],
  ],
  ({ arms, radii, cycles, core }) => {
    const dots: Dot[] = [];
    for (let arm = 0; arm < arms; arm += 1) {
      radii.forEach((radius, k) => {
        const start = UP + (arm * TAU) / arms;
        const turns = cycles[k]!;
        dots.push({
          cell: dots.length,
          cycles: Math.abs(turns),
          at: (u) => {
            const [x, y] = polar(radius, start + Math.sign(turns) * TAU * u);
            return { x, y };
          },
        });
      });
    }
    if (core) dots.push(still(dots.length));
    return { loopMs: 8400, samples: 48, dots };
  },
);

/* -- Clock: hands made of dots -------------------------------------------- */

type ClockKind = "two-hand" | "counter" | "three-hand" | "scissors" | "metronome";

function hand(radii: number[], cycles: number, firstCell: number, start = UP): Dot[] {
  return radii.map((radius, k): Dot => ({
    cell: firstCell + k,
    cycles: Math.abs(cycles),
    at: (u) => {
      const [x, y] = polar(radius, start + Math.sign(cycles) * TAU * u);
      return { x, y };
    },
  }));
}

const clock = family<ClockKind>(
  "clock",
  true,
  [
    ["two-hand", "two-hand"],
    ["counter", "counter"],
    ["three-hand", "three-hand"],
    ["scissors", "scissors"],
    ["metronome", "metronome"],
  ],
  (kind) => {
    // Dots along a hand sit a full dot apart, so a hand reads as beads, not a bar.
    const long = [2.6, 4.2, 5.8, 7.4];
    const short = [2.6, 4.2, 5.8];
    if (kind === "two-hand" || kind === "counter") {
      const dots = [
        ...hand(long, kind === "counter" ? 3 : 4, 0),
        ...hand(short, kind === "counter" ? -1 : 1, 4, UP + 2),
        ...hand([7.4], kind === "counter" ? -5 : 6, 7, UP + 4),
        still(8),
      ];
      return { loopMs: 8400, samples: 48, dots };
    }
    if (kind === "three-hand") {
      const dots = [
        ...hand([2.6, 5, 7.4], 3, 0),
        ...hand([2.6, 5, 7.4], -2, 3, UP + 2.1),
        ...hand([3.8, 6.2], 1, 6, UP + 4.2),
        still(8),
      ];
      return { loopMs: 8400, samples: 48, dots };
    }
    if (kind === "scissors") {
      const radii = [1.9, 3.7, 5.5, 7.3];
      const blade = (side: number, firstCell: number) =>
        radii.map((radius, k): Dot => ({
          cell: firstCell + k,
          at: (u) => {
            // Two snips per turn; the blades never close far enough to touch.
            const open = 0.5 + 1.0 * (0.5 - 0.5 * Math.cos(TAU * 2 * u));
            const [x, y] = polar(radius, UP + side * open + TAU * u);
            return { x, y };
          },
        }));
      return { loopMs: 4200, samples: 144, dots: [...blade(1, 0), ...blade(-1, 4), still(8)] };
    }
    const dots = Array.from({ length: 8 }, (_, k): Dot => ({
      cell: k,
      at: (u) => {
        const a = UP + 0.5 * Math.sin(TAU * u);
        const radius = 1.72 * (k + 1);
        return { x: C + radius * Math.cos(a), y: 16.2 + radius * Math.sin(a) };
      },
    }));
    dots.push(still(8, C, 16.2));
    return { loopMs: 2800, dots };
  },
);

/* -- Propeller: rigid arms, whipping arms, a rocking bar ------------------ */

type Spin = "steady" | "whip" | "ticks" | "rock";

const propeller = family<{ arms: 1 | 3 | 4; spin: Spin }>(
  "propeller",
  true,
  [
    ["baton", { arms: 1, spin: "steady" }],
    ["baton-whip", { arms: 1, spin: "whip" }],
    ["baton-ticks", { arms: 1, spin: "ticks" }],
    ["seesaw", { arms: 1, spin: "rock" }],
    ["cross", { arms: 4, spin: "steady" }],
    ["cross-whip", { arms: 4, spin: "whip" }],
    ["cross-ticks", { arms: 4, spin: "ticks" }],
    ["tri", { arms: 3, spin: "steady" }],
    ["tri-whip", { arms: 3, spin: "whip" }],
    ["tri-ticks", { arms: 3, spin: "ticks" }],
  ],
  ({ arms, spin }) => {
    const angle = (u: number, reach: number) => {
      if (spin === "steady") return TAU * u;
      if (spin === "whip") return TAU * u - 0.75 * reach * Math.sin(TAU * 2 * u);
      if (spin === "rock") return 0.46 * Math.sin(TAU * u);
      const steps = arms === 3 ? 9 : 8;
      const lagged = frac(u * steps) - 0.16 * reach;
      return ((Math.floor(u * steps) + easeOutBack(lagged / 0.8)) * TAU) / steps;
    };
    const dots: Dot[] = [];
    if (arms === 1) {
      for (let i = 0; i < 9; i += 1) {
        const d = (i - 4) * 1.85;
        dots.push({
          cell: i,
          at: (u) => {
            const a = angle(u, Math.abs(d) / 7.4);
            return { x: C + d * Math.cos(a), y: C + d * Math.sin(a) };
          },
        });
      }
    } else {
      const radii = arms === 3 ? [2.4, 4.9, 7.4] : [3.7, 7.4];
      for (let arm = 0; arm < arms; arm += 1) {
        for (const radius of radii) {
          dots.push({
            cell: dots.length,
            at: (u) => {
              const [x, y] = polar(radius, UP + (arm * TAU) / arms + angle(u, radius / 7.4));
              return { x, y };
            },
          });
        }
      }
      if (arms === 4) dots.push(still(8));
    }
    return { loopMs: spin === "rock" ? 2800 : 4200, samples: spin === "ticks" ? 360 : 144, dots };
  },
);

/* -- Hypno: a rigid spiral turning, so it seems to pour outward ----------- */

const hypno = family<{ arms: number; step: number; golden?: boolean; breathe?: boolean }>(
  "hypno",
  true,
  [
    ["tight", { arms: 1, step: 1.05 }],
    ["loose", { arms: 1, step: 1.7 }],
    ["golden", { arms: 1, step: 2.39996, golden: true }],
    ["two-arm", { arms: 2, step: 0.6 }],
    ["three-arm", { arms: 3, step: 0.7 }],
    ["winding", { arms: 1, step: 1.5, breathe: true }],
    ["three-arm-winding", { arms: 3, step: 0.8, breathe: true }],
  ],
  ({ arms, step, golden, breathe }) => {
    const dots: Dot[] = [];
    const add = (radius: number, base: number, order: number) => {
      dots.push({
        cell: dots.length,
        at: (u) => {
          const twist = breathe ? step * (0.6 + 0.4 * Math.sin(TAU * u)) : step;
          const [x, y] = polar(radius, base + order * twist + TAU * u);
          return { x, y };
        },
      });
    };
    if (arms === 1) {
      for (let i = 0; i < 9; i += 1) {
        add(golden ? 2.45 * Math.sqrt(i + 0.55) : 1.7 + 0.73 * i, UP, i);
      }
    } else {
      const perArm = arms === 2 ? 4 : 3;
      for (let arm = 0; arm < arms; arm += 1) {
        for (let k = 0; k < perArm; k += 1) {
          add(arms === 2 ? 1.9 + 1.8 * k : 2.4 + 2.5 * k, UP + (arm * TAU) / arms, k);
        }
      }
      if (arms === 2) dots.push(still(8));
    }
    return { loopMs: 4200, samples: 144, dots };
  },
);

/* -- Sunflower: a seed head whose spirals keep re-forming ----------------- */

const sunflower = family<{ angle: number; swing: number; turns: number }>(
  "sunflower",
  true,
  [
    ["golden", { angle: 2.39996, swing: 0.2, turns: 1 }],
    ["golden-unwinding", { angle: 2.39996, swing: 0.3, turns: -1 }],
    ["quarters", { angle: Math.PI / 2 + 0.25, swing: 0.2, turns: 1 }],
    ["thirds", { angle: TAU / 3 + 0.2, swing: 0.16, turns: -1 }],
    ["fifths", { angle: 2.513, swing: 0.14, turns: 1 }],
    ["halves", { angle: Math.PI - 0.35, swing: 0.24, turns: 1 }],
    ["sevenths", { angle: (TAU * 3) / 7, swing: 0.14, turns: -1 }],
  ],
  ({ angle, swing, turns }) => ({
    loopMs: 5600,
    samples: 144,
    dots: Array.from({ length: 9 }, (_, i): Dot => ({
      cell: i,
      at: (u) => {
        // The head turns as its spirals wind, so even the innermost seed travels.
        const a = UP + i * (angle + swing * Math.sin(TAU * u)) + turns * TAU * u;
        const [x, y] = polar(2.45 * Math.sqrt(i + 0.55), a);
        return { x, y };
      },
    })),
  }),
);

/* -- Iris: one ring that breathes, ripples and flexes --------------------- */

type IrisKind =
  | "breathe"
  | "star"
  | "star-turning"
  | "ellipse"
  | "trefoil"
  | "hula"
  | "dip"
  | "flick"
  | "double-dip"
  | "valve";

const iris = family<IrisKind>(
  "iris",
  true,
  [
    ["breathe", "breathe"],
    ["star", "star"],
    ["star-turning", "star-turning"],
    ["ellipse", "ellipse"],
    ["trefoil", "trefoil"],
    ["hula", "hula"],
    ["dip", "dip"],
    ["flick", "flick"],
    ["double-dip", "double-dip"],
    ["valve", "valve"],
  ],
  (kind) => {
    const dots = RING.map((cell, k): Dot => {
      const base = ringAngle(k);
      return {
        cell,
        at: (u) => {
          let radius = 5;
          let a = base;
          if (kind === "breathe") {
            radius = 5.6 + 1.7 * Math.sin(TAU * 2 * u);
            a += TAU * u;
          } else if (kind === "star" || kind === "star-turning") {
            radius = 5 + 2.4 * (k % 2 ? 1 : -1) * Math.sin(TAU * 2 * u);
            if (kind === "star-turning") a += TAU * u;
          } else if (kind === "ellipse") {
            radius = 5 + 2.4 * Math.sin(TAU * u - 2 * base);
          } else if (kind === "trefoil") {
            radius = 5.1 + 2.3 * Math.sin(TAU * u - 3 * base);
          } else if (kind === "hula") {
            radius = 5 + 2.3 * Math.sin(TAU * u - base);
          } else if (kind === "dip") {
            radius = 6.9 - 3.4 * bump(frac(u - k / 8), 0.45);
            a += TAU * u;
          } else if (kind === "flick") {
            radius = 4.4 + 3 * bump(frac(u - k / 8), 0.42);
            a -= TAU * u;
          } else if (kind === "double-dip") {
            radius = 6.9 - 3.2 * bump(frac(2 * u - k / 4), 0.6);
            a += TAU * u;
          } else {
            radius = 5.6 + 1.7 * Math.sin(TAU * 2 * u);
            a += 0.7 * Math.sin(TAU * u);
          }
          const [x, y] = polar(radius, a);
          return { x, y };
        },
      };
    });
    dots.push(still(4));
    return { loopMs: 4200, samples: 144, dots };
  },
);

/* -- Accordion: a string of dots stretching round a ring and bunching ---- */

const accordion = family<{ rx: number; ry: number; gap: number; lag: number; beats: number }>(
  "accordion",
  true,
  [
    ["ring", { rx: 6.7, ry: 6.7, gap: 0.06, lag: 0.017, beats: 1 }],
    ["oval", { rx: 7.3, ry: 4.4, gap: 0.06, lag: 0.017, beats: 1 }],
    ["double-time", { rx: 6.7, ry: 6.7, gap: 0.05, lag: 0.02, beats: 2 }],
    ["tight", { rx: 6.7, ry: 6.7, gap: 0.045, lag: 0.012, beats: 1 }],
    ["caterpillar", { rx: 6.7, ry: 6.7, gap: 1 / 9, lag: 0.04, beats: 1 }],
    ["recoil", { rx: 6.7, ry: 6.7, gap: 0.07, lag: -0.008, beats: 1 }],
    ["tall-oval", { rx: 4.6, ry: 7.3, gap: 0.05, lag: 0.02, beats: 2 }],
  ],
  ({ rx, ry, gap, lag, beats }) => ({
    loopMs: 2800 * beats,
    samples: 160 * beats,
    dots: Array.from({ length: 9 }, (_, i): Dot => ({
      cell: i,
      at: (u) => {
        const a = TAU * (u + gap * i + easeIO(frac(beats * u + lag * i))) + UP;
        return { x: C + rx * Math.cos(a), y: C + ry * Math.sin(a) };
      },
    })),
  }),
);

/* -- Fan: an arc of dots opening into a ring and folding back ------------- */

type FanKind = "ring" | "ring-turning" | "ring-counter" | "butterfly";

const fan = family<FanKind>(
  "fan",
  true,
  [
    ["ring", "ring"],
    ["ring-turning", "ring-turning"],
    ["ring-counter", "ring-counter"],
    ["butterfly", "butterfly"],
  ],
  (kind) => {
    const open = (u: number) => 0.5 - 0.5 * Math.cos(TAU * u);
    if (kind === "butterfly") {
      const wing = (side: number, firstCell: number) =>
        Array.from({ length: 4 }, (_, k): Dot => ({
          cell: firstCell + k,
          at: (u) => {
            const spread = 0.27 + 0.25 * open(u);
            const a = side * UP + (k - 1.5) * spread * side;
            return {
              x: C + 6.6 * Math.cos(a),
              y: C + 6.6 * Math.sin(a) + 1.1 * Math.sin(TAU * u),
            };
          },
        }));
      const body: Dot = { cell: 8, at: (u) => ({ x: C, y: C + 1.1 * Math.sin(TAU * u) }) };
      return { loopMs: 1800, dots: [...wing(1, 0), ...wing(-1, 4), body] };
    }
    const beats = kind === "ring-counter" ? 2 : 1;
    const turn = kind === "ring-turning" ? 1 : kind === "ring-counter" ? -1 : 0;
    const dots = Array.from({ length: 9 }, (_, i): Dot => ({
      cell: i,
      at: (u) => {
        // Folded, the dots still sit a dot apart: an arc, never a single ball.
        const spread = 0.28 + (TAU / 9 - 0.28) * open(beats * u);
        const [x, y] = polar(6.7, UP + (i - 4) * spread + turn * TAU * u);
        return { x, y };
      },
    }));
    return { loopMs: turn ? 4200 : 2400, dots };
  },
);

/* -- Gap hop: nine dots on ten seats, each hopping into the empty one ----- */

const gapHop = family<{ hop: number }>(
  "gap-hop",
  true,
  [
    ["slide", { hop: 0 }],
    ["leap", { hop: 1.8 }],
    ["dip", { hop: -2.4 }],
  ],
  ({ hop }) => ({
    loopMs: 2700,
    samples: 270,
    dots: Array.from({ length: 9 }, (_, k): Dot => ({
      cell: k,
      at: (u) => {
        const seat = TAU / 10;
        // A hop outlasts its turn, so two or three dots are always in the air.
        const v = u - (8 - k) / 9;
        const raw = clamp01((frac(v) * 9) / 2.4);
        const hops = Math.floor(v) + easeIO(raw);
        // The ring turns once a loop; the hops ride on top of that.
        const a = UP + seat * (k + hops - u) + TAU * u;
        const [x, y] = polar(6.4 + hop * Math.sin(Math.PI * raw) * 0.6, a);
        return { x, y };
      },
    })),
  }),
);

/* -- Roller: a wheel or a box that really rolls --------------------------- */

type RollerKind = "wheel" | "box" | "slope";

const roller = family<RollerKind>(
  "roller",
  true,
  [
    ["wheel", "wheel"],
    ["box", "box"],
    ["slope", "slope"],
  ],
  (kind) => {
    if (kind === "box") {
      const half = 3.6;
      const reach = half + 1.25;
      const dots = Array.from({ length: 9 }, (_, i): Dot => ({
        cell: i,
        at: (u) => {
          const quarter = easeIO(frac(u * 4) / 0.8);
          const a = (Math.PI / 2) * (Math.floor(u * 4) + quarter);
          const lift = reach * Math.SQRT2 * Math.cos((Math.PI / 2) * quarter - Math.PI / 4);
          const cy = 16.6 - lift;
          const dx = ((i % 3) - 1) * half;
          const dy = (Math.floor(i / 3) - 1) * half;
          return {
            x: C + dx * Math.cos(a) - dy * Math.sin(a),
            y: cy + dx * Math.sin(a) + dy * Math.cos(a),
          };
        },
      }));
      return { loopMs: 4200, samples: 240, dots };
    }
    const radius = 3.6;
    const travel = kind === "wheel" ? 3.5 : 2.6;
    const dots = RING.map((cell, k): Dot => ({
      cell,
      at: (u) => {
        const shift = travel * Math.sin(TAU * u);
        const a = ringAngle(k) + shift / radius;
        const cx = C + shift;
        const cy = kind === "wheel" ? C : C + 0.8 * shift;
        return { x: cx + radius * Math.cos(a), y: cy + radius * Math.sin(a) };
      },
    }));
    dots.push({
      cell: 4,
      at: (u) => {
        const shift = travel * Math.sin(TAU * u);
        return { x: C + shift, y: kind === "wheel" ? C : C + 0.8 * shift };
      },
    });
    return { loopMs: 3500, dots };
  },
);

export const ORBIT_FAMILIES: Family[] = [
  orrery,
  gears,
  binaries,
  rings,
  galaxy,
  clock,
  propeller,
  hypno,
  sunflower,
  iris,
  accordion,
  fan,
  gapHop,
  roller,
];
