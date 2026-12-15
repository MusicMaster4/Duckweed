import { useCallback, useEffect, useRef, useState } from "react";

import { gitRemoveWorktree, gitWorktrees, type Worktree } from "../lib/ipc";
import { projectKey } from "../lib/threads";
import type { ProjectInfo } from "../lib/types";
import { AsciiAmbient } from "./AsciiAmbient";

/** An open thread, as far as a worktree needs to know it. */
export interface WorktreeThread {
  id: string;
  title: string;
  /** Folder the thread works in. */
  path: string;
}

interface Props {
  project: ProjectInfo | null;
  threads: readonly WorktreeThread[];
  onShowThread: (id: string) => void;
  /** Start a new thread in an existing checkout. */
  onOpenThread: (path: string) => void;
  /** Ask for a name and create a new worktree with a thread in it. */
  onNewWorktree: () => void;
}

/** Quiet refresh while the tool is open: agents commit and edit on their own. */
const POLL_MS = 15_000;

/** A busy checkout names its first few threads and counts the rest. */
const VISIBLE_THREADS = 4;

export function threadsIn(tree: Worktree, threads: readonly WorktreeThread[]): WorktreeThread[] {
  const key = projectKey(tree.path);
  return threads.filter((thread) => projectKey(thread.path) === key);
}

/** What removing this worktree would cost, in the words of the confirm button. */
export function removalLabel(tree: Worktree): string {
  if (tree.missing) return "Forget worktree";
  const files = tree.changes?.files ?? 0;
  if (files > 0) return `Discard ${files} ${files === 1 ? "file" : "files"} and remove`;
  return "Remove worktree";
}

function changesLabel(tree: Worktree): string {
  if (tree.missing) return "Folder is gone";
  if (!tree.changes) return "Changes unavailable";
  if (tree.changes.files === 0) return "No uncommitted changes";
  return `${tree.changes.files} ${tree.changes.files === 1 ? "file" : "files"} changed`;
}

/**
 * Every checkout of the project's repository, who is working in each one, and
 * the way to get rid of the ones that are finished.
 */
