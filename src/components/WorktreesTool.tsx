import { useEffect, useRef, useState } from "react";

import { gitRemoveWorktree, gitWorktrees, revealFolder, type Worktree } from "../lib/ipc";
import { writeClipboardText } from "../lib/clipboard";
import { createRefreshQueue } from "../lib/refreshQueue";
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
  onReviewChanges?: (tree: Worktree) => void;
}

/** Quiet refresh while the tool is open: agents commit and edit on their own. */
const POLL_MS = 15_000;

/** A busy checkout names its first few threads and counts the rest. */
const VISIBLE_THREADS = 4;

export function threadsIn(tree: Worktree, threads: readonly WorktreeThread[]): WorktreeThread[] {
  const key = projectKey(tree.path);
  const separator = /^(?:[A-Za-z]:|\\\\)/.test(key) ? "\\" : "/";
  return threads.filter((thread) => {
    const path = projectKey(thread.path);
    return path === key || path.startsWith(key + separator);
  });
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
  if (tree.changes.files === 0) return "Clean working tree";
  return `${tree.changes.files} ${tree.changes.files === 1 ? "file" : "files"} changed`;
}

export function worktreeRows(trees: readonly Worktree[], threads: readonly WorktreeThread[], path: string, query: string) {
  const here = projectKey(path);
  const search = query.trim().toLowerCase();
  return trees.map((tree) => ({
    tree, current: projectKey(tree.path) === here, open: threadsIn(tree, threads),
  })).filter(({ tree, open }) =>
    !search || [tree.path, tree.branch, tree.head, ...open.map(thread => thread.title)]
      .some(value => value?.toLowerCase().includes(search)),
  ).sort((a, b) => Number(b.current) - Number(a.current));
}

export function removalBlock(tree: Worktree, open: readonly WorktreeThread[]): string | null {
  if (tree.main) return "The main checkout cannot be removed.";
  if (tree.locked) return "Unlock this worktree in Git first.";
  if (open.length) return `Close ${open.length === 1 ? "its thread" : `its ${open.length} threads`} first.`;
  if (!tree.missing && !tree.changes) return "Refresh to check for uncommitted changes first.";
  return null;
}

export function WorktreesTool(props: Props) {
  const { project } = props;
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

  // Switching projects resets the filter, confirmations and pending reads together.
  return <CheckoutList key={project.path} {...props} path={project.path} />;
}

