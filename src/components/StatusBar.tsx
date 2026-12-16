import type { Updater } from "../hooks/useUpdater";
import * as terminals from "../lib/terminals";
import type { DiffStats, ProjectInfo } from "../lib/types";
import { BranchMenu } from "./BranchMenu";

interface Props {
  project: ProjectInfo | null;
  activeTerm: string | null;
  fontSize: number;
  onFontSize: (size: number) => void;
  updater: Updater;
  /** Re-read the active project after switching branches. */
  onProjectRefresh: () => void;
  /** Uncommitted changes in the active project, shown beside the branch. */
  changes?: DiffStats | null;
  onChanges?: () => void;
}

/** What the version chip says — it doubles as the update indicator. */
function updateLabel({ status, version, channel }: Updater): string {
  switch (status.kind) {
    case "checking":
      return "checking…";
    case "available":
      return `update to ${status.update.version}`;
    case "installing":
      return status.fraction === null
        ? "installing…"
        : `installing ${Math.round(status.fraction * 100)}%`;
    default:
      return `v${version || "?"}${channel === "testing" ? " beta" : ""}`;
  }
}

export function StatusBar({
  project,
  activeTerm,
  fontSize,
  onFontSize,
  updater,
  onProjectRefresh,
  changes,
  onChanges,
}: Props) {
  const meta = activeTerm ? terminals.getMeta(activeTerm) : null;
  const alert = updater.status.kind === "available" || updater.status.kind === "installing";

  return (
    <footer className="statusbar">
      {(meta?.cwd || project?.path) && (
        <span className="status-item status-path" title={meta?.cwd || project?.path}>
          {meta?.cwd || project?.path}
        </span>
      )}
      {project?.is_git && (
        <div className="status-git">
          <BranchMenu project={project} onSwitched={onProjectRefresh} />
          {!!changes?.files && (
            <button type="button" className="status-changes" title="Review changes (Ctrl+Shift+G)" onClick={onChanges}>
              +{changes.insertions} <i>-{changes.deletions}</i>
            </button>
          )}
        </div>
      )}
      <span className="status-spacer" />
      {meta && (
        <span className="status-item" title="Shell">
          {meta.shellLabel || "shell"}
        </span>
      )}
      {meta && (
        <span className="status-item" title="Terminal size">
          {meta.cols}×{meta.rows}
        </span>
      )}
      <button
        type="button"
        className={`status-update ${alert ? "is-alert" : ""}`}
        onClick={updater.check}
        title={
          updater.channel === "testing"
            ? "Beta channel — check for updates (beta releases only)"
            : "Stable channel — check for updates (stable releases only)"
        }
      >
        {updateLabel(updater)}
      </button>
      <span className="status-zoom">
        <button type="button" title="Decrease font size (Ctrl+-)" onClick={() => onFontSize(fontSize - 1)}>
          −
        </button>
        <button type="button" title="Reset font size (Ctrl+0)" onClick={() => onFontSize(13.5)}>
          {Math.round(fontSize * 10) / 10}px
        </button>
        <button type="button" title="Increase font size (Ctrl+=)" onClick={() => onFontSize(fontSize + 1)}>
          +
        </button>
      </span>
    </footer>
  );
}