export function WorktreesTool({ project, threads, onShowThread, onOpenThread, onNewWorktree }: Props) {
  const path = project?.is_git ? project.path : null;
  const [trees, setTrees] = useState<Worktree[]>([]);
  const [loading, setLoading] = useState(Boolean(path));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [allThreads, setAllThreads] = useState<ReadonlySet<string>>(new Set());
  // A slow listing for the previous project must not land in this one.
  const generation = useRef(0);

  const refresh = useCallback(
    async (quiet = false) => {
      const token = ++generation.current;
      if (!path) {
        setTrees([]);
        setLoading(false);
        return;
      }
      if (!quiet) setLoading(true);
      try {
        const listed = await gitWorktrees(path);
        if (token !== generation.current) return;
        setTrees(listed);
        if (!quiet) setError(null);
      } catch (reason) {
        if (token !== generation.current) return;
        if (!quiet) {
          setTrees([]);
          setError(String(reason));
        }
      } finally {
        if (token === generation.current && !quiet) setLoading(false);
      }
    },
    [path],
  );

  // A thread opening or closing is the usual sign that a worktree appeared.
  const threadCount = threads.length;
  const loadedFor = useRef<string | null>(null);
  useEffect(() => {
    const first = loadedFor.current !== path;
    loadedFor.current = path;
    // Another project's checkouts must not sit under this project's name.
    if (first) setTrees([]);
    void refresh(!first);
  }, [path, refresh, threadCount]);

  useEffect(() => {
    if (!path) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh(true);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [path, refresh]);

  const remove = useCallback(
    async (tree: Worktree) => {
      if (!path) return;
      setConfirming(null);
      setBusy(tree.path);
      setError(null);
      try {
        const dirty = (tree.changes?.files ?? 0) > 0;
        await gitRemoveWorktree(path, tree.path, dirty || tree.missing);
      } catch (reason) {
        setError(String(reason));
      } finally {
        setBusy(null);
        void refresh(true);
      }
    },
    [path, refresh],
  );

  if (!project) {
    return (
      <div className="tools-empty tools-empty-ambient">
        <AsciiAmbient surfaceId="worktrees-no-project" scene="network" />
        <p>Open a project to see its worktrees.</p>
      </div>
    );
  }

  if (!project.is_git) {
    return (
      <div className="tools-empty tools-empty-ambient">
        <AsciiAmbient surfaceId="worktrees-no-repo" scene="network" />
        <p>{project.name} is not a Git repository, so it has no worktrees.</p>
      </div>
    );
  }

  const here = projectKey(project.path);
  const linked = trees.filter((tree) => !tree.main).length;

  return (
    <section className="tool-pane worktrees-tool" aria-label="Git worktrees">
      <div className="tools-section-head tool-pane-head">
        <div>
          <span className="tools-section-title">
            Worktrees
            {linked > 0 && <em className="ports-count">{linked}</em>}
          </span>
          <span className="tools-section-note">Parallel checkouts of one repository</span>
        </div>
        <div className="tool-pane-actions">
          <button
            type="button"
            className="ports-refresh"
            aria-label="New worktree"
            title="Create a worktree and start a thread in it"
            onClick={onNewWorktree}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 3.5v9M3.5 8h9" />
            </svg>
          </button>
          <button
            type="button"
            className={`ports-refresh ${loading ? "is-busy" : ""}`}
            aria-label="Refresh worktrees"
            title="Refresh worktrees"
            onClick={() => void refresh()}
            disabled={loading}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M13 8a5 5 0 1 1-1.6-3.7" />
              <path d="M13 2.5V5h-2.6" />
            </svg>
          </button>
        </div>
      </div>

      <div className="tool-pane-scroll">
        {error && (
          <div className="ports-error" role="alert">
            <strong>Worktree action failed</strong>
            <span>{error}</span>
          </div>
        )}

        <div className="ports-list">
          {trees.map((tree) => {
            const open = threadsIn(tree, threads);
            const current = projectKey(tree.path) === here;
            const isConfirming = confirming === tree.path;
            const dirty = (tree.changes?.files ?? 0) > 0;
            const showAll = allThreads.has(tree.path) || open.length <= VISIBLE_THREADS + 1;
            const shown = showAll ? open : open.slice(0, VISIBLE_THREADS);
            return (
              <article className={`port-card worktree-card ${current ? "is-current" : ""}`} key={tree.path}>
                <header>
                  <strong className="worktree-name" title={tree.path}>
                    {tree.name}
                  </strong>
                  {tree.main && <em className="worktree-tag">Main</em>}
                  {current && <em className="worktree-tag is-here">Here</em>}
                  {tree.locked && <em className="worktree-tag">Locked</em>}
                  {tree.missing && <em className="worktree-tag is-warn">Missing</em>}
                </header>

                <p className="worktree-branch" title={tree.branch ?? `Detached at ${tree.head}`}>
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <circle cx="4.5" cy="3.5" r="1.5" />
                    <circle cx="4.5" cy="12.5" r="1.5" />
                    <circle cx="11.5" cy="5.5" r="1.5" />
                    <path d="M4.5 5v6M11.5 7c0 2.6-7 1.4-7 4" />
                  </svg>
                  <span>{tree.branch ?? `Detached at ${tree.head}`}</span>
                </p>

                <div className={`worktree-changes ${dirty ? "is-dirty" : ""}`}>
                  <span>{changesLabel(tree)}</span>
                  {dirty && tree.changes && (
                    <b>
                      <i className="is-add">+{tree.changes.insertions}</i>
                      <i className="is-del">-{tree.changes.deletions}</i>
                    </b>
                  )}
                </div>

                {open.length > 0 && (
                  <ul className="worktree-threads" aria-label="Open threads">
                    {shown.map((thread) => (
                      <li key={thread.id}>
                        <button type="button" title={`Go to ${thread.title}`} onClick={() => onShowThread(thread.id)}>
                          {thread.title}
                        </button>
                      </li>
                    ))}
                    {!showAll && (
                      <li>
                        <button
                          type="button"
                          className="worktree-more"
                          onClick={() => setAllThreads((all) => new Set(all).add(tree.path))}
                        >
                          {open.length - shown.length} more
                        </button>
                      </li>
                    )}
                  </ul>
                )}

                <div className="port-actions">
                  {!tree.missing && (
                    <button type="button" disabled={busy !== null} onClick={() => onOpenThread(tree.path)}>
                      New thread
                    </button>
                  )}
                  {tree.main ? null : !isConfirming ? (
                    <button
                      type="button"
                      className="port-quiet"
                      disabled={busy !== null || open.length > 0}
                      title={
                        open.length > 0
                          ? `Close ${open.length === 1 ? "its thread" : `its ${open.length} threads`} first`
                          : "Delete this folder. The branch is kept."
                      }
                      onClick={() => setConfirming(tree.path)}
                    >
                      {busy === tree.path ? "Removing..." : "Remove"}
                    </button>
                  ) : (
                    <>
                      <button type="button" className="port-quiet" onClick={() => setConfirming(null)}>
                        Cancel
                      </button>
                      <button type="button" className="port-danger" onClick={() => void remove(tree)}>
                        {removalLabel(tree)}
                      </button>
                    </>
                  )}
                </div>
                {isConfirming && (
                  <p className="worktree-warning" role="status">
                    {dirty
                      ? "Uncommitted work in this folder is deleted for good."
                      : "The folder is deleted."}
                    {tree.branch ? ` The branch ${tree.branch} and its commits are kept.` : " Commits are kept."}
                  </p>
                )}
              </article>
            );
          })}
        </div>

        {!loading && trees.length > 0 && linked === 0 && (
          <p className="ports-network-note">
            A worktree gives a thread its own folder and branch, so two agents can edit the same
            repository without touching each other's files.
          </p>
        )}
      </div>
    </section>
  );
}
