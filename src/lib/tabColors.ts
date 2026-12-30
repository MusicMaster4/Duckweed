/**
 * Tab accent swatches — Default (none) plus a spread of hues that sit
 * comfortably next to Duckweed's green house colour on a near-black chrome.
 */

export interface TabColor {
  id: string;
  label: string;
  /** Saturated fill used for the swatch and the tab tint. */
  hex: string;
}

// Ordered by hue. Ids are persisted, so keep them stable. The count must not
// be a multiple of 7, the stride used to space automatic assignments.
export const TAB_COLORS: readonly TabColor[] = [
  { id: "olive", label: "Olive", hex: "#96ae36" },
  { id: "sage", label: "Sage", hex: "#849654" },
  { id: "lime", label: "Lime", hex: "#b4e05a" },
  { id: "moss", label: "Moss", hex: "#7be05a" },
  { id: "fern", label: "Fern", hex: "#489630" },
  { id: "emerald", label: "Emerald", hex: "#3cbc42" },
  { id: "willow", label: "Willow", hex: "#8ac08a" },
  { id: "mint", label: "Mint", hex: "#5ae0a0" },
  { id: "jade", label: "Jade", hex: "#48ae84" },
  { id: "spruce", label: "Spruce", hex: "#309672" },
  { id: "seafoam", label: "Seafoam", hex: "#9ce4d2" },
  { id: "teal", label: "Teal", hex: "#45cec4" },
  { id: "cyan", label: "Cyan", hex: "#3dd6e8" },
  { id: "lagoon", label: "Lagoon", hex: "#30909c" },
  { id: "lake", label: "Lake", hex: "#48aec0" },
  { id: "cobalt", label: "Cobalt", hex: "#3690d2" },
  { id: "powder", label: "Powder", hex: "#90c6fc" },
  { id: "sky", label: "Sky", hex: "#5fa8f5" },
  { id: "azure", label: "Azure", hex: "#4a78f0" },
  { id: "indigo", label: "Indigo", hex: "#7b8cf0" },
  { id: "slate", label: "Slate", hex: "#7278c6" },
  { id: "lavender", label: "Lavender", hex: "#aea8de" },
  { id: "lilac", label: "Lilac", hex: "#d2c6fc" },
  { id: "plum", label: "Plum", hex: "#9b6cf0" },
  { id: "heather", label: "Heather", hex: "#a28ac6" },
  { id: "violet", label: "Violet", hex: "#c98bf0" },
  { id: "amethyst", label: "Amethyst", hex: "#cc66f0" },
  { id: "orchid", label: "Orchid", hex: "#ba48cc" },
  { id: "mauve", label: "Mauve", hex: "#9c729c" },
  { id: "petal", label: "Petal", hex: "#fca8fc" },
  { id: "fuchsia", label: "Fuchsia", hex: "#f27cf0" },
  { id: "mulberry", label: "Mulberry", hex: "#ba5aa2" },
  { id: "magenta", label: "Magenta", hex: "#e05ab8" },
  { id: "pink", label: "Pink", hex: "#f08bc8" },
  { id: "raspberry", label: "Raspberry", hex: "#d83684" },
  { id: "blush", label: "Blush", hex: "#c68a9c" },
  { id: "cerise", label: "Cerise", hex: "#f4568f" },
  { id: "salmon", label: "Salmon", hex: "#ea9ca2" },
  { id: "rose", label: "Rose", hex: "#f2686f" },
  { id: "crimson", label: "Crimson", hex: "#e04550" },
  { id: "peach", label: "Peach", hex: "#fcbab4" },
  { id: "clay", label: "Clay", hex: "#ba6c66" },
  { id: "coral", label: "Coral", hex: "#f08a60" },
  { id: "orange", label: "Orange", hex: "#f07838" },
  { id: "apricot", label: "Apricot", hex: "#f0a242" },
  { id: "bronze", label: "Bronze", hex: "#a27830" },
  { id: "ochre", label: "Ochre", hex: "#c69636" },
  { id: "sand", label: "Sand", hex: "#c4b08a" },
  { id: "amber", label: "Amber", hex: "#f0c052" },
  { id: "gold", label: "Gold", hex: "#e0d05a" },
] as const;

const byId = new Map(TAB_COLORS.map((c) => [c.id, c]));

export function tabColorHex(id: string | null | undefined): string | null {
  if (!id) return null;
  return byId.get(id)?.hex ?? null;
}
