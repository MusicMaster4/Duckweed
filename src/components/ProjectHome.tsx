import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { flushSync } from "react-dom";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { agentMarkdownTarget } from "../lib/agentMarkdownLinks";
import type { ProjectCatalog } from "../lib/projectCatalog";
import { ProjectGlyph } from "./ProjectEditor";
import { projectLabels } from "../lib/recentProjects";
import { TAB_COLORS, tabColorHex } from "../lib/tabColors";
import { projectKey } from "../lib/threads";
import { ProjectActions, type ProjectControls } from "./ProjectActions";
import { ProjectPreview, folderProblem } from "./ProjectPreview";
import { ThreadIcon } from "./ThreadIcon";
import "./ProjectHome.css";

interface Props {
  catalog: ProjectCatalog;
  projects: ProjectControls;
  paths: string[];
  colors: Record<string, string>;
  onOpen: (path: string) => void;
  onOpenTerminal: (path: string) => void;
  agentLabel?: string;
  onBrowse: () => void;
  onQuickTerminal: () => void;
  error: string | null;
  busy: boolean;
}

const PAGE_SIZE = 150;

function FolderArt({ unavailable = false, icon }: { unavailable?: boolean; icon?: string }) {
  return (
    <svg className="project-folder-art" viewBox="0 0 68 56" fill="currentColor" aria-hidden="true">
      <path fillOpacity=".57" d="M3 11a5 5 0 0 1 5-5h15q2 0 4 2l4 4h29a5 5 0 0 1 5 5v29a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5z" />
      <g className="project-folder-paper">
        <rect x="8" y="16" width="52" height="29" rx="3" fill="#e6ebe7" />
        <path d="M14 21h16m-16 4h31" stroke="#53635b" strokeWidth="1.5" strokeOpacity=".65" strokeLinecap="round" />
      </g>
      <g className="project-folder-front">
        <path d="M3 25a4 4 0 0 1 4-4h21q2 0 3-1l4-3q1-1 3-1h23a4 4 0 0 1 4 4v26a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5z" />
        {icon && icon !== "folder" && !unavailable ?
          <g transform="translate(20 20) scale(1.7)" color="#101511" opacity=".68"><ProjectGlyph icon={icon} /></g> :
        <path d={unavailable ? "M12 39h13" : "m12 35 4 4-4 4m7 0h6"} fill="none" stroke="#0f120f" strokeOpacity=".55" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />}
      </g>
    </svg>
  );
}

