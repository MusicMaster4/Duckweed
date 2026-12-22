import { BOX, type ChoreographyEntry, type Family } from "./kit";
import { inkOf, sampleChoreography, type SampledDot } from "./sample";
import { TRADE_FAMILIES } from "./trades";
import { TURN_FAMILIES } from "./turns";
import { WAVE_FAMILIES } from "./waves";

export const CHOREOGRAPHY_FAMILIES: readonly Family[] = [
  ...TURN_FAMILIES,
  ...TRADE_FAMILIES,
  ...WAVE_FAMILIES,
];

/**
 * Variants of a chiral family that are their own mirror image after all (a
 * symmetric shape, or a mirror that only shifts the timing). Mirroring these
 * would add a movement the catalog already has.
 */
const SELF_MIRRORED = new Set<string>([
  "blocks-a-b-c-clack",
  "blocks-a-b-c-d-clack",
  "blocks-a-b-c-d-glide",
  "blocks-a-b-c-d-spring",
  "blocks-a-b-c-glide",
  "blocks-a-b-c-spring",
  "blocks-a-bx-c-clack",
  "blocks-a-bx-c-glide",
  "blocks-a-bx-c-spring",
  "blocks-a-c-b-d-clack",
  "blocks-a-c-b-d-glide",
  "blocks-a-c-b-d-spring",
  "knead-checker-knock",
  "knead-checker-pluck",
  "knead-checker-press",
  "knead-checker-swing",
  "knead-columns-knock",
  "knead-columns-pluck",
  "knead-columns-press",
  "knead-columns-swing",
  "knead-inward-knock",
  "knead-inward-pluck",
  "knead-inward-press",
  "knead-inward-swing",
  "knead-outward-knock",
  "knead-outward-pluck",
  "knead-outward-press",
  "knead-outward-swing",
  "lift-checker-knock",
  "lift-checker-pluck",
  "lift-checker-press",
  "lift-checker-swing",
  "lift-columns-swing",
  "lift-inward-knock",
  "lift-inward-pluck",
  "lift-inward-press",
  "lift-inward-swing",
  "lift-outward-knock",
  "lift-outward-pluck",
  "lift-outward-press",
  "lift-outward-swing",
  "lift-rows-knock",
  "lift-rows-pluck",
  "lift-rows-press",
  "lift-rows-swing",
  "push-checker-knock",
  "push-checker-pluck",
  "push-checker-press",
  "push-checker-swing",
  "push-columns-knock",
  "push-columns-pluck",
  "push-columns-press",
  "push-columns-swing",
  "push-diagonal-knock",
  "push-diagonal-pluck",
  "push-diagonal-press",
  "push-diagonal-swing",
  "push-inward-knock",
  "push-inward-pluck",
  "push-inward-press",
  "push-inward-swing",
  "push-outward-knock",
  "push-outward-pluck",
  "push-outward-press",
  "push-outward-swing",
  "reel-dominoes-waltz",
  "reel-rows-waltz",
  "reel-staggered-waltz",
  "slant-checker-knock",
  "slant-checker-pluck",
  "slant-checker-press",
  "slant-checker-swing",
  "slant-columns-swing",
  "slant-inward-knock",
  "slant-inward-pluck",
  "slant-inward-press",
  "slant-inward-swing",
  "slant-outward-knock",
  "slant-outward-pluck",
  "slant-outward-press",
  "slant-outward-swing",
  "slant-rows-swing",
  "slide-alternating-clack",
  "slide-alternating-glide",
  "slide-alternating-spring",
  "slide-brick-clack",
  "slide-brick-glide",
  "slide-brick-spring",
  "slide-contrary-clack",
  "slide-contrary-glide",
  "slide-contrary-spring",
  "slide-conveyor-clack",
  "slide-conveyor-glide",
  "slide-conveyor-spring",
  "slide-diagonal-clack",
  "slide-diagonal-glide",
  "slide-diagonal-spring",
  "slide-rows-then-columns-clack",
  "slide-rows-then-columns-glide",
  "slide-rows-then-columns-spring",
  "slide-stagger-clack",
  "slide-stagger-glide",
  "slide-stagger-spring",
  "stir-checker-eight",
  "stir-inward-eight",
  "stir-outward-eight",
]);

function mirrored(entry: ChoreographyEntry): ChoreographyEntry {
  return {
    id: `${entry.id}-mirrored`,
    family: entry.family,
    build: () => {
      const choreography = entry.build();
      return {
        ...choreography,
        dots: choreography.dots.map((dot) => ({
          ...dot,
          // The mirrored dot starts from the mirrored cell, so it keeps its own.
          cell: dot.cell + 2 * (1 - (dot.cell % 3)),
          at: (u: number) => {
            const pose = dot.at(u);
            return { ...pose, x: BOX - pose.x };
          },
        })),
      };
    },
  };
}

/** Deal one entry from each list in turn, so neighbours come from different families. */
function interleave(lists: ReadonlyArray<readonly ChoreographyEntry[]>): ChoreographyEntry[] {
  const dealt: ChoreographyEntry[] = [];
  const longest = Math.max(...lists.map((list) => list.length));
  for (let round = 0; round < longest; round += 1) {
    for (const list of lists) {
      const entry = list[round];
      if (entry) dealt.push(entry);
    }
  }
  return dealt;
}

/**
 * Every authored movement, then the mirror image of each one whose handedness
 * shows. Both halves are dealt family by family.
 */
export const CHOREOGRAPHIES: readonly ChoreographyEntry[] = [
  ...interleave(CHOREOGRAPHY_FAMILIES.map((family) => family.entries)),
  ...interleave(
    CHOREOGRAPHY_FAMILIES.filter((family) => family.chiral).map((family) =>
      family.entries.filter((entry) => !SELF_MIRRORED.has(entry.id)).map(mirrored),
    ),
  ),
];

const byId = new Map(CHOREOGRAPHIES.map((entry) => [entry.id, entry]));

/** Sampling is cheap but not free; keep the few movements on screen warm. */
const CACHE_LIMIT = 24;
export interface SampledChoreography {
  dots: SampledDot[];
  /** How much the movement shows on its own, 0 to 1. See inkOf. */
  ink: number;
}

const sampled = new Map<string, SampledChoreography>();

/** Keyframes for a movement, or null for an id the catalog does not know. */
export function sampledChoreography(id: string): SampledChoreography | null {
  const cached = sampled.get(id);
  if (cached) return cached;

  const entry = byId.get(id);
  if (!entry) return null;

  const dots = sampleChoreography(entry.build());
  const result = { dots, ink: inkOf(dots) };
  if (sampled.size >= CACHE_LIMIT) {
    const oldest = sampled.keys().next().value;
    if (oldest !== undefined) sampled.delete(oldest);
  }
  sampled.set(id, result);
  return result;
}
