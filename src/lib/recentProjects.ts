import { projectKey } from "./threads";

/** Keep the newest spelling of a path and match the sidebar's project identity. */
export function uniqueProjectPaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    if (typeof path !== "string" || !path.trim()) continue;
    const key = projectKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(path);
  }
  return result;
}

export { uniqueProjectPaths as recentProjectPaths };

export function projectLabels(path: string) {
  const clean = path.replace(/[\\/]+$/, "");
  const separator = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (separator < 0) return { name: path, parent: "" };
  const root = separator === 0 || /^[A-Za-z]:$/.test(clean.slice(0, separator));
  return {
    name: clean.slice(separator + 1),
    parent: clean.slice(0, root ? separator + 1 : separator),
  };
}