export function ProjectHome({
  catalog, projects, paths, colors, onOpen, onOpenTerminal, agentLabel, onBrowse, onQuickTerminal, error, busy,
}: Props) {
  const home = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [preview, setPreview] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [dropError, setDropError] = useState("");
  const visible = useMemo(() => catalog.search(query), [catalog.search, query]);
  const sharedParent = useMemo(() => {
    if (paths.length < 2) return false;
    const parent = projectLabels(paths[0]).parent;
    return paths.every(path => projectLabels(path).parent === parent);
  }, [paths]);
  const open = useRef<Props["onOpenTerminal"] | null>(onOpenTerminal);
  open.current = busy || preview ? null : onOpenTerminal;

  useEffect(() => () => catalog.setQuery(""), [catalog.setQuery]);

  function updateQuery(value: string) {
    setQuery(value);
    catalog.setQuery(value);
    setLimit(PAGE_SIZE);
    if (grid.current) grid.current.scrollTop = 0;
  }

  function colorFor(key: string) {
    return tabColorHex(colors[key]) ?? TAB_COLORS[hashPath(key) % TAB_COLORS.length].hex;
  }

  // Tauri delivers absolute paths for the entire window, including unrelated
  // tools and dialogs. Accept only drops that actually land on this page.
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (disposed) return;
      if (!open.current || payload.type === "leave") {
        setDragging(false);
        return;
      }
      const { x, y } = payload.position.toLogical(window.devicePixelRatio);
      const inside = !!home.current?.contains(document.elementFromPoint(x, y));
      setDragging(inside && payload.type !== "drop");
      if (inside && payload.type === "drop" && payload.paths[0]) {
        setDropError("");
        open.current(payload.paths[0]);
      }
    }).then(stop => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {
      if (!disposed) setDropError("Drag and drop is unavailable. Use Open folder instead.");
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      setPreview(visible[index]);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !grid.current) return;
    const columns = getComputedStyle(grid.current).gridTemplateColumns.split(" ").length;
    let next: number;
    switch (event.key) {
      case "ArrowUp": next = index - columns; break;
      case "ArrowDown": next = index + columns; break;
      case "ArrowLeft": next = index - 1; break;
      case "ArrowRight": next = index + 1; break;
      case "Home": next = 0; break;
      case "End": next = visible.length - 1; break;
      case "Escape": next = -1; break;
      default: return;
    }
    event.preventDefault();
    if (next < 0) search.current?.focus();
    else if (next < visible.length) {
      // End and arrow keys can land beyond the batch currently in the DOM.
      if (next >= limit) flushSync(() => setLimit(next + PAGE_SIZE));
      grid.current.children[next]?.querySelector<HTMLButtonElement>(".project-open")?.focus();
    }
  }

  const actions = (
    <div className="project-home-actions">
      <button type="button" className="project-home-browse" data-tour="open-project" disabled={busy} onClick={() => {
        setDropError("");
        onBrowse();
      }}>
        <ThreadIcon name="addFolder" />Open folder
      </button>
      <button type="button" className="project-home-browse" disabled={busy}
        title="Start a shell in Duckweed's experiments folder" onClick={() => {
          setDropError("");
          onQuickTerminal();
        }}>
        <ThreadIcon name="terminal" />Open terminal
      </button>
    </div>
  );
  const notice = error || dropError;

  return (
    <section className="project-home" ref={home} aria-label="Projects" aria-busy={busy}
      onDragOver={event => {
        event.preventDefault();
        if (open.current && !("__TAURI_INTERNALS__" in window)) setDragging(true);
      }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
      }}
      onDrop={event => {
        event.preventDefault();
        setDragging(false);
        if (!open.current || "__TAURI_INTERNALS__" in window) return;
        const file = event.dataTransfer.files[0] as (File & { path?: string }) | undefined;
        const url = event.dataTransfer.getData("text/uri-list").split(/\r?\n/).find(line => line.startsWith("file:"));
        const target = agentMarkdownTarget(file?.path || url || "");
        if (target?.kind === "file") {
          setDropError("");
          onOpenTerminal(target.path);
        } else setDropError("This browser hid the folder path. Use Open folder instead.");
      }}
    >
      {paths.length === 0 ? (
        <div className="project-home-empty">
          <FolderArt />
          <h2>Open your first project</h2>
          <p>Drop a folder here to start a terminal.</p>
          {actions}
          {notice && <p role="alert">{notice}</p>}
        </div>
      ) : (
        <>
          <div className="project-home-toolbar">
            <div className="project-home-search">
              <ThreadIcon name="search" />
              <input ref={search} autoFocus aria-label="Search projects" autoComplete="off" spellCheck={false}
                placeholder="Find a project by name or description" value={query}
                title="Find a project by name or description, or drop a folder here."
                onChange={event => updateQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return;
                  if (event.key === "Escape") updateQuery("");
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    grid.current?.querySelector("button")?.focus();
                  }
                  if (event.key === "Enter" && visible.length && !busy && !event.repeat) onOpen(visible[0]);
                }} />
              {query && <button type="button" aria-label="Clear search" onClick={() => {
                updateQuery("");
                search.current?.focus();
              }}><ThreadIcon name="close" /></button>}
            </div>
            {actions}
          </div>
          {notice && <p role="alert">{notice}</p>}
          <div className="project-home-grid" ref={grid} role="group" aria-label="Recent folders"
            onScroll={({ currentTarget }) => {
              if (limit < visible.length && currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 500) {
                setLimit(limit + PAGE_SIZE);
              }
            }}>
            {visible.slice(0, limit).map((path, index) => {
              const key = projectKey(path);
              const { parent } = projectLabels(path);
              const name = projects.appearance.name(path);
              const entry = catalog.entries.get(key);
              const problem = folderProblem(entry);
              const hint = (problem ? problem + " Click to retry. " : "") +
                (agentLabel ? "Start " + agentLabel + ". Right-click for a terminal or preview." : "Right-click to preview.");
              return (
                <div className={"project-tile" + (problem ? " is-unavailable" : "")} key={key}
                  data-status={entry?.status} style={{ "--folder-color": colorFor(key) } as CSSProperties}
                  onContextMenu={event => {
                    event.preventDefault();
                    if (busy) return;
                    event.currentTarget.querySelector<HTMLButtonElement>(".project-open")?.focus({ preventScroll: true });
                    setPreview(path);
                  }}>
                  <button className="project-open" type="button" title={path + "\n" + hint} disabled={busy}
                    aria-label={"Open " + (agentLabel ?? "a terminal") + " in " + path}
                    aria-description={hint} aria-keyshortcuts="Shift+F10"
                    onKeyDown={event => navigate(event, index)}
                    onClick={() => onOpen(path)}>
                    <FolderArt icon={projects.appearance.saved.get(key)?.icon} unavailable={!!problem} />
                    <strong>{name}</strong>
                    {entry?.status === "missing" && <span className="project-deleted">Deleted</span>}
                    {!sharedParent && <span dir="rtl"><bdi dir="ltr">{parent}</bdi></span>}
                  </button>
                  <ProjectActions path={path} controls={projects} />
                </div>
              );
            })}
            {!visible.length && <p role="status">{query.trim() ? "No matching projects" : "No recent projects. Search to find deleted folders."}</p>}
          </div>
        </>
      )}
      {dragging && !busy && !preview && <div className="project-home-drop"><FolderArt />Drop to open a terminal</div>}
      {preview && <ProjectPreview path={preview} color={colorFor(projectKey(preview))} catalog={catalog}
        name={projects.appearance.name(preview)} onEdit={() => projects.appearance.edit(preview)}
        onClose={() => setPreview(null)} onOpen={onOpenTerminal}>
        <FolderArt icon={projects.appearance.saved.get(projectKey(preview))?.icon} unavailable={!!folderProblem(catalog.entries.get(projectKey(preview)))} />
      </ProjectPreview>}
    </section>
  );
}

// Older saved workspaces predate project colors. Keep their folders stable
// while the user filters and reorders the list.
function hashPath(key: string) {
  let hash = 0;
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash;
}
