import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  openUrl,
  portForward,
  portForwardStop,
  processStop,
  processesList,
  type AppPort,
  type AppProcess,
} from "../lib/ipc";
import { writeClipboardText } from "../lib/clipboard";
import { AsciiAmbient } from "./AsciiAmbient";

interface Props {
  /** The visible thread's process owners, keyed by terminal id. */
  ownerNames: ReadonlyMap<string, string>;
  /** Owners in the project's other threads. */
  otherOwners?: ReadonlyMap<string, string>;
  /** Jump to the thread and pane that started a process. */
  onShowOwner?: (ownerId: string) => void;
  /** Reports every scan so activity outside the mounted tool stays visible. */
  onSnapshot?: (ports: readonly AppPort[]) => void;
}

/** One thing a thread started, with everything that thing started in turn. */
export interface ProcessJob {
  pid: number;
  name: string;
  command: string | null;
  startedAt: number | null;
  /** Descendants in tree order. */
  children: AppProcess[];
  /** Listeners anywhere in the job's process tree. */
  ports: AppPort[];
  /** The thread's own shell or agent is listening. Closing the thread stops it. */
  self: boolean;
  /** Something the agent runs for itself, such as an MCP server. */
  tooling: boolean;
}

export interface ProcessGroup {
  ownerId: string;
  title: string;
  /** The thread on screen. */
  current: boolean;
  jobs: ProcessJob[];
}

/** Agents bring their helpers up with themselves, within this long. */
const TOOLING_GRACE_MS = 20_000;

/**
 * True for a process an agent runs for its own use rather than for the user.
 *
 * Every agent starts a few MCP servers and runtime helpers. They are real
 * processes, but they are the agent, not work it left behind, and a dozen of
 * them bury the one dev server the list exists to show. A name gives most of
 * them away. The rest start in the same moment as the agent, which work never
 * does, since work needs a prompt first.
 */
export function isAgentTooling(process: AppProcess, listening: boolean): boolean {
  if (process.owner_kind !== "agent" || process.depth !== 0) return false;
  const text = `${process.name} ${process.command ?? ""}`;
  if (/(^|[^a-z])mcp([^a-z]|$)|modelcontextprotocol|app-server/i.test(text)) return true;
  // A server someone can open is worth showing however early it started.
  if (listening) return false;
  return (
    process.started_at !== null &&
    process.owner_started_at !== null &&
    process.started_at - process.owner_started_at < TOOLING_GRACE_MS
  );
}

/** `node.exe` reads as `node` in a list of commands. */
export function processLabel(name: string): string {
  return (name.split(/[\\/]/).pop() ?? name).replace(/\.exe$/i, "") || "process";
}

