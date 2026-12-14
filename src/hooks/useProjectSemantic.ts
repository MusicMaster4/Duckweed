import { invoke } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProjectEntry } from "../lib/projectCatalog";
import { createSemanticSession, isEmbedded, projectScores, semanticQuery } from "../lib/projectSemantic";

const noScores: ReadonlyMap<string, number> = new Map();
const embed = (texts: string[]) => invoke<number[][]>("project_embed", { texts });

export function useProjectSemantic(
  entries: ReadonlyMap<string, ProjectEntry>, query: string, enabled: boolean, keyVersion: number,
  save: (key: string, entry: ProjectEntry) => void,
): ReadonlyMap<string, number> {
  const session = useRef<ReturnType<typeof createSemanticSession>>();
  const text = semanticQuery(query);
  const searchable = useMemo(() => {
    if (enabled) for (const entry of entries.values()) if (isEmbedded(entry)) return true;
    return false;
  }, [entries, enabled]);
  const request = useMemo(() => ({ text, searchable }), [text, searchable, keyVersion, save]);
  const [answer, setAnswer] = useState<{ request: typeof request; vector: Float32Array }>();

  useLayoutEffect(() => {
    if (!enabled) return;
    const current = createSemanticSession(embed, save);
    session.current = current;
    return () => {
      current.stop();
      session.current = undefined;
    };
  }, [enabled, keyVersion, save]);

  useLayoutEffect(() => {
    session.current?.update(entries);
  }, [entries, enabled, keyVersion, save]);

  useEffect(() => {
    const current = session.current;
    if (!current || !request.text || !request.searchable) return;
    let active = true;
    const timeout = setTimeout(async () => {
      const vector = await current.query(request.text);
      if (active && vector) setAnswer({ request, vector });
    }, 400);
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [request]);

  return useMemo(() => answer?.request === request
    ? projectScores(entries, answer.vector)
    : noScores, [entries, answer, request]);
}
