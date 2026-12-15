import { projectKey } from "../lib/threads";
import type { useProjectAppearance } from "../hooks/useProjectAppearance";
import { ThreadIcon } from "./ThreadIcon";

export interface ProjectControls {
  appearance: Pick<ReturnType<typeof useProjectAppearance>, "name" | "saved" | "edit">;
  pinned: ReadonlySet<string>;
  open: ReadonlySet<string>;
  togglePin: (path: string) => void;
  close: (path: string) => void;
}

export function ProjectActions({ path, controls }: { path: string; controls: ProjectControls }) {
  const key = projectKey(path);
  const name = controls.appearance.name(path);
  const pinned = controls.pinned.has(key);
  const action = pinned ? "Unpin project" : "Pin project";
  return <>
    <button type="button" className="thread-btn project-pin" aria-pressed={pinned}
      title={action} aria-label={action + " " + name} onClick={() => controls.togglePin(path)}>
      <ThreadIcon name="pin" />
    </button>
    {controls.open.has(key) && <button type="button" className="thread-btn project-close"
      title="Close all threads in this project" aria-label={"Close project " + name} onClick={() => controls.close(path)}>
      <ThreadIcon name="close" />
    </button>}
  </>;
}