function CheckoutList({ path, threads, onShowThread, onOpenThread, onNewWorktree, onReviewChanges }: Props & { path: string }) {
  const [trees, setTrees] = useState<Worktree[]>([]);
  const [loading, setLoading] = useState(true);
  const [scanError, setScanError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [allThreads, setAllThreads] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const queue = useRef<ReturnType<typeof createRefreshQueue<Worktree[]>> | null>(null);

  useEffect(() => {
    const reader = createRefreshQueue(() => gitWorktrees(path), (listed) => {
      setTrees(listed);
      setScanError(null);
      setLoading(false);
    }, reason => {
      setConfirming(null);
      setScanError(String(reason));
      setLoading(false);
    });
    queue.current = reader;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") reader.refresh();
    }, POLL_MS);
    return () => {
      window.clearInterval(timer);
      reader.stop();
      queue.current = null;
    };
  }, [path]);

  // Opening or closing a thread often creates a new checkout.
  useEffect(() => queue.current?.refresh(), [path, threads.length]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function remove(tree: Worktree) {
    if (busy || scanError || removalBlock(tree, threadsIn(tree, threads))) return;
    setConfirming(null);
    setBusy(tree.path);
    setError(null);
    try {
      const dirty = (tree.changes?.files ?? 0) > 0;
      // Git can forget a missing folder without force. Never discard new work
      // if it reappears between the scan and confirmation.
      await gitRemoveWorktree(path, tree.path, dirty && !tree.missing);
      setTrees(previous => previous.filter(item => item.path !== tree.path));
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(null);
      queue.current?.invalidate();
    }
  }

  async function copy(value: string) {
    setError(null);
    try {
      if (!await writeClipboardText(value)) throw new Error("Could not copy to the clipboard.");
      setCopied(value);
    } catch (reason) {
      setError(String(reason));
    }
  }

  const rows = worktreeRows(trees, threads, path, query);
  const main = trees.find(tree => tree.main);
  const linked = trees.filter(tree => !tree.main).length;
  const dirtyCount = trees.filter(tree => tree.changes?.files).length;

  return (
    <section className="tool-pane worktrees-tool" aria-label="Git worktrees">
      <div className="tools-section-head tool-pane-head">
        <div>
          <span className="tools-section-title">
            Worktrees
            {trees.length > 0 && <em className="ports-count">{trees.length}</em>}
          </span>
          <span className="tools-section-note">
            {linked ? `${linked} linked · ${dirtyCount} changed` : "Parallel checkouts of one repository"}
          </span>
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
            onClick={() => { setLoading(true); setError(null); queue.current?.refresh(); }}
            disabled={loading}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M13 8a5 5 0 1 1-1.6-3.7" />
              <path d="M13 2.5V5h-2.6" />
            </svg>
          </button>
        </div>
      </div>

      {(linked > 0 || query) && (
        <div className="tool-filters">
          <input
            type="search"
            aria-label="Filter by branch, path, commit or thread"
            placeholder="Find branch or thread"
            value={query}
            onChange={event => { setQuery(event.target.value); setConfirming(null); }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.stopPropagation();
                setQuery("");
                setConfirming(null);
              }
            }}
          />
        </div>
      )}
      <div className="tool-pane-scroll">
        {(error || scanError) && (
          <div className="ports-error" role="alert">
            <strong>{error ? "Worktree action failed" : "Could not refresh worktrees"}</strong>
            <span>{error || scanError}</span>
          </div>
        )}
        {!loading && !rows.length && query && (
          <p className="worktree-no-match" role="status">
            No matching worktrees. <button type="button" onClick={() => setQuery("")}>Clear filter</button>
          </p>
        )}
        <div className="ports-list">
          {rows.map(({ tree, current, open }) => {
            const blocked = removalBlock(tree, open);
            const isConfirming = confirming === tree.path && !blocked && !scanError;
            const dirty = (tree.changes?.files ?? 0) > 0;
            const showAll = !!query.trim() || allThreads.has(tree.path) || open.length <= VISIBLE_THREADS + 1;
            const shown = showAll ? open : open.slice(0, VISIBLE_THREADS);
            const ref = tree.branch || tree.head;
            return (
              <article className={`port-card worktree-card ${current ? "is-current" : ""}`} key={tree.path}>
                <header>
                  <strong className="worktree-name" title={tree.path}>{tree.name}</strong>
                  {tree.main && <em className="worktree-tag">Main</em>}
                  {current && <em className="worktree-tag is-here">Current</em>}
                  {tree.locked && <em className="worktree-tag">Locked</em>}
                  {tree.missing && <em className="worktree-tag is-warn">Missing</em>}
                </header>
                <button
                  className="worktree-branch"
                  type="button"
                  title={`Copy ${tree.branch ? "branch" : "commit"} ${ref}`}
                  onClick={() => void copy(ref)}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <circle cx="4.5" cy="3.5" r="1.5" />
                    <circle cx="4.5" cy="12.5" r="1.5" />
                    <circle cx="11.5" cy="5.5" r="1.5" />
                    <path d="M4.5 5v6M11.5 7c0 2.6-7 1.4-7 4" />
                  </svg>
                  <span>{tree.branch ?? `Detached at ${tree.head}`}</span>
                  {copied === ref ? <small role="status">Copied</small> :
                    tree.branch && !/^0+$/.test(tree.head) && <small>{tree.head}</small>}
                </button>
                {tree.distance && main && (
                  <p className="worktree-distance" title={`Compared with the main checkout at ${main.path}`}>
                    {tree.distance.ahead || tree.distance.behind
                      ? `${tree.distance.ahead} ahead · ${tree.distance.behind} behind ${main.branch || main.head}`
                      : `Same commit as ${main.branch || main.head}`}
                  </p>
                )}
                <WorktreeChanges tree={tree} onReviewChanges={onReviewChanges} />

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
                  {!tree.missing && !isConfirming && (
                    <>
                      <button type="button" disabled={busy !== null} onClick={() => onOpenThread(tree.path)}>
                        New thread
                      </button>
                      <button
                        type="button" className="worktree-icon" title={`Show folder ${tree.path}`}
                        aria-label={`Show ${tree.name} in file manager`}
                        onClick={() => {
                          setError(null);
                          void revealFolder(tree.path).catch(reason => setError(String(reason)));
                        }}
                      >
                        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 4a1 1 0 0 1 1-1h4l1.5 2h5.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1Z" /></svg>
                      </button>
                      <button
                        type="button" className="worktree-icon" title={`Copy path to ${tree.path}`}
                        aria-label={copied === tree.path ? "Copied" : `Copy path to ${tree.name}`}
                        onClick={() => void copy(tree.path)}
                      >
                        <svg viewBox="0 0 16 16" aria-hidden="true">
                          {copied === tree.path ? <path stroke="var(--accent)" d="M2 8l4 4 8-8" /> :
                            <><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10 3.5V3a1 1 0 0 0-1-1H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h.5" /></>}
                        </svg>
                      </button>
                    </>
                  )}
                  {tree.main || tree.locked ? null : !isConfirming ? (
                    <button
                      type="button" className="port-quiet"
                      disabled={busy !== null || !!blocked || !!scanError}
                      title={blocked ?? (tree.missing ? "Forget the missing folder" : "Delete this folder and keep its branch")}
                      onClick={() => setConfirming(tree.path)}
                    >
                      {busy === tree.path ? "Removing..." : tree.missing ? "Forget" : "Remove"}
                    </button>
                  ) : (
                    <>
                      <button type="button" onClick={() => setConfirming(null)}>Cancel</button>
                      <button type="button" className="port-danger" onClick={() => void remove(tree)}>
                        {removalLabel(tree)}
                      </button>
                    </>
                  )}
                </div>
                {isConfirming && (
                  <p className="worktree-warning" role="status">
                    {tree.missing ? "Remove the missing folder from Git’s list." : dirty
                      ? "Uncommitted work in this folder is deleted for good."
                      : "The folder is deleted."}
                    {tree.branch ? ` The branch ${tree.branch} is kept.` : " Save detached commits to a branch first."}
                  </p>
                )}
              </article>
            );
          })}
        </div>

        {!loading && trees.length > 0 && linked === 0 && (
          <p className="ports-network-note">
            Create a worktree to give another thread its own branch and folder.
          </p>
        )}
      </div>
    </section>
  );
}

export function WorktreeChanges({ tree, onReviewChanges }: { tree: Worktree } & Pick<Props, "onReviewChanges">) {
  const { changes } = tree;
  if (tree.missing || !changes?.files || !onReviewChanges) {
    return <div className="worktree-changes">{changesLabel(tree)}</div>;
  }
  return (
    <button
      type="button" className="worktree-changes is-dirty"
      title={`Review changes in ${tree.path}`}
      onClick={() => onReviewChanges(tree)}
    >
      <span>{changesLabel(tree)}</span>
      <b>
        <i className="is-add">+{changes.insertions}</i>
        <i className="is-del">-{changes.deletions}</i>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" /></svg>
      </b>
      {(changes.insertions > 0 || changes.deletions > 0) && (
        <span className="worktree-delta" aria-hidden="true">
          <i style={{ flexGrow: changes.insertions }} />
          <i style={{ flexGrow: changes.deletions }} />
        </span>
      )}
    </button>
  );
}
