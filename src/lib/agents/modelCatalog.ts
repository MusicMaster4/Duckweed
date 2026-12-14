/**
 * Protocol identifiers are opaque. Some agents send a list of strings,
 * others attach descriptions or flags. Preserve the provider's spelling and
 * order so future levels can be sent back unchanged by either picker.
 */
export function effortLevels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const levels = new Set<string>();
  for (const entry of raw) {
    const row = entry && typeof entry === "object" ? entry as Record<string, unknown> : null;
    if (row?.disabled === true || row?.hidden === true) continue;
    const token = row ? row.value ?? row.reasoningEffort ?? row.id ?? row.level : entry;
    if (typeof token !== "string") continue;
    const value = token.trim();
    if (value && !/[\r\n\0]/.test(value)) levels.add(value);
  }
  return [...levels];
}

/** Prefer an exact wire ID. Accept case-insensitive slash input when unambiguous. */
export function matchEffort(levels: readonly string[], input: string): string | undefined {
  if (levels.includes(input)) return input;
  const matches = levels.filter(level => level.toLowerCase() === input.toLowerCase());
  return matches.length === 1 ? matches[0] : undefined;
}
