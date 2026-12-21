import { C, type Dot, fade, family, type Family, frac, hash, TAU } from "./kit";

/* Streams: dots are born, travel, fade out and come round again. */

const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/* -- Tunnel: an endless zoom that never leaves the box -------------------- */

const tunnel = family<{ inward: boolean; swirl: number; arms: number }>(
  "tunnel",
  true,
  [
    ["warp", { inward: false, swirl: 0.5, arms: 0 }],
    ["rays", { inward: false, swirl: 0, arms: 3 }],
    ["pinwheel", { inward: false, swirl: 2.4, arms: 0 }],
    ["implode", { inward: true, swirl: 0.5, arms: 0 }],
    ["crosshair", { inward: true, swirl: 0, arms: 4 }],
    ["tri-jets", { inward: false, swirl: 1.2, arms: 3 }],
    ["whirlpool", { inward: true, swirl: 1.8, arms: 3 }],
    ["shutter", { inward: false, swirl: -0.8, arms: 4 }],
    ["scatter", { inward: false, swirl: 0, arms: 0 }],
    ["gather", { inward: true, swirl: 2.6, arms: 0 }],
  ],
  ({ inward, swirl, arms }) => ({
    loopMs: 2800,
    samples: 140,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const start = arms ? ((i % arms) * TAU) / arms : i * GOLDEN;
      return {
        cell: i,
        at: (u) => {
          const raw = frac(u + i / 9);
          const p = inward ? 1 - raw : raw;
          const radius = 0.5 + 7.1 * Math.pow(p, 1.1);
          const a = start + swirl * p;
          return {
            x: C + radius * Math.cos(a),
            y: C + radius * Math.sin(a),
            s: 0.3 + 0.9 * p,
            o: fade(raw, 0.16, 0.16),
          };
        },
      };
    }),
  }),
);

/* -- Drain: a spiral arm swirling into the centre, or out of it ----------- */

const drain = family<{ turns: number; outward: boolean; spin: number }>(
  "drain",
  true,
  [
    ["plughole", { turns: 1.6, outward: false, spin: 1 }],
    ["shallow", { turns: 1.3, outward: false, spin: 1 }],
    ["tight", { turns: 2.4, outward: false, spin: 1 }],
    ["bloom", { turns: 1.6, outward: true, spin: 1 }],
    ["unwinding", { turns: 1.3, outward: true, spin: -1 }],
    ["still-arm", { turns: 1.6, outward: false, spin: 0 }],
    ["still-bloom", { turns: 2.4, outward: true, spin: 0 }],
    ["cyclone", { turns: 1.4, outward: false, spin: 2 }],
    ["backwash", { turns: 1.6, outward: false, spin: -1 }],
    ["geyser", { turns: 1.4, outward: true, spin: 2 }],
  ],
  ({ turns, outward, spin }) => ({
    loopMs: 4200,
    samples: 200,
    dots: Array.from({ length: 9 }, (_, i): Dot => ({
      cell: i,
      at: (u) => {
        const raw = frac(u + i / 9);
        const p = outward ? 1 - raw : raw;
        const radius = 7.5 * Math.pow(1 - p, 1.15);
        const a = TAU * (turns * p + spin * u);
        return {
          x: C + radius * Math.cos(a),
          y: C + radius * Math.sin(a),
          s: 0.35 + 0.8 * (1 - p),
          // Gone before the centre, where a spiral arm would bunch into a knot.
          o: outward ? fade(raw, 0.32, 0.12) : fade(raw, 0.12, 0.32),
        };
      },
    })),
  }),
);

/* -- Fountain: arcs under gravity ----------------------------------------- */

type FountainKind = "twin" | "arc" | "triple" | "shower" | "skipping" | "spray";

