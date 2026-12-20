type RequestId = string | number;

export interface ProtocolWriteError {
  code: string;
  message: string;
}

/** Native transport failures have a stable marker, independent of Windows language. */
function deliveryError(error: unknown): ProtocolWriteError {
  const detail = error instanceof Error ? error.message : String(error);
  const closed = detail.startsWith("duckweed_connection_closed:") || /\(os error (?:109|232)\)/.test(detail);
  return {
    code: closed ? "duckweed_connection_closed" : "duckweed_send_failed",
    message: `Could not deliver the message to the agent: ${detail.replace(/^duckweed_connection_closed:\s*/, "")}`,
  };
}

interface Write {
  message: unknown;
  ticket: number;
  requestId: RequestId | null;
  resolve: () => void;
  reject: (error: ProtocolWriteError) => void;
  timer?: ReturnType<typeof setTimeout>;
  startedAt: number;
  probes: number;
}

const SEND_TIMEOUT: ProtocolWriteError = {
  code: "duckweed_send_timeout",
  message: "The agent connection stopped accepting messages. Reopen the conversation to reconnect. Your message has been kept.",
};

let lastTicket = 0;

/**
 * Identifies one write to the native side. Clock based so that a renderer
 * reattached to a surviving process never reuses a number its predecessor
 * already delivered.
 */
function nextTicket(): number {
  lastTicket = Math.max(lastTicket + 1, Date.now() * 1000);
  return lastTicket;
}

/** Serialize native writes without letting a blocked pipe retain later work forever. */
export class ProtocolWriter {
  private queued: Write[] = [];
  private active: Write | null = null;
  private closed: ProtocolWriteError | null = null;
  failure: ProtocolWriteError | null = null;

  /**
   * `confirm` asks the native side whether the write with a ticket reached
   * the agent. Without it an overdue reply alone ends the connection.
   */
  constructor(
    private readonly write: (message: unknown, ticket: number) => Promise<void>,
    private readonly onFailure: (error: ProtocolWriteError, ticket: number) => void,
    private readonly timeoutMs = 10_000,
    private readonly confirm?: (ticket: number, elapsedMs: number, probe: number) => Promise<boolean>,
    private readonly graceMs = 2_000,
  ) {}

  send(message: unknown): Promise<void> {
    const sending = new Promise<void>((resolve, reject) => {
      if (this.closed) { reject(this.closed); return; }
      const frame = message as { id?: unknown; method?: unknown; type?: unknown; request_id?: unknown } | null;
      const id = frame?.type === "control_request" ? frame.request_id :
        typeof frame?.method === "string" ? frame.id : null;
      this.queued.push({
        message,
        ticket: nextTicket(),
        requestId: typeof id === "string" || typeof id === "number" ? id : null,
        startedAt: 0,
        probes: 0,
        resolve,
        reject,
      });
      this.drain();
    });
    // Some providers send notifications without awaiting delivery.
    void sending.catch(() => {});
    return sending;
  }

  /** Only unsent requests can be cancelled locally. In-flight writes need native cleanup. */
  cancel(id: RequestId): boolean {
    const index = this.queued.findIndex((entry) => entry.requestId === id);
    if (index < 0) return false;
    const [entry] = this.queued.splice(index, 1);
    entry.reject({ code: "duckweed_send_cancelled", message: "Message cancelled before delivery." });
    return true;
  }

  /** A provider response proves delivery even if the native IPC callback was lost. */
  acknowledge(id: RequestId): void {
    if (this.active?.requestId === id) this.delivered(this.active);
  }

  close(): void {
    this.discard({ code: "duckweed_closed", message: "Agent connection closed." });
  }

  private drain(): void {
    if (this.closed || this.active) return;
    const entry = this.queued.shift();
    if (!entry) return;
    this.active = entry;
    entry.startedAt = Date.now();
    entry.timer = setTimeout(() => this.overdue(entry, false), this.timeoutMs);
    try {
      void Promise.resolve(this.write(entry.message, entry.ticket)).then(
        () => this.delivered(entry),
        (error: unknown) => this.fail(entry, deliveryError(error)),
      );
    } catch (error: unknown) {
      this.fail(entry, deliveryError(error));
    }
  }

  /**
   * The deadline covers the whole round trip through the host, not only the
   * agent's input. A host that is busy or frozen delays the reply while the
   * agent keeps working, and ending the conversation then discards live work.
   * Such a host cannot answer `confirm` either, so nothing fails until it
   * does, and its answer says which side actually stalled.
   */
  private overdue(entry: Write, asked: boolean): void {
    if (this.active !== entry || this.closed) return;
    if (!this.confirm) { this.fail(entry, SEND_TIMEOUT); return; }
    const retry = (again: boolean, delay: number) => {
      if (this.active !== entry || this.closed) return;
      entry.timer = setTimeout(() => this.overdue(entry, again), delay);
    };
    // The confirmation travels over IPC too. A lost callback cannot be
    // allowed to hold every subsequent write forever. Only retry the probe,
    // never the message. Silence is not evidence of a failed write.
    const probe = ++entry.probes;
    retry(asked, this.timeoutMs);
    let answer: Promise<boolean>;
    try { answer = Promise.resolve(this.confirm(entry.ticket, Math.max(0, Date.now() - entry.startedAt), probe)); }
    catch { return; }
    void answer.then(
      (reached) => {
        if (this.active !== entry || this.closed) return;
        if (reached) { this.delivered(entry); return; }
        // A stale negative cannot overrule a newer probe in flight.
        if (entry.probes !== probe) return;
        clearTimeout(entry.timer);
        if (asked) this.fail(entry, SEND_TIMEOUT);
        // A host resuming from a stall can answer before it runs the write.
        else retry(true, this.graceMs);
      },
      () => {},
    );
  }

  private delivered(entry: Write): void {
    if (this.active !== entry || this.closed) return;
    clearTimeout(entry.timer);
    this.active = null;
    entry.resolve();
    this.drain();
  }

  private fail(entry: Write, error: ProtocolWriteError): void {
    if (this.active !== entry || this.closed) return;
    this.failure = error;
    this.discard(error);
    this.onFailure(error, entry.ticket);
  }

  private discard(error: ProtocolWriteError): void {
    if (this.closed) return;
    this.closed = error;
    const entries = this.active ? [this.active, ...this.queued] : this.queued;
    this.active = null;
    this.queued = [];
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }
}
