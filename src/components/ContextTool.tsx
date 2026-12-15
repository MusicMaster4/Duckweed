import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { joinPath } from "../lib/agents/localSkills";
import { readFile, writeFile } from "../lib/ipc";
import {
  discoverProjectContext,
  type ContextScope,
  type ProjectContext,
} from "../lib/projectContext";
import type { ProjectInfo } from "../lib/types";
import { AsciiAmbient } from "./AsciiAmbient";

interface Props {
  project: ProjectInfo | null;
  /** Open a file in the built-in editor. */
  onOpenFile: (path: string) => void;
}

const STARTER = "# Project instructions\n\n";

function ScopeTag({ scope }: { scope: ContextScope }) {
  return <em className={`context-scope is-${scope}`}>{scope === "project" ? "Project" : "User"}</em>;
}

function Card({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <article className="tool-card context-card">
      <header>
        <span className="tool-card-title">{title}</span>
        {count > 0 && <em className="ports-count">{count}</em>}
      </header>
      {children}
    </article>
  );
}

/**
 * What the agents in this project are told and given before the first prompt:
 * instruction files, local skills and MCP servers, from every provider.
 */
export function ContextTool({ project, onOpenFile }: Props) {
  const path = project?.path ?? null;
  const [context, setContext] = useState<ProjectContext | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const [error, setError] = useState<string | null>(null);
  // A slow scan of the previous project must not land in this one.
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const token = ++generation.current;
    if (!path) {
      setContext(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const found = await discoverProjectContext(path);
      if (token !== generation.current) return;
      setContext(found);
      setError(null);
    } catch (reason) {
      if (token !== generation.current) return;
      setError(String(reason));
    } finally {
      if (token === generation.current) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    setContext(null);
    void refresh();
  }, [refresh]);

  const createInstructions = useCallback(async () => {
    if (!path) return;
    const target = joinPath(path, "AGENTS.md");
    try {
      // Never overwrite a file that appeared since the last scan.
      const exists = await readFile(target).then(
        () => true,
        () => false,
      );
      if (!exists) await writeFile(target, STARTER);
      await refresh();
      onOpenFile(target);
    } catch (reason) {
      setError(String(reason));
    }
  }, [onOpenFile, path, refresh]);

  if (!project) {
    return (
      <div className="tools-empty tools-empty-ambient">
        <AsciiAmbient surfaceId="context-no-project" scene="network" />
        <p>Open a project to see what its agents are given.</p>
      </div>
    );
  }

  const hasProjectInstructions = context?.instructions.some((file) => file.scope === "project") ?? false;

  return (
    <section className="tool-pane context-tool" aria-label="Agent context">
      <div className="tools-section-head tool-pane-head">
        <div>
          <span className="tools-section-title">Context</span>
          <span className="tools-section-note">What agents read before they answer</span>
        </div>
        <button
          type="button"
          className={`ports-refresh ${loading ? "is-busy" : ""}`}
          aria-label="Rescan context"
          title="Rescan context"
          onClick={() => void refresh()}
          disabled={loading}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M13 8a5 5 0 1 1-1.6-3.7" />
            <path d="M13 2.5V5h-2.6" />
          </svg>
        </button>
      </div>

      <div className="tool-pane-scroll">
        {error && (
          <div className="ports-error" role="alert">
            <strong>Context could not be read</strong>
            <span>{error}</span>
          </div>
        )}

        {!context && loading && <p className="tool-card-note">Reading configuration...</p>}

        {context && (
          <>
            <Card title="Instructions" count={context.instructions.length}>
              {context.instructions.length > 0 && (
                <ul className="context-rows">
                  {context.instructions.map((file) => (
                    <li key={file.path}>
                      <button type="button" title={`Open ${file.path}`} onClick={() => onOpenFile(file.path)}>
                        <span className="context-row-head">
                          <strong>{file.label}</strong>
                          <ScopeTag scope={file.scope} />
                        </span>
                        <span className="context-row-note">
                          {file.readers} · {file.lines} {file.lines === 1 ? "line" : "lines"}
                          {file.imports.length > 0 && ` · imports ${file.imports.join(", ")}`}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {!hasProjectInstructions && (
                <div className="context-blank">
                  <p className="tool-card-note">
                    This project has no instruction file, so agents start without its conventions.
                  </p>
                  <button type="button" className="tools-btn" onClick={() => void createInstructions()}>
                    Create AGENTS.md
                  </button>
                </div>
              )}
            </Card>

            <Card title="Skills" count={context.skills.length}>
              {context.skills.length > 0 ? (
                <ul className="context-rows">
                  {context.skills.map((skill) => (
                    <li key={skill.path}>
                      <button type="button" title={`Open ${skill.path}`} onClick={() => onOpenFile(skill.path)}>
                        <span className="context-row-head">
                          <strong>{skill.name}</strong>
                          <em className={`context-scope is-${skill.scope}`}>{skill.source}</em>
                        </span>
                        {skill.description && (
                          <span className="context-row-note is-clamped">{skill.description}</span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="tool-card-note">No local skills. Add one under .agents/skills to share it across agents.</p>
              )}
            </Card>

            <Card title="MCP servers" count={context.servers.length}>
              {context.servers.length > 0 ? (
                <ul className="context-rows">
                  {context.servers.map((server) => (
                    <li key={`${server.path}:${server.scope}:${server.name}`}>
                      <button type="button" title={`Open ${server.path}`} onClick={() => onOpenFile(server.path)}>
                        <span className="context-row-head">
                          <strong>{server.name}</strong>
                          <ScopeTag scope={server.scope} />
                        </span>
                        <span className="context-row-note">
                          {server.agent} · {server.transport === "http" ? "Remote" : "Runs"} {server.target}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="tool-card-note">No MCP servers are configured for this project or this user.</p>
              )}
            </Card>

            <p className="ports-network-note">
              Each provider reads its own files. Something listed for one agent may not reach the
              others.
            </p>
          </>
        )}
      </div>
    </section>
  );
}