const fountain = family<FountainKind>(
  "fountain",
  false,
  [
    ["twin", "twin"],
    ["arc", "arc"],
    ["triple", "triple"],
    ["shower", "shower"],
    ["skipping", "skipping"],
    ["spray", "spray"],
  ],
  (kind) => ({
    loopMs: kind === "shower" ? 3500 : 2800,
    samples: 160,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const arc = (p: number) => 4 * p * (1 - p);
      const land = (p: number) => fade(p, 0.08, 0.14);
      return {
        cell: i,
        cycles: kind === "twin" && i === 4 ? 2 : 1,
        at: (u) => {
          if (kind === "twin") {
            if (i === 4) {
              const p = frac(u + 0.5);
              return { x: C, y: 16 - 9 * arc(p), o: land(p) };
            }
            const k = i < 4 ? i : i - 1;
            const side = k % 2 ? 1 : -1;
            const p = frac(u + Math.floor(k / 2) / 4 + (side > 0 ? 0.125 : 0));
            return { x: C + side * (0.8 + 6.4 * p), y: 16 - 13.6 * arc(p), o: land(p) };
          }
          if (kind === "arc") {
            const p = frac(u + i / 9);
            return { x: 2 + 14 * p, y: 15.6 - 13 * arc(p), o: land(p) };
          }
          if (kind === "triple") {
            const jet = (i % 3) - 1;
            const p = frac(u + Math.floor(i / 3) / 3 + (i % 3) * 0.11);
            return {
              x: C + jet * (0.6 + 5.6 * p),
              y: 15.8 - (jet === 0 ? 13.4 : 11) * arc(p),
              o: land(p),
            };
          }
          if (kind === "shower") {
            const p = frac(u + i / 9);
            if (p < 0.62) {
              const q = p / 0.62;
              return { x: 3.5 + 11 * q, y: 13 - 10.8 * arc(q) };
            }
            const q = (p - 0.62) / 0.38;
            return { x: 14.5 - 11 * q, y: 13 + 2.6 * arc(q) };
          }
          if (kind === "skipping") {
            const p = frac(u + i / 9);
            const hop = Math.floor(p * 3);
            return {
              x: 1.8 + 14.4 * p,
              y: 15.6 - (11.5 - 3.4 * hop) * arc(frac(p * 3)),
              o: land(p),
            };
          }
          const side = i % 2 ? 1 : -1;
          const p = frac(u + (i * 4) / 9);
          return {
            x: C + side * (2.6 + 2.2 * (i % 3)) * p,
            y: 16 - (13.5 - 2.6 * (i % 3)) * arc(p),
            o: land(p),
          };
        },
      };
    }),
  }),
);

/* -- Rain: dots falling through the box ----------------------------------- */

type RainKind = "shower" | "snow" | "slanted" | "trails" | "meteors";

const COLUMN_ORDER = [4, 0, 7, 2, 5, 8, 1, 6, 3];

const rain = family<RainKind>(
  "rain",
  false,
  [
    ["shower", "shower"],
    ["snow", "snow"],
    ["slanted", "slanted"],
    ["trails", "trails"],
    ["meteors", "meteors"],
  ],
  (kind) => ({
    loopMs: kind === "snow" ? 5600 : 2800,
    samples: 96,
    dots: Array.from({ length: 9 }, (_, i): Dot => {
      const lane = 1.6 + 1.85 * COLUMN_ORDER[i]!;
      const offset = hash(i, 11);
      const streak = i % 3;
      const group = Math.floor(i / 3);
      return {
        cell: i,
        cycles: kind === "shower" ? 1 + (i % 2) : 1,
        at: (u) => {
          if (kind === "trails" || kind === "meteors") {
            const p = frac(u + group * 0.37 - streak * 0.13);
            const drift = kind === "meteors" ? 7 * (p - 0.5) : 0;
            return {
              x: (kind === "meteors" ? 5.5 : 3.6) + group * (kind === "meteors" ? 3.6 : 5.4) + drift,
              y: 1.6 + 14.8 * p,
              o: fade(p) * (1 - 0.3 * streak),
            };
          }
          const p = frac(u + offset);
          let x = lane;
          if (kind === "snow") x += 1.3 * Math.sin(TAU * (2 * u + offset));
          else if (kind === "slanted") x = 3.3 + (lane - 1.6) * 0.75 + 3 * (p - 0.5);
          return { x: Math.min(16.4, Math.max(1.6, x)), y: 1.6 + 14.8 * p, o: fade(p) };
        },
      };
    }),
  }),
);

export const FLOW_FAMILIES: Family[] = [tunnel, drain, fountain, rain];
