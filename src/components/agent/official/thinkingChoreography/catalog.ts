import { CURVE_FAMILIES } from "./curves";
import { FLOW_FAMILIES } from "./flows";
import { GRID_FAMILIES } from "./grid";
import { BOX, type ChoreographyEntry, type Family } from "./kit";
import { ORBIT_FAMILIES } from "./orbits";
import { sampleChoreography, type SampledDot } from "./sample";
import { SOLID_FAMILIES } from "./solids";

export const CHOREOGRAPHY_FAMILIES: readonly Family[] = [
  ...ORBIT_FAMILIES,
  ...SOLID_FAMILIES,
  ...CURVE_FAMILIES,
  ...GRID_FAMILIES,
  ...FLOW_FAMILIES,
];

/**
 * Variants of a chiral family that are their own mirror image after all (a
 * symmetric shape, or a mirror that only shifts the timing). Mirroring these
 * would add a movement the catalog already has.
 */
const SELF_MIRRORED = new Set<string>([
  "atom-wobble",
  "burst-heartbeat",
  "burst-radial",
  "clock-metronome",
  "clock-scissors",
  "fan-butterfly",
  "fan-peacock",
  "fan-ring",
  "fan-wiper",
  "flag-wave-checker-bob",
  "flag-wave-pistons",
  "helix-double",
  "helix-double-barrel",
  "helix-double-coiled",
  "helix-double-tight",
  "helix-triple",
  "helix-triple-barrel",
  "helix-triple-tight",
  "iris-star",
  "iris-valve",
  "jelly-compression",
  "jelly-diagonal-compression",
  "jelly-drum",
  "jelly-jello",
  "jelly-rhombus",
  "jelly-ripple",
  "jelly-saddle",
  "jelly-torsion",
  "jelly-twist",
  "outline-bowtie-gliding",
  "polyhedron-antiprism-tumble",
  "polyhedron-bipyramid-tumble",
  "polyhedron-cube-tumble",
  "polyhedron-jack-tumble",
  "polyhedron-prism-tumble",
  "polyhedron-pyramid-tumble",
  "polyhedron-tri-stack-tumble",
  "polyhedron-twin-tetra-precess",
  "polyhedron-twin-tetra-spin",
  "polyhedron-twin-tetra-tumble",
  "propeller-seesaw",
  "reel-rows",
  "reel-staggered",
  "rubik-alternating",
  "rubik-conveyor",
  "rubik-diagonal-drift",
  "rubik-plus",
  "rubik-rows-then-columns",
  "snake-figure-eight",
  "snake-pretzel",
  "snake-zigzag",
  "sunflower-halves",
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
const sampled = new Map<string, SampledDot[]>();

/** Keyframes for a movement, or null for an id the catalog does not know. */
export function sampledChoreography(id: string): SampledDot[] | null {
  const cached = sampled.get(id);
  if (cached) return cached;

  const entry = byId.get(id);
  if (!entry) return null;

  const dots = sampleChoreography(entry.build());
  if (sampled.size >= CACHE_LIMIT) {
    const oldest = sampled.keys().next().value;
    if (oldest !== undefined) sampled.delete(oldest);
  }
  sampled.set(id, dots);
  return dots;
}
