import { describe, expect, test } from "bun:test";

import { CHOREOGRAPHIES } from "./thinkingChoreography/catalog";
import { inkOf, sampleChoreography } from "./thinkingChoreography/sample";
import {
  levelledVisibility,
  MOTION_MEAN,
  pulseLight,
  VISIBILITY_TARGET,
} from "./thinkingPulseLight";
import { THINKING_PULSE_PATTERNS } from "./thinkingPulsePatterns";

/** Area under a CSS timing function: the mean of its output over one run. */
function easingMean(timing: string): number {
  const name = timing.trim();
  if (name === "linear") return 0.5;
  // steps(n, jump-none) spreads its levels evenly from 0 to 1.
  if (name.startsWith("steps")) return 0.5;

  const named: Record<string, [number, number, number, number]> = {
    ease: [0.25, 0.1, 0.25, 1],
    "ease-in": [0.42, 0, 1, 1],
    "ease-out": [0, 0, 0.58, 1],
    "ease-in-out": [0.42, 0, 0.58, 1],
  };
  const [x1, y1, x2, y2] =
    named[name] ??
    (name
      .match(/cubic-bezier\(([^)]*)\)/)![1]!
      .split(",")
      .map(Number) as [number, number, number, number]);
  const bezier = (t: number, a: number, b: number) =>
    3 * (1 - t) ** 2 * t * a + 3 * (1 - t) * t * t * b + t ** 3;

  let area = 0;
  const steps = 4000;
  for (let step = 0; step < steps; step += 1) {
    const a = step / steps;
    const b = (step + 1) / steps;
    area += ((bezier(a, y1, y2) + bezier(b, y1, y2)) / 2) * (bezier(b, x1, x2) - bezier(a, x1, x2));
  }
  return area;
}

/** Mean opacity of every light envelope, read straight from the stylesheet. */
async function envelopeMeans(): Promise<Map<string, number>> {
  const css = (await Bun.file(`${import.meta.dir}/OfficialExperiences.css`).text()).replace(
    /\r\n/g,
    "\n",
  );
  const means = new Map<string, number>();
  const rules = css.matchAll(
    /\[data-motion="([a-z]+)"\] > span > span \{\s*animation-name: agent-activity-[a-z]+;\s*animation-timing-function: ([^;]+);/g,
  );

  for (const [, motion, timing] of rules) {
    const block = css.match(
      new RegExp(`@keyframes agent-activity-${motion} \\{([\\s\\S]*?)\\n\\}`),
    )![1]!;
    const stops: [number, number][] = [];
    for (const [, selector, body] of block.matchAll(/([\d.%,\s]+)\{([^}]*)\}/g)) {
      const opacity = Number(body!.match(/opacity:\s*([\d.]+)/)![1]);
      for (const part of selector!.split(",")) stops.push([parseFloat(part) / 100, opacity]);
    }
    stops.sort((a, b) => a[0] - b[0]);

    // The timing function applies between each pair of keyframes.
    const eased = easingMean(timing!);
    let mean = 0;
    for (let index = 0; index + 1 < stops.length; index += 1) {
      const [fromAt, from] = stops[index]!;
      const [toAt, to] = stops[index + 1]!;
      mean += (toAt - fromAt) * (from + (to - from) * eased);
    }
    means.set(motion!, mean);
  }

  return means;
}

const inkById = new Map(
  CHOREOGRAPHIES.map((entry) => [entry.id, inkOf(sampleChoreography(entry.build()))]),
);

describe("thinking pulse light", () => {
  /**
   * The table is what levelling runs on. If a keyframe is edited and the
   * table is not, that envelope's indicators silently go brighter or dimmer
   * than the rest.
   */
  test("the envelope means match the stylesheet", async () => {
    const measured = await envelopeMeans();

    expect([...measured.keys()].sort()).toEqual(Object.keys(MOTION_MEAN).sort());
    for (const [motion, mean] of measured) {
      const listed = MOTION_MEAN[motion as keyof typeof MOTION_MEAN];
      expect({ motion, drift: Math.abs(mean - listed) < 0.002 }).toEqual({
        motion,
        drift: true,
      });
    }
  });

  /**
   * Levelling can only add a body under a dot, never dim it. An envelope much
   * brighter than the target could not be brought down to it.
   */
  test("no envelope is brighter than the target allows", () => {
    for (const [motion, mean] of Object.entries(MOTION_MEAN)) {
      expect({ motion, ok: mean <= VISIBILITY_TARGET + 0.03 }).toEqual({ motion, ok: true });
    }
  });

  /**
   * A movement with too little ink would need a body so strong that the
   * flashes on top of it stop showing. Every movement keeps well above the
   * target, so there is always room left for the light to play.
   */
  test("every movement draws enough ink to level", () => {
    const faint = [...inkById].filter(([, ink]) => ink < 0.76).map(([id]) => id);
    expect(faint).toEqual([]);
  });

  test("every indicator levels to the same mean visibility", () => {
    const off: string[] = [];

    for (const pattern of THINKING_PULSE_PATTERNS) {
      const ink = inkById.get(pattern.choreography)!;
      const visibility = levelledVisibility(pattern.motion, ink);
      if (visibility < VISIBILITY_TARGET - 0.005 || visibility > VISIBILITY_TARGET + 0.035) {
        off.push(`${pattern.id}: ${visibility.toFixed(3)}`);
      }
      const { body, rest } = pulseLight(pattern.motion, ink);
      expect(body).toBeGreaterThanOrEqual(0);
      // Room for the flashes: the body never fills the dot completely.
      expect(body).toBeLessThanOrEqual(0.9);
      expect(rest).toBe(MOTION_MEAN[pattern.motion]);
    }

    expect(off).toEqual([]);
  });
});
