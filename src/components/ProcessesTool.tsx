import { useCallback, useEffect, useMemo, useState } from "react";

import {
  openUrl,
  portForward,
  portForwardStop,
  processStop,
  processesList,
  type AppPort,
  type AppProcess,
} from "../lib/ipc";
import { AsciiAmbient } from "./AsciiAmbient";

interface Props {
  /** The visible thread's process owners, keyed by terminal id. */
  ownerNames: ReadonlyMap<string, string>;
  /** Owners in the project's other threads. */
  otherOwners?: ReadonlyMap<string, string>;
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

function CopyButton({
  url,
  copied,
  onCopy,
}: {
  url: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <button
      type="button"
      className={`port-copy ${copied ? "is-copied" : ""}`}
      aria-label={`Copy ${url}`}
      title={copied ? "Copied" : "Copy address"}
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
}: {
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
        onClick={() => void openUrl(url)}
      >
        <span>{label}</span>
        {url}
      </button>
      <CopyButton url={url} copied={copied} onCopy={onCopy} />
    </div>
  );
}

/**
 * What the project's threads left running: dev servers, watchers, builds and
 * tests, each with the addresses it listens on.
 */
export function ProcessesTool({ ownerNames: current, otherOwners, onSnapshot }: Props) {
  const [processes, setProcesses] = useState<AppProcess[]>([]);
  const [ports, setPorts] = useState<AppPort[]>([]);
  const [scannedAt, setScannedAt] = useState(() => Date.now());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const [copied, setCopied] = useState<string | null>(null);
  // A frontend and its backend often run in different threads. Reaching both
  // through one public link widens what the link exposes, so it is opt-in.
  const [shareProject, setShareProject] = useState(false);
  const [showTooling, setShowTooling] = useState(false);

  const refresh = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const snapshot = await processesList();
      setProcesses(snapshot.processes);
      setPorts(snapshot.ports);
      setScannedAt(Date.now());
      onSnapshot?.(snapshot.ports);
      // Background polling must not erase an action failure before the user
      // has had a chance to read it. Explicit refreshes still clear stale
      // errors after a successful scan.
      if (!quiet) setError(null);
    } catch (reason) {
      setError(String(reason));
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [onSnapshot]);

  useEffect(() => {
    let disposed = false;
    const poll = () => {
      if (!disposed) void refresh(true);
    };
    void refresh();
    const timer = window.setInterval(poll, 2500);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [refresh]);

  const run = useCallback(
    async (key: string, action: () => Promise<unknown>) => {
      setBusy(key);
      setError(null);
      try {
        await action();
        await refresh(true);
      } catch (reason) {
        setError(String(reason));
      } finally {
        setBusy(null);
      }
    },
    [refresh],
  );

  const copy = useCallback(async (id: string, url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(id);
      window.setTimeout(() => setCopied((value) => (value === id ? null : value)), 1600);
    } catch {
      setError("Duckweed could not copy the address.");
    }
  }, []);

  const toggle = useCallback((pid: number) => {
    setExpanded((open) => {
      const next = new Set(open);
      if (!next.delete(pid)) next.add(pid);
      return next;
    });
  }, []);

  const everything = useMemo(
    () => groupProcesses(processes, ports, current, otherOwners),
    [current, otherOwners, ports, processes],
  );
  const toolingCount = everything.reduce(
    (sum, group) => sum + group.jobs.filter((job) => job.tooling).length,
    0,
  );
  const groups = useMemo(
    () =>
      showTooling
        ? everything
        : everything
            .map((group) => ({ ...group, jobs: group.jobs.filter((job) => !job.tooling) }))
            .filter((group) => group.jobs.length > 0),
    [everything, showTooling],
  );
  const jobCount = everything.reduce(
    (sum, group) => sum + group.jobs.filter((job) => !job.tooling).length,
    0,
  );
  const listening = groups.some((group) => group.jobs.some((job) => job.ports.length > 0));
  const shared = groups.reduce(
    (sum, group) =>
      sum + group.jobs.reduce((n, job) => n + job.ports.filter((port) => port.forward).length, 0),
    0,
  );

