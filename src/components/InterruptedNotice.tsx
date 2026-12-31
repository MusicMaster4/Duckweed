import { useSyncExternalStore } from "react";
import * as bus from "../lib/bus";
import { clearInterrupted, getInterrupted, subscribeInterrupted } from "../lib/interruptions";
import "./InterruptedThreads.css";

/** Above the composer of a thread that an unexpected exit cut short. */
export function InterruptedNotice({ termId }: { termId: string }) {
  const interrupted = useSyncExternalStore(subscribeInterrupted, () => getInterrupted().has(termId));
  if (!interrupted) return null;
  return (
    <div className="interrupted-notice" role="status">
      <span><b>Interrupted.</b> Duckweed closed unexpectedly while this thread was working.</span>
      <button type="button" className="is-primary" onClick={() => bus.emit("thread:continue", { termId })}>Continue</button>
      <button type="button" onClick={() => clearInterrupted(termId)}>Dismiss</button>
    </div>
  );
}
