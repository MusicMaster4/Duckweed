import { describe, expect, test } from "bun:test";

import {
  CHOREOGRAPHIES,
  CHOREOGRAPHY_FAMILIES,
  sampledChoreography,
} from "./catalog";
import { BOX, type Choreography, DOT } from "./kit";

const frac = (value: number) => value - Math.floor(value);
/** Below this a dot is as good as invisible, so it may wrap or sit anywhere. */
const HIDDEN = 0.06;
const built = new Map<string, Choreography>(
  CHOREOGRAPHIES.map((entry) => [entry.id, entry.build()]),
);

describe("thinking choreographies", () => {
  test("the catalog covers every authored thinking pattern", () => {
    // 713 authored lighting patterns each need a movement of their own.
    expect(CHOREOGRAPHIES.length).toBeGreaterThanOrEqual(713);
    expect(new Set(CHOREOGRAPHIES.map((entry) => entry.id)).size).toBe(
      CHOREOGRAPHIES.length,
    );
    expect(CHOREOGRAPHY_FAMILIES.length).toBeGreaterThanOrEqual(50);
  });

  test("neighbours in the catalog come from different families", () => {
    for (let index = 1; index < 200; index += 1) {
      expect(CHOREOGRAPHIES[index]!.family).not.toBe(CHOREOGRAPHIES[index - 1]!.family);
    }
  });

  test("every movement drives nine dots, one per matrix cell", () => {
    for (const [id, choreography] of built) {
      const cells = choreography.dots.map((dot) => dot.cell).sort((a, b) => a - b);
      expect({ id, cells }).toEqual({ id, cells: [0, 1, 2, 3, 4, 5, 6, 7, 8] });
      expect(choreography.loopMs).toBeGreaterThan(0);
      for (const dot of choreography.dots) {
        const cycles = dot.cycles ?? 1;
        expect(Number.isInteger(cycles) && cycles >= 1).toBe(true);
      }
    }
  });

  /**
   * The indicator sits in an 18px box beside a line of text. A visible dot
   * that leaves the box would overlap the label next to it.
   */
  test("every visible dot stays inside the box", () => {
    const escapes: string[] = [];

    for (const [id, choreography] of built) {
      for (const dot of choreography.dots) {
        for (let step = 0; step < 300; step += 1) {
          const pose = dot.at(step / 300);
          const scale = pose.s ?? 1;
          if ((pose.o ?? 1) <= HIDDEN) continue;
          const reach = (DOT / 2) * Math.max(1, scale) - 0.05;
          if (
            !Number.isFinite(pose.x + pose.y + scale) ||
            pose.x < reach ||
            pose.x > BOX - reach ||
            pose.y < reach ||
            pose.y > BOX - reach
          ) {
            escapes.push(id);
            break;
          }
        }
      }
    }

    expect([...new Set(escapes)]).toEqual([]);
  });

  /**
   * Scale is a depth cue, never a way to draw a bigger dot: nothing may grow
   * past 1.2 times the shared dot size.
   */
  test("no dot grows past the depth-cue ceiling", () => {
    const oversized: string[] = [];

    for (const [id, choreography] of built) {
      for (const dot of choreography.dots) {
        for (let step = 0; step < 120; step += 1) {
          const scale = dot.at(step / 120).s ?? 1;
          if (scale > 1.2 || scale < 0) oversized.push(id);
        }
      }
    }

    expect([...new Set(oversized)]).toEqual([]);
  });

  /**
   * A loop must close, and a dot may only jump while it is hidden. A break is
   * told apart from fast motion by halving the step: real motion shrinks with
   * it, a break does not.
   */
  test("every movement loops without a visible jump", () => {
    const broken: string[] = [];
    const steps = 400;

    for (const [id, choreography] of built) {
      for (const dot of choreography.dots) {
        let previousU = 0;
        let previous = dot.at(0);
        for (let step = 1; step <= steps; step += 1) {
          const u = step / steps;
          const pose = dot.at(step === steps ? 0 : u);
          const visible = Math.min(pose.o ?? 1, previous.o ?? 1) > HIDDEN;
          const jump = Math.hypot(pose.x - previous.x, pose.y - previous.y);
          const fadeJump = Math.abs((pose.o ?? 1) - (previous.o ?? 1));

          if ((visible && jump > 0.3) || fadeJump > 0.16) {
            let low = previousU;
            let high = u;
            for (let pass = 0; pass < 7; pass += 1) {
              const middle = (low + high) / 2;
              const a = dot.at(low);
              const m = dot.at(middle);
              const b = dot.at(high >= 1 ? 0 : high);
              const first =
                Math.hypot(m.x - a.x, m.y - a.y) + Math.abs((m.o ?? 1) - (a.o ?? 1)) * 4;
              const second =
                Math.hypot(b.x - m.x, b.y - m.y) + Math.abs((b.o ?? 1) - (m.o ?? 1)) * 4;
              if (first > second) high = middle;
              else low = middle;
            }
            const a = dot.at(low);
            const b = dot.at(high >= 1 ? 0 : high);
            if (
              (visible && Math.hypot(b.x - a.x, b.y - a.y) > 0.12) ||
              Math.abs((b.o ?? 1) - (a.o ?? 1)) > 0.08
            ) {
              broken.push(id);
              break;
            }
          }
          previous = pose;
          previousU = u;
        }
      }
    }

    expect([...new Set(broken)]).toEqual([]);
  });

  /**
   * Two entries that only differ by a quarter-turn or by where the loop starts
   * are the same movement: the pattern pool already turns every movement, and
   * the timeline already starts it anywhere. Mirror images are checked the
   * same way, which is what keeps a symmetric movement from being listed twice.
   */
  test("no two entries are the same movement", () => {
    const times = 60;
    const turns = 4;
    // Two rolling hashes per dot trace; products stay below 2^53.
    const modulus = 67108859;
    const bases = [1000003, 8191] as const;
    const signatures = new Map<string, string>();
    const twins: string[] = [];

    for (const [id, choreography] of built) {
      const traces = choreography.dots.map((dot) =>
        Array.from({ length: times }, (_, step) => {
          const pose = dot.at(frac((step / times) * (dot.cycles ?? 1)));
          return (pose.o ?? 1) <= HIDDEN + 0.02
            ? null
            : ([pose.x - BOX / 2, pose.y - BOX / 2] as const);
        }),
      );

      let canonical = "";
      for (let turn = 0; turn < turns; turn += 1) {
        // hashes[shift][dot]: the dot's trace read from `shift` onward.
        const hashes: string[][] = Array.from({ length: times }, () => []);
        for (const trace of traces) {
          const codes = trace.map((point) => {
            if (!point) return 1;
            let [x, y] = point;
            for (let quarter = 0; quarter < turn; quarter += 1) [x, y] = [-y, x];
            return 2 + (Math.round(x * 2) + 40) * 100 + (Math.round(y * 2) + 40);
          });
          const rolling = bases.map((base) => {
            let top = 1;
            for (let power = 1; power < times; power += 1) top = (top * base) % modulus;
            let hash = 0;
            for (let step = 0; step < times; step += 1) {
              hash = (hash * base + codes[step]!) % modulus;
            }
            const perShift: number[] = [];
            for (let shift = 0; shift < times; shift += 1) {
              perShift.push(hash);
              const leaving = (codes[shift]! * top) % modulus;
              hash = (((hash - leaving + modulus) % modulus) * base + codes[shift]!) % modulus;
            }
            return perShift;
          });
          for (let shift = 0; shift < times; shift += 1) {
            hashes[shift]!.push(`${rolling[0]![shift]}.${rolling[1]![shift]}`);
          }
        }
        for (const perDot of hashes) {
          const candidate = [...perDot].sort().join("|");
          if (canonical === "" || candidate < canonical) canonical = candidate;
        }
      }

      const twin = signatures.get(canonical);
      if (twin) twins.push(`${id} = ${twin}`);
      else signatures.set(canonical, id);
    }

    expect(twins).toEqual([]);
  });

  test("sampling yields closed, ordered keyframes", () => {
    for (const entry of CHOREOGRAPHIES.slice(0, 120)) {
      const dots = sampledChoreography(entry.id)!;
      expect(dots).toHaveLength(9);
      for (const dot of dots) {
        const first = dot.frames[0]!;
        const last = dot.frames[dot.frames.length - 1]!;
        expect(first.offset).toBe(0);
        expect(last.offset).toBe(1);
        expect([last.x, last.y, last.scale, last.opacity]).toEqual([
          first.x,
          first.y,
          first.scale,
          first.opacity,
        ]);
        expect(dot.durationMs).toBeGreaterThan(0);
        for (let index = 1; index < dot.frames.length; index += 1) {
          expect(dot.frames[index]!.offset).toBeGreaterThan(dot.frames[index - 1]!.offset);
        }
      }
    }
  });

  test("an unknown movement samples to nothing", () => {
    expect(sampledChoreography("no-such-movement")).toBeNull();
  });
});
