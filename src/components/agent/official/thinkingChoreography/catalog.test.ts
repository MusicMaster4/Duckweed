import { describe, expect, test } from "bun:test";

import {
  CHOREOGRAPHIES,
  CHOREOGRAPHY_FAMILIES,
  sampledChoreography,
} from "./catalog";
import { BOX, type Choreography, DOT, G, gridOff } from "./kit";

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
    expect(CHOREOGRAPHY_FAMILIES.length).toBeGreaterThanOrEqual(15);
  });

  /**
   * The indicator is nine separate dots in motion. Each of these is a way a
   * movement stops reading like that, and each one has shipped before:
   *
   * - clumped: dots overlap so much on average that they read as one shape;
   * - collapsed: at some moment most of them pile onto a few spots;
   * - tight: the whole figure shrinks into a ball in the middle of the box;
   * - still: more than one dot never goes anywhere (a hub may stand still);
   * - idle: for long stretches almost nothing is moving.
   */
  test("every movement reads as separate dots in motion", () => {
    const times = 240;
    /** Centres closer than this overlap enough to read as one blob. */
    const link = DOT * 0.7;
    /** Slower than this (px per second) a dot looks parked. */
    const crawling = 1.5;
    const failures: string[] = [];

    for (const [id, choreography] of built) {
      const seconds = choreography.loopMs / 1000;
      const dt = seconds / times;
      const travelled = choreography.dots.map(() => 0);
      const previous: ({ x: number; y: number } | null)[] = choreography.dots.map(() => null);
      let separation = 0;
      let collapsed = 0;
      let extentMin = Infinity;
      let movingSum = 0;
      let activeSteps = 0;

      for (let step = 0; step <= times; step += 1) {
        const poses = choreography.dots.map((dot) =>
          dot.at(frac(frac((step / times) * (dot.cycles ?? 1)))),
        );
        const visible = poses.filter((pose) => (pose.o ?? 1) > 0.15);

        if (step < times) {
          // Single-linkage clusters: dots chained by overlap count as one.
          const parent = visible.map((_, index) => index);
          const find = (index: number): number =>
            parent[index] === index ? index : (parent[index] = find(parent[index]!));
          let extent = 0;
          for (let a = 0; a < visible.length; a += 1) {
            for (let b = a + 1; b < visible.length; b += 1) {
              const distance = Math.hypot(
                visible[a]!.x - visible[b]!.x,
                visible[a]!.y - visible[b]!.y,
              );
              if (distance < link) parent[find(a)] = find(b);
              if (distance > extent) extent = distance;
            }
          }
          const distinct = new Set(visible.map((_, index) => find(index))).size;
          const ratio = visible.length ? distinct / visible.length : 1;
          separation += ratio;
          if (visible.length >= 5) {
            if (ratio <= 0.5) collapsed += 1;
            extentMin = Math.min(extentMin, extent);
          }
        }

        let moving = 0;
        poses.forEach((pose, index) => {
          const last = previous[index];
          const shown = (pose.o ?? 1) > 0.15;
          if (last && shown) {
            const distance = Math.hypot(pose.x - last.x, pose.y - last.y);
            travelled[index]! += distance;
            if (distance / dt > crawling) moving += 1;
          }
          previous[index] = shown ? { x: pose.x, y: pose.y } : null;
        });
        if (step > 0) {
          movingSum += moving;
          if (moving >= 2) activeSteps += 1;
        }
      }

      const reasons = [
        separation / times < 0.84 && "clumped",
        collapsed / times > 0.045 && "collapsed",
        extentMin < 6.9 && "tight",
        travelled.filter((distance) => distance / seconds < 0.8).length > 1 && "still",
        (movingSum / times < 2.4 || activeSteps / times < 0.58) && "idle",
      ].filter(Boolean);
      if (reasons.length > 0) failures.push(`${id}: ${reasons.join(", ")}`);
    }

    expect(failures).toEqual([]);
  });

  /**
   * The indicator is the 3 by 3 matrix being handled, not nine dots drawing
   * something else: clocks, waveforms and atoms were all tried and all read as
   * foreign. So a movement either keeps every dot at its own cell, or brings
   * the whole matrix back at least once a loop. In between, the figure stays
   * close to a square lattice, turned and spaced however it likes.
   */
  test("every movement starts from the matrix and stays with it", () => {
    const times = 96;
    /** A dot this far from its cell is still clearly that cell's dot. */
    const leash = G / 2;
    const cells = [0, 1, 2, 3, 4, 5, 6, 7, 8];

    /** The matrix at every quarter-turn-wide angle and at a range of spacings. */
    const lattices = Array.from({ length: 12 }, (_, step) => (step / 12) * (Math.PI / 2)).flatMap(
      (angle) =>
        [3.4, 4, G, 5.2, 5.8].map((spacing) =>
          cells.map((cell) => {
            const [x, y] = gridOff(cell, spacing);
            return [
              x * Math.cos(angle) - y * Math.sin(angle),
              x * Math.sin(angle) + y * Math.cos(angle),
            ] as const;
          }),
        ),
    );
    const matrix = cells.map((cell) => gridOff(cell));

    /** Mean distance from each lattice point to the dot nearest to it. */
    const distanceTo = (
      lattice: readonly (readonly [number, number])[],
      dots: readonly (readonly [number, number])[],
    ) => {
      let sum = 0;
      for (const [x, y] of lattice) {
        let nearest = Infinity;
        for (const [dx, dy] of dots) {
          nearest = Math.min(nearest, (dx - x) ** 2 + (dy - y) ** 2);
        }
        sum += Math.sqrt(nearest);
      }
      return sum / lattice.length;
    };

    const failures: string[] = [];
    for (const [id, choreography] of built) {
      let strayed = 0;
      let closest = Infinity;
      let mean = 0;

      for (let step = 0; step < times; step += 1) {
        const dots: (readonly [number, number])[] = [];
        for (const dot of choreography.dots) {
          const pose = dot.at(frac((step / times) * (dot.cycles ?? 1)));
          const [hx, hy] = matrix[dot.cell]!;
          const x = pose.x - BOX / 2;
          const y = pose.y - BOX / 2;
          strayed = Math.max(strayed, Math.hypot(x - hx, y - hy));
          if ((pose.o ?? 1) > 0.15) dots.push([x, y]);
        }
        closest = Math.min(closest, distanceTo(matrix, dots));
        mean += Math.min(...lattices.map((lattice) => distanceTo(lattice, dots))) / times;
      }

      if (strayed > leash && closest > 0.05) failures.push(`${id}: never returns to the matrix`);
      if (mean > 1.75) failures.push(`${id}: strays ${mean.toFixed(2)}px from a square lattice`);
    }

    expect(failures).toEqual([]);
  });

  /**
   * Nine dots can fall into a swastika: a hub and four arms, every arm bent the
   * same way. It happens whenever the corners turn a little against the edges,
   * and one such movement did ship. No movement may pass through it, not even
   * for an instant and not even roughly drawn.
   *
   * The eight outer dots, taken in order round the hub, split into two sets of
   * four. The figure is there when each set is close to a square and the two
   * sit at uneven angles: 45 degrees apart is the matrix, 0 is a plain plus,
   * and anything between is four bent arms.
   */
  test("no movement ever draws a swastika", () => {
    const times = 480;
    /** How far, in px, dots may sit off a perfect square and still suggest one. */
    const tolerance = 1.2;
    const failures: string[] = [];

    /** Angle and roughness of the square made by every other outer dot. */
    const squareOf = (outer: readonly (readonly [number, number])[], first: number) => {
      const turnedBack = [0, 1, 2, 3].map((quarter) => {
        let [x, y] = outer[first + 2 * quarter]!;
        for (let turn = 0; turn < quarter; turn += 1) [x, y] = [y, -x];
        return [x, y] as const;
      });
      const mx = turnedBack.reduce((sum, [x]) => sum + x, 0) / 4;
      const my = turnedBack.reduce((sum, [, y]) => sum + y, 0) / 4;
      const spread = turnedBack.reduce((sum, [x, y]) => sum + (x - mx) ** 2 + (y - my) ** 2, 0);
      return { roughness: Math.sqrt(spread / 4), angle: (Math.atan2(my, mx) * 180) / Math.PI };
    };

    const drawsIt = (dots: readonly (readonly [number, number])[]): boolean => {
      if (dots.length !== 9) return false;
      const [hub, ...rest] = [...dots].sort((a, b) => Math.hypot(...a) - Math.hypot(...b));
      if (Math.hypot(...hub!) > 1.6) return false;
      const outer = rest
        .map(([x, y]) => [x - hub![0], y - hub![1]] as const)
        .sort((a, b) => Math.atan2(a[1], a[0]) - Math.atan2(b[1], b[0]));
      const even = squareOf(outer, 0);
      const odd = squareOf(outer, 1);
      if (even.roughness > tolerance || odd.roughness > tolerance) return false;
      const apart = Math.abs(even.angle - odd.angle) % 90;
      const gap = Math.min(apart, 90 - apart);
      return gap > 6 && gap < 36;
    };

    // The check has to know the figure when it sees it, and the matrix when not.
    const figure = (gap: number) => [
      [0, 0] as const,
      ...[0, 90, 180, 270].flatMap((arm) =>
        ([[4.6, arm], [6.5, arm + gap]] as const).map(([reach, degrees]) => {
          const angle = (degrees * Math.PI) / 180;
          return [reach * Math.cos(angle), reach * Math.sin(angle)] as const;
        }),
      ),
    ];
    expect([20, 30, -25].map((gap) => drawsIt(figure(gap)))).toEqual([true, true, true]);
    expect([45, 0].map((gap) => drawsIt(figure(gap)))).toEqual([false, false]);

    for (const [id, choreography] of built) {
      for (let step = 0; step < times; step += 1) {
        const dots = choreography.dots
          .map((dot) => dot.at(frac((step / times) * (dot.cycles ?? 1))))
          .filter((pose) => (pose.o ?? 1) > 0.15)
          .map((pose) => [pose.x - BOX / 2, pose.y - BOX / 2] as const);
        if (drawsIt(dots)) {
          failures.push(`${id} at ${(step / times).toFixed(3)}`);
          break;
        }
      }
    }

    expect(failures).toEqual([]);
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
          if ((pose.o ?? 1) <= HIDDEN) continue;
          const reach = DOT / 2 - 0.05;
          if (
            !Number.isFinite(pose.x + pose.y) ||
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
      const { dots, ink } = sampledChoreography(entry.id)!;
      expect(dots).toHaveLength(9);
      expect(ink).toBeGreaterThan(0);
      for (const dot of dots) {
        const first = dot.frames[0]!;
        const last = dot.frames[dot.frames.length - 1]!;
        expect(first.offset).toBe(0);
        expect(last.offset).toBe(1);
        expect([last.x, last.y, last.opacity]).toEqual([
          first.x,
          first.y,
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
