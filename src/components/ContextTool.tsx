import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { joinPath } from "../lib/agents/localSkills";
import { writeClipboardText } from "../lib/clipboard";
import { createFileIfMissing } from "../lib/ipc";
import {
  discoverProjectContext,
  filterProjectContext,
  instructionImportPath,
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
const SCOPES = { all: "All", project: "Project", user: "User" } as const;

function Card({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <article className="tool-card context-card">
      <button type="button" className="context-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="m6 3.5 4.5 4.5L6 12.5" />
        </svg>
        {title}
        <em className="ports-count">{count}</em>
      </button>
      {open && children}
    </article>
  );
}

function ContextRow({
  path, name, scope, source, note, imports, onOpenFile,
}: {
  path: string;
  name: string;
  scope: ContextScope;
  source?: string;
  note: string;
  imports?: string[];
  onOpenFile: Props["onOpenFile"];
}) {
  const [status, setStatus] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!status) return;
    const timeout = window.setTimeout(() => setStatus(null), 1800);
    return () => window.clearTimeout(timeout);
  }, [status]);

  const copy = async () => {
    const ok = await writeClipboardText(path).catch(() => false);
    setStatus(ok ? "copied" : "failed");
  };
  return (
    <li>
      <div className="context-row">
        <button type="button" className="context-open" title={`Open ${path}`} onClick={() => onOpenFile(path)}>
          <span className="context-row-head">
            <strong>{name}</strong>
            <em className={`context-scope is-${scope}`}>{source ?? SCOPES[scope]}</em>
          </span>
          {note && <span className={`context-row-note${source ? " is-clamped" : ""}`}>{note}</span>}
        </button>
        <button
          type="button"
          className={`context-copy${status ? ` is-${status}` : ""}`}
          title={status === "copied" ? "Copied" : "Copy file path"}
          aria-label={status === "copied" ? "Path copied" : `Copy file path for ${name}`}
          onClick={() => void copy()}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            {status === "copied" ? <path d="m3 8 3 3 7-7" /> : (
              <>
                <rect x="6" y="6" width="7.5" height="7.5" rx="1.5" />
                <path d="M10 6V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v4.5A1.5 1.5 0 0 0 4 10h2" />
              </>
            )}
          </svg>
        </button>
      </div>
      {status === "failed" && <span className="context-copy-error" role="alert">Could not copy the path.</span>}
      {imports?.map((reference) => {
        const target = instructionImportPath(path, reference);
        return (
          <div key={reference} className="context-import">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3 2v6q0 2 2 2h8m-3-3 3 3-3 3" />
            </svg>
            {target ? (
              <button type="button" title={`Open ${target}`} onClick={() => onOpenFile(target)}>
                @{reference}
              </button>
            ) : <span>@{reference}</span>}
          </div>
        );
      })}
    </li>
  );
}

/** Keep in-flight scans, selections and filters bound to the current project. */
export function ContextTool({ project, onOpenFile }: Props) {
  if (!project) {
    return (
      <div className="tools-empty tools-empty-ambient">
        <AsciiAmbient surfaceId="context-no-project" scene="network" />
        <p>Open a project to see what its agents are given.</p>
      </div>
    );
  }
  return <ContextIndex key={project.path} project={project} onOpenFile={onOpenFile} />;
}