  return (
    <section className="tool-pane processes-tool" aria-label="Running processes">
      <div className="tools-section-head tool-pane-head">
        <div>
          <span className="tools-section-title">
            Processes
            {jobCount > 0 && <em className="ports-count">{jobCount}</em>}
          </span>
          <span className="tools-section-note">
            {shared > 0 ? `${shared} shared publicly` : "Left running by this project's threads"}
          </span>
        </div>
        <button
          type="button"
          className={`ports-refresh ${loading ? "is-busy" : ""}`}
          aria-label="Rescan processes"
          title="Rescan processes"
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
            <strong>Process action failed</strong>
            <span>{error}</span>
          </div>
        )}

        {!loading && groups.length === 0 && (
          <div className="tools-empty ports-empty">
            <AsciiAmbient surfaceId="ports-empty" scene="sonar" />
            <strong>Nothing is running in the background</strong>
            <p>Servers, watchers, builds and tests started by this project's threads appear here.</p>
          </div>
        )}

        {groups.map((group) => {
          // A public link reaches every port of the thread it was shared from,
          // and of the project's other threads only when asked to.
          const routeOwners = shareProject
            ? groups.map((entry) => entry.ownerId)
            : group.current
              ? [...current.keys()]
              : [group.ownerId];
          return (
            <section className="process-group" key={group.ownerId} aria-label={group.title}>
              <h3 className="process-group-head">
                <span>{group.title}</span>
                {group.current && <em>This thread</em>}
              </h3>
              <div className="ports-list">
                {group.jobs.map((job) => {
                  const isShared = job.ports.some((port) => port.forward);
                  const isOpen = expanded.has(job.pid);
                  const isConfirming = confirming === job.pid;
                  return (
                    <article className={`port-card process-card ${isShared ? "is-shared" : ""}`} key={job.pid}>
                      <header>
                        <span className="process-name">
                          <i aria-hidden="true" />
                          <span>{processLabel(job.name)}</span>
                        </span>
                        {job.startedAt !== null && (
                          <span className="process-age" title={new Date(job.startedAt).toLocaleString()}>
                            {formatElapsed(scannedAt - job.startedAt)}
                          </span>
                        )}
                        {isShared && <em className="port-badge">Shared</em>}
                        {job.tooling && <em className="process-tag">Agent tool</em>}
                      </header>

                      {job.command && (
                        <p className="process-command" title={job.command}>
                          {job.command}
                        </p>
                      )}

                      <div className="port-meta">
                        {job.self && <span>The thread's own process</span>}
                        <span>PID {job.pid}</span>
                        {job.children.length > 0 && (
                          <span>
                            {job.children.length} child {job.children.length === 1 ? "process" : "processes"}
                          </span>
                        )}
                      </div>

                      {job.ports.map((port) => {
                        const key = `${port.pid}:${port.port}`;
                        return (
                          <div className="process-port" key={key}>
                            <AddressRow
                              url={localUrl(port)}
                              label="Local"
                              copied={copied === key}
                              onCopy={() => void copy(key, localUrl(port))}
                            />
                            {port.forward && port.forward.status !== "reconnecting" && (
                              <AddressRow
                                url={port.forward.url}
                                label="Public"
                                copied={copied === port.forward.id}
                                onCopy={() => void copy(port.forward!.id, port.forward!.url)}
                              />
                            )}
                            {port.forward?.warning && (
                              <p className="ports-network-note" role="status">{port.forward.warning}</p>
                            )}
                            <div className="process-port-actions">
                              <span title={`Listening on ${binding(port)}`}>{binding(port)}</span>
                              {port.forward ? (
                                <button
                                  type="button"
                                  disabled={busy !== null}
                                  onClick={() =>
                                    void run(port.forward!.id, () => portForwardStop(port.forward!.id))
                                  }
                                >
                                  {port.forward.status === "reconnecting" ? "Reconnecting, stop" : "Stop sharing"}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  title={
                                    shareProject
                                      ? "Share this app and this project's other ports through a public link"
                                      : "Share this app and the thread's other ports through a public link"
                                  }
                                  disabled={busy !== null}
                                  onClick={() =>
                                    void run(key, () => portForward(port.pid, port.port, routeOwners))
                                  }
                                >
                                  {busy === key ? "Creating public link..." : "Share publicly"}
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}

                      {isOpen && (
                        <ul className="process-children">
                          {job.children.map((child) => (
                            <li key={child.pid} title={child.command ?? child.name}>
                              <span style={{ paddingLeft: Math.min(child.depth - 1, 4) * 8 }}>
                                {processLabel(child.name)}
                              </span>
                              <b>{child.pid}</b>
                            </li>
                          ))}
                        </ul>
                      )}

                      {(job.children.length > 0 || !job.self) && (
                        <div className="port-actions">
                          {job.children.length > 0 && (
                            <button type="button" aria-expanded={isOpen} onClick={() => toggle(job.pid)}>
                              {isOpen ? "Hide children" : "Show children"}
                            </button>
                          )}
                          {job.self ? null : !isConfirming ? (
                            <button
                              type="button"
                              className="port-quiet"
                              disabled={busy !== null}
                              onClick={() => setConfirming(job.pid)}
                            >
                              Stop
                            </button>
                          ) : (
                            <>
                              <button type="button" className="port-quiet" onClick={() => setConfirming(null)}>
                                Cancel
                              </button>
                              <button
                                type="button"
                                className="port-danger"
                                disabled={busy !== null}
                                onClick={() => {
                                  setConfirming(null);
                                  void run(`stop:${job.pid}`, () => processStop(job.pid));
                                }}
                              >
                                {job.children.length > 0 ? "Stop all of it" : "Stop process"}
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </section>
          );
        })}

        {toolingCount > 0 && (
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

        {listening && groups.length > 1 && (
          <label className="process-share-scope">
            <input
              type="checkbox"
              checked={shareProject}
              onChange={(event) => setShareProject(event.target.checked)}
            />
            Public links also reach the other threads' ports
          </label>
        )}

        {listening && (
          <p className="ports-network-note">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 2.5v3M3.5 13.5h9M4 9h8v4.5H4zM8 5.5L4 9M8 5.5L12 9" />
            </svg>
            Anyone with a public link can reach that app and{" "}
            {shareProject ? "every port listed here" : "its thread's other ports"} over the internet.
            Keep Duckweed and the servers running, with this computer awake and online.
          </p>
        )}
      </div>
    </section>
  );
}
