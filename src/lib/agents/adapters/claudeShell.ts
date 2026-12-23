import type { AppProcess, ProcessSnapshot } from "../../ipc";

const QUIET_MS = 60_000;
const MAX_SCAN_GAP_MS = 30_000;

interface ShellTimeout {
  commandPrefix: string;
  expectedStart: number;
}

/** Git Bash can leave its launcher and shell waiting after the worker exits.
 * Only match Claude's automatic timeout, never an intentional background job.
 * The native process label is capped at 600 characters, often mid-command. */
function matchesShell(process: AppProcess, timeout: ShellTimeout): boolean {
  if (!/^bash\.exe$/i.test(process.name) || process.started_at == null ||
      Math.abs(process.started_at - timeout.expectedStart) > 10_000) return false;
  const command = process.command?.split(" eval '")[1]?.replace(/\\"/g, '"');
  if (!command) return false;
  const length = Math.min(command.length, timeout.commandPrefix.length);
  return length >= Math.min(24, timeout.commandPrefix.length) &&
    command.slice(0, length) === timeout.commandPrefix.slice(0, length);
}

/** Samples belong to a single live adapter. Never reuse them after reattachment. */
export class ClaudeShellWatch {
  private shell?: { pid: number; start: number };
  private sample?: { signature: string; since: number; last: number };
  private missingSince?: number;

  private readonly timeout: ShellTimeout;

  constructor(command: string, expectedStart: number) {
    this.timeout = { commandPrefix: command.trim().replace(/\s+/g, " ").slice(0, 120), expectedStart };
  }

  observe(ownerId: string, snapshot: ProcessSnapshot): number | "missing" | "exited" | undefined {
    const timeout = this.timeout;
    const now = snapshot.scanned_at;
    const rows = snapshot.processes.filter(p => p.owner_kind === "agent" && p.owner_id === ownerId);
    if (!this.shell) {
      const matches = rows.filter(p => p.depth === 0 && matchesShell(p, timeout));
      if (matches.length !== 1) return;
      this.shell = { pid: matches[0].pid, start: matches[0].started_at! };
    }
    const { pid, start } = this.shell;
    const root = rows.find(p => p.pid === pid);
    if (!root || (root.started_at != null && root.started_at !== start)) {
      this.sample = undefined;
      this.missingSince ??= now;
      // A single incomplete snapshot cannot end a task.
      if (now - this.missingSince >= 10_000) return "exited";
      return !root ? "missing" : undefined;
    }
    this.missingSince = undefined;
    const shells = [root, ...rows.filter(p => p.parent === pid)];
    if (shells.length > 2 || shells.some(p => !matchesShell(p, timeout) ||
        p.activity == null || snapshot.ports.some(port => port.pid === p.pid)) ||
        (shells[1] && rows.some(p => p.parent === shells[1].pid))) {
      this.sample = undefined;
      return;
    }
    const signature = shells.map(p => [p.pid, p.started_at, p.activity].join(":")).join("/");
    if (!this.sample || this.sample.signature !== signature || now - this.sample.last > MAX_SCAN_GAP_MS) {
      this.sample = { signature, since: now, last: now };
      return;
    }
    this.sample.last = now;
    if (now - this.sample.since >= QUIET_MS) return pid;
  }
}