function ContextIndex({ project, onOpenFile }: { project: ProjectInfo; onOpenFile: Props["onOpenFile"] }) {
  const { path } = project;
  const [context, setContext] = useState<ProjectContext | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState<keyof typeof SCOPES>("all");
  const [query, setQuery] = useState("");
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const token = ++generation.current;
    setLoading(true);
    try {
      const found = await discoverProjectContext(path);
      if (token !== generation.current) return;
      setContext(found);
      setError(null);
    } catch (reason) {
      if (token === generation.current) setError(String(reason));
    } finally {
      if (token === generation.current) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    void refresh();
    return () => {
      generation.current++;
    };
  }, [refresh]);

  const createInstructions = async () => {
    const target = joinPath(path, "AGENTS.md");
    const token = generation.current;
    setLoading(true);
    try {
      await createFileIfMissing(target, STARTER);
      if (token !== generation.current) return;
      onOpenFile(target);
      void refresh();
    } catch (reason) {
      if (token !== generation.current) return;
      setError(String(reason));
      setLoading(false);
    }
  };

  const results = context && filterProjectContext(context, scope, query);
  const filtering = Boolean(query.trim()) || scope !== "all";
  const showCreate =
    scope !== "user" &&
    !query.trim() &&
    !context?.instructions.some((file) => file.scope === "project");
  const empty = results && !results.instructions.length && !results.skills.length && !results.servers.length;

  return (
    <section className="tool-pane context-tool" aria-label="Agent context">
      <div className="tools-section-head tool-pane-head">
        <div>
          <span className="tools-section-title">Context</span>
          <span className="tools-section-note" title={path}>
            {context ? project.name : "What agents read before they answer"}
          </span>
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
      {context && (
        <div className="tool-filters">
          <input
            type="search"
            value={query}
            aria-label="Search context by name, description or provider"
            placeholder="Search context"
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.stopPropagation();
                setQuery("");
              }
            }}
          />
          <div role="group" aria-label="Context scope">
            {(Object.keys(SCOPES) as (keyof typeof SCOPES)[]).map((value) => (
              <button type="button" key={value} aria-pressed={scope === value} onClick={() => setScope(value)}>
                {SCOPES[value]}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* A new filter returns to the top and reveals matches even in folded groups. */}
      <div className="tool-pane-scroll" key={`${scope}:${query.trim()}`} aria-busy={loading}>
        {error && (
          <div className="ports-error" role="alert">
            <strong>Could not update context</strong>
            <span>{error}</span>
          </div>
        )}
        {!context && loading && <p className="tool-card-note">Reading configuration...</p>}
        {empty && filtering && !showCreate && (
          <div className="context-blank">
            <p className="tool-card-note" role="status">No matching context.</p>
            <button type="button" className="tools-btn" onClick={() => { setQuery(""); setScope("all"); }}>
              Clear filters
            </button>
          </div>
        )}
        {results && (
          <>
            {(results.instructions.length > 0 || showCreate) && (
              <Card title="Instructions" count={results.instructions.length}>
                {results.instructions.length > 0 && (
                  <ul className="context-rows">
                    {results.instructions.map((file) => (
                      <ContextRow
                        key={file.path}
                        path={file.path}
                        name={file.label}
                        scope={file.scope}
                        imports={file.imports}
                        onOpenFile={onOpenFile}
                        note={`${file.readers} · ${file.lines} ${file.lines === 1 ? "line" : "lines"}`}
                      />
                    ))}
                  </ul>
                )}
                {showCreate && (
                  <div className="context-blank">
                    <p className="tool-card-note">Add instructions for this project.</p>
                    <button
                      type="button"
                      className="tools-btn"
                      disabled={loading}
                      onClick={() => void createInstructions()}
                    >
                      Create AGENTS.md
                    </button>
                  </div>
                )}
              </Card>
            )}
            {(results.skills.length > 0 || !filtering) && (
              <Card title="Skills" count={results.skills.length}>
                {results.skills.length > 0 ? (
                  <ul className="context-rows">
                    {results.skills.map((skill) => (
                      <ContextRow key={skill.path} {...skill} note={skill.description} onOpenFile={onOpenFile} />
                    ))}
                  </ul>
                ) : (
                  <p className="tool-card-note">Add a skill under .agents/skills to share it across agents.</p>
                )}
              </Card>
            )}
            {(results.servers.length > 0 || !filtering) && (
              <Card title="MCP servers" count={results.servers.length}>
                {results.servers.length > 0 ? (
                  <ul className="context-rows">
                    {results.servers.map((server) => (
                      <ContextRow key={`${server.path}:${server.scope}:${server.name}`}
                        {...server} onOpenFile={onOpenFile}
                        note={`${server.agent} · ${server.transport === "http" ? "Remote" : "Runs"} ${server.target}`}
                      />
                    ))}
                  </ul>
                ) : (
                  <p className="tool-card-note">No MCP servers configured.</p>
                )}
              </Card>
            )}
          </>
        )}
      </div>
    </section>
  );
}