export function formatElapsed(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * Fold the flat process list into jobs per thread.
 *
 * The backend lists every descendant, which for one `npm run dev` is a shell,
 * two node processes and a bundler. The user started one thing, so each
 * top-level process is one job that carries its descendants and their ports.
 */
export function groupProcesses(
  processes: readonly AppProcess[],
  ports: readonly AppPort[],
  current: ReadonlyMap<string, string>,
  others: ReadonlyMap<string, string> = new Map(),
): ProcessGroup[] {
  const groups: ProcessGroup[] = [];
  const owners: [string, string, boolean][] = [
    ...[...current].map(([id, title]): [string, string, boolean] => [id, title, true]),
    ...[...others]
      .filter(([id]) => !current.has(id))
      .map(([id, title]): [string, string, boolean] => [id, title, false]),
  ];
  for (const [ownerId, title, isCurrent] of owners) {
    const jobs: ProcessJob[] = [];
    const jobOf = new Map<number, ProcessJob>();
    const top = new Map<number, AppProcess>();
    for (const process of processes) {
      if (process.owner_id !== ownerId) continue;
      const parent = process.depth > 0 ? jobOf.get(process.parent) : undefined;
      if (parent) {
        parent.children.push(process);
        jobOf.set(process.pid, parent);
        continue;
      }
      const job: ProcessJob = {
        pid: process.pid,
        name: process.name,
        command: process.command,
        startedAt: process.started_at,
        children: [],
        ports: [],
        self: false,
        tooling: false,
      };
      jobs.push(job);
      jobOf.set(process.pid, job);
      top.set(process.pid, process);
    }
    const own: ProcessJob[] = [];
    for (const port of ports) {
      if (port.owner_id !== ownerId) continue;
      let job = jobOf.get(port.pid);
      if (!job) {
        job = {
          pid: port.pid,
          name: port.process,
          command: null,
          startedAt: null,
          children: [],
          ports: [],
          self: true,
          tooling: false,
        };
        own.push(job);
        jobOf.set(port.pid, job);
      }
      job.ports.push(port);
    }
    for (const job of jobs) {
      const process = top.get(job.pid);
      if (process) job.tooling = isAgentTooling(process, job.ports.length > 0);
    }
    const all = [...own, ...jobs];
    if (all.length) groups.push({ ownerId, title, current: isCurrent, jobs: all });
  }
  return groups;
}

function binding(port: AppPort): string {
  const address =
    port.address === "0.0.0.0" || port.address === "::" || port.address === "*"
      ? "all interfaces"
      : port.address;
  return `${address}:${port.port}`;
}

const localUrl = (port: AppPort) => `http://localhost:${port.port}`;

type ProcessFilter = "All" | "Listening" | "Shared";

function isShared(job: ProcessJob) {
  return job.ports.some((port) => port.forward);
}

function matchesProcess(process: Pick<ProcessJob, "pid" | "name" | "command">, term: string) {
  return [process.name, process.command, "pid " + process.pid].some((value) =>
    value?.toLowerCase().includes(term),
  );
}

/** Keep a matching child's parent and siblings together so Stop has a clear scope. */
export function filterProcessGroups(
  groups: readonly ProcessGroup[],
  filter: ProcessFilter,
  query: string,
  showTooling: boolean,
): ProcessGroup[] {
  const term = query.trim().toLowerCase();
  return groups.flatMap((group) => {
    const jobs = group.jobs.filter((job) => {
      if (filter === "Listening" && !job.ports.length) return false;
      if (filter === "Shared" && !isShared(job)) return false;
      // A public listener must always be easy to find and revoke.
      if (job.tooling && !showTooling && !term && !isShared(job)) return false;
      return !term || group.title.toLowerCase().includes(term) ||
        matchesProcess(job, term) || job.children.some((child) => matchesProcess(child, term)) ||
        job.ports.some((port) =>
          [binding(port), localUrl(port), port.forward?.url].some((url) => url?.toLowerCase().includes(term)),
        );
    });
    return jobs.length ? [{ ...group, jobs }] : [];
  });
}

function CopyButton({
  label,
  copied,
  onCopy,
}: {
  label: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <button
      type="button"
      className={`port-copy ${copied ? "is-copied" : ""}`}
      aria-label={copied ? "Copied" : `Copy ${label}`}
      title={copied ? "Copied" : `Copy ${label}`}
      onClick={onCopy}
    >
      {copied ? (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3.5 8.5l3 3 6-6.5" />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="6" y="6" width="7.5" height="7.5" rx="1.5" />
          <path d="M10 6V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v4.5A1.5 1.5 0 0 0 4 10h2" />
        </svg>
      )}
    </button>
  );
}

/** One address line: the URL opens a browser, the button copies it. */
function AddressRow({
  url,
  label,
  copied,
  onCopy,
  onError,
}: {
  onError: (message: string) => void;
  url: string;
  label: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="port-address">
      <button
        type="button"
        className="port-url"
        title={`Open ${url} in the default browser`}
        onClick={() => void openUrl(url).catch((reason) => onError(String(reason)))}
      >
        <span>{label}</span>
        <b>{url}</b>
      </button>
      <CopyButton label={`${label.toLowerCase()} address`} copied={copied} onCopy={onCopy} />
    </div>
  );
}

interface JobProps {
  job: ProcessJob;
  scannedAt: number;
  query: string;
  threadOwners: string[];
  projectListeners: readonly AppPort[];
  busy: string | null;
  run: (key: string, action: () => Promise<unknown>) => Promise<void>;
  onError: (message: string) => void;
}

export function ProcessCard({
  job, scannedAt, query, threadOwners, projectListeners, busy, run, onError,
}: JobProps) {
  const [confirmStop, setConfirmStop] = useState(false);
  const [sharing, setSharing] = useState<string | null>(null);
  const [shareProject, setShareProject] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const term = query.trim().toLowerCase();
  const matchChild = Boolean(term) && job.children.some((child) => matchesProcess(child, term));
  const open = expanded || matchChild;
  const shared = isShared(job);
  const otherListeners = projectListeners.filter((port) => !threadOwners.includes(port.owner_id));
  const includeOthers = shareProject && otherListeners.length > 0;
  const owners = includeOthers
    ? [...new Set([...threadOwners, ...otherListeners.map((port) => port.owner_id)])]
    : threadOwners;

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copy(key: string, value: string) {
    if (await writeClipboardText(value).catch(() => false)) setCopied(key);
    else onError("Duckweed could not copy to the clipboard.");
  }

  function pidButton(pid: number) {
    const key = `pid:${pid}`;
    return (
      <button
        type="button"
        className="process-pid"
        aria-label={`Copy process ID ${pid}`}
        title="Copy process ID"
        onClick={() => void copy(key, String(pid))}
      >
        {copied === key ? "Copied" : `PID ${pid}`}
      </button>
    );
  }

  return (
    <article className={`port-card process-card ${shared ? "is-shared" : ""}`}>
      <header>
        <span className="process-name">
          <i aria-hidden="true" />
          <span title={job.name}>{processLabel(job.name)}</span>
        </span>
        {job.startedAt !== null && (
          <span className="process-age" title={`Started ${new Date(job.startedAt).toLocaleString()}`}>
            {formatElapsed(scannedAt - job.startedAt)}
          </span>
        )}
        {shared && <em className="port-badge">Shared</em>}
      </header>
      <div className="port-meta">
        {pidButton(job.pid)}
        {open && job.startedAt !== null && (
          <span>Started {new Date(job.startedAt).toLocaleString()}</span>
        )}
        {job.self && <span>Thread process</span>}
        {job.tooling && <span>Agent tool</span>}
        {job.children.length > 0 && (
          <span>{job.children.length} {job.children.length === 1 ? "child" : "children"}</span>
        )}
      </div>

      {job.command && (
        <div className="process-launch">
          <p className={`process-command ${open ? "is-open" : ""}`} title={job.command}>
            {job.command}
          </p>
          <CopyButton
            label="command"
            copied={copied === "command"}
            onCopy={() => void copy("command", job.command!)}
          />
        </div>
      )}

      {job.ports.map((port) => {
        const key = `${port.pid}:${port.port}`;
        const forward = port.forward;
        return (
          <div className="process-port" key={key}>
            <AddressRow
              url={localUrl(port)}
              label="Local"
              copied={copied === key}
              onCopy={() => void copy(key, localUrl(port))}
              onError={onError}
            />
            {forward && forward.status !== "reconnecting" && (
              <AddressRow
                url={forward.url}
                label="Public"
                copied={copied === forward.id}
                onCopy={() => void copy(forward.id, forward.url)}
                onError={onError}
              />
            )}
            {forward?.warning && <p className="ports-network-note" role="status">{forward.warning}</p>}
            <div className="process-port-actions">
              <span title={`PID ${port.pid} listening on ${binding(port)}`}>{binding(port)}</span>
              {forward ? (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void run(forward.id, () => portForwardStop(forward.id))}
                >
                  {forward.status === "reconnecting" ? "Reconnecting, stop" : "Stop sharing"}
                </button>
              ) : sharing !== key && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => {
                    setConfirmStop(false);
                    setShareProject(false);
                    setSharing(key);
                  }}
                >
                  {busy === key ? "Creating public link..." : "Share publicly"}
                </button>
              )}
            </div>
            {!forward && sharing === key && (
              <div className="process-share">
                <p className="ports-network-note">
                  Anyone with the link can reach {includeOthers
                    ? "these threads' ports"
                    : "this thread's ports"}, including ports opened later.
                </p>
                <p className="process-exposure">
                  {projectListeners.filter((entry) => owners.includes(entry.owner_id))
                    .map((entry) => `:${entry.port}`).join(" ")}
                </p>
                {otherListeners.length > 0 && (
                  <label className="process-share-scope">
                    <input type="checkbox" checked={shareProject}
                      onChange={(event) => setShareProject(event.target.checked)} />
                    Public links also reach the other threads' ports
                  </label>
                )}
                <div className="port-actions">
                  <button type="button" onClick={() => setSharing(null)}>Cancel</button>
                  <button
                    type="button"
                    className="port-primary"
                    disabled={busy !== null}
                    onClick={() => {
                      setSharing(null);
                      void run(key, () => portForward(port.pid, port.port, owners));
                    }}
                  >
                    Create public link
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}

      {open && job.children.length > 0 && (
        <ul className="process-children" aria-label="Child processes">
          {job.children.map((child) => (
            <li
              key={child.pid}
              style={{ marginLeft: Math.min(child.depth - 1, 4) * 8 }}
              className={term && matchesProcess(child, term) ? "is-match" : ""}
            >
              <div>
                <span title={child.name}>{processLabel(child.name)}</span>
                {pidButton(child.pid)}
              </div>
              {child.command && <code>{child.command}</code>}
            </li>
          ))}
        </ul>
      )}

      {!job.self && (
        <div className="port-actions">
          {(job.command || job.children.length > 0) && !matchChild && !confirmStop && (
            <button type="button" aria-expanded={open} onClick={() => setExpanded(!expanded)}>
              {open ? "Hide details" : "Details"}
            </button>
          )}
          {!confirmStop ? (
            <button
              type="button"
              className="port-quiet"
              disabled={busy !== null}
              onClick={() => {
                setSharing(null);
                setConfirmStop(true);
              }}
            >
              {busy === `stop:${job.pid}` ? "Stopping..." : "Stop"}
            </button>
          ) : (
            <>
              <button type="button" className="port-quiet" onClick={() => setConfirmStop(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="port-danger"
                disabled={busy !== null}
                onClick={() => {
                  setConfirmStop(false);
                  void run(`stop:${job.pid}`, () => processStop(job.pid));
                }}
              >
                {job.children.length > 0 ? "Stop process tree" : "Stop process"}
              </button>
            </>
          )}
        </div>
      )}
    </article>
  );
}

export function ProcessesTool({ ownerNames: current, otherOwners, onSnapshot, onShowOwner }: Props) {
  const [processes, setProcesses] = useState<AppProcess[]>([]);
  const [ports, setPorts] = useState<AppPort[]>([]);
  const [scannedAt, setScannedAt] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [scanError, setScanError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [showTooling, setShowTooling] = useState(false);
  const [filter, setFilter] = useState<ProcessFilter>("All");
  const [query, setQuery] = useState("");
  const request = useRef(0);
  const scanning = useRef(false);

  const refresh = useCallback(async (quiet = false) => {
    // Never queue slow scans or let an old poll restore a process after Stop.
    if (quiet && scanning.current) return;
    const id = ++request.current;
    scanning.current = true;
    if (!quiet) setLoading(true);
    try {
      const snapshot = await processesList();
      if (request.current !== id) return;
      setProcesses(snapshot.processes);
      setPorts(snapshot.ports);
      setScannedAt(snapshot.scanned_at);
      setScanError(null);
      onSnapshot?.(snapshot.ports);
    } catch (reason) {
      if (request.current === id) setScanError(String(reason));
    } finally {
      if (request.current === id) {
        scanning.current = false;
        setLoading(false);
      }
    }
  }, [onSnapshot]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(true), 2500);
    return () => {
      request.current++;
      window.clearInterval(timer);
    };
  }, [refresh]);

  async function run(key: string, action: () => Promise<unknown>) {
    setBusy(key);
    setError(null);
    try {
      await action();
      await refresh();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(null);
    }
  }

  const everything = useMemo(
    () => groupProcesses(processes, ports, current, otherOwners),
    [current, otherOwners, ports, processes],
  );
  const groups = filterProcessGroups(everything, filter, query, showTooling);
  const allJobs = everything.flatMap((group) => group.jobs);
  const toolingCount = allJobs.filter((job) => job.tooling && !isShared(job)).length;
  const jobCount = groups.reduce((total, group) => total + group.jobs.length, 0);
  const listeners = allJobs.flatMap((job) => job.ports);
  const shared = listeners.filter((port) => port.forward).length;
  const filtering = filter !== "All" || query !== "";
  // Search narrows the view, never the set of listeners a shared link can reach.
  const projectOwners = new Set(filterProcessGroups(everything, "Listening", "", showTooling)
    .map((group) => group.ownerId));

  return (
    <section className="tool-pane processes-tool" aria-label="Running processes">
      <div className="tools-section-head tool-pane-head">
        <div>
          <span className="tools-section-title">
            Processes
            {jobCount > 0 && <em className="ports-count">{jobCount}</em>}
          </span>
          <span className="tools-section-note">
            {scanError ? "Scan failed" : shared > 0 ? `${shared} shared publicly`
              : listeners.length ? `${listeners.length} listening ${listeners.length === 1 ? "port" : "ports"}`
              : "Left running by this project's threads"}
          </span>
        </div>
        <button
          type="button"
          className={`ports-refresh ${loading ? "is-busy" : ""}`}
          aria-label="Rescan processes"
          title={scannedAt ? `Rescan processes. Last scan at ${new Date(scannedAt).toLocaleTimeString()}` : "Rescan processes"}
          onClick={() => { setError(null); void refresh(); }}
          disabled={loading}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M13 8a5 5 0 1 1-1.6-3.7" />
            <path d="M13 2.5V5h-2.6" />
          </svg>
        </button>
      </div>

      {(everything.length > 0 || filtering) && (
        <div className="tool-filters">
          <input
            type="search"
            aria-label="Search threads, commands, PIDs and ports"
            placeholder="Find command, PID or port"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.stopPropagation();
                setQuery("");
              }
            }}
          />
          <div role="group" aria-label="Filter processes">
            {(["All", "Listening", "Shared"] as const).map((option) => (
              <button
                type="button"
                key={option}
                aria-pressed={option === filter}
                onClick={() => setFilter(option)}
              >
                {option}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="tool-pane-scroll">
        {(error || scanError) && (
          <div className="ports-error" role="alert">
            <strong>{error ? "Process action failed" : "Could not refresh processes"}</strong>
            <span>{error || scanError}</span>
          </div>
        )}

        {!scanError && scannedAt !== null && groups.length === 0 && (
          <div className="tools-empty ports-empty">
            {filtering ? (
              <>
                <strong>No matching processes</strong>
                <button type="button" onClick={() => { setFilter("All"); setQuery(""); }}>Clear filters</button>
              </>
            ) : (
              <>
                <AsciiAmbient surfaceId="ports-empty" scene="sonar" />
                <strong>Nothing is running in the background</strong>
                <p>Servers, watchers, builds and tests started by this project's threads appear here.</p>
              </>
            )}
          </div>
        )}

        {groups.map((group) => {
          const threadOwners = group.current ? [...current.keys()] : [group.ownerId];
          const projectListeners = listeners.filter((port) =>
            threadOwners.includes(port.owner_id) || projectOwners.has(port.owner_id),
          );
          return (
            <section className="process-group" key={group.ownerId} aria-label={group.title}>
              <h3 className="process-group-head">
                {onShowOwner ? (
                  <button
                    type="button"
                    title={`Go to ${group.title}`}
                    aria-label={`Go to ${group.title}`}
                    onClick={() => onShowOwner(group.ownerId)}
                  >
                    <span>{group.title}</span>
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M4 12l8-8M5 4h7v7" />
                    </svg>
                  </button>
                ) : <span>{group.title}</span>}
                {group.current && <em>This thread</em>}
              </h3>
              <div className="ports-list">
                {group.jobs.map((job) => (
                  <ProcessCard
                    key={`${job.pid}:${job.name}`}
                    job={job}
                    scannedAt={scannedAt!}
                    query={query}
                    threadOwners={threadOwners}
                    projectListeners={projectListeners}
                    busy={busy}
                    run={run}
                    onError={setError}
                  />
                ))}
              </div>
            </section>
          );
        })}

        {toolingCount > 0 && !query.trim() && filter !== "Shared" && (
          <button
            type="button"
            className="process-tooling-toggle"
            aria-pressed={showTooling}
            title="MCP servers and helpers that agents run for themselves"
            onClick={() => setShowTooling((shown) => !shown)}
          >
            {showTooling ? "Hide" : "Show"} {toolingCount} agent {toolingCount === 1 ? "tool" : "tools"}
          </button>
        )}
      </div>
    </section>
  );
}
