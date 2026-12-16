import { useEffect, useReducer, useState } from "react";
import * as bus from "../../../lib/bus";
import * as agents from "../../../lib/agents/session";
import { leaves } from "../../../lib/layout";
import { tabColorHex } from "../../../lib/tabColors";
import { projectKey, threadTitle, type ProjectColors } from "../../../lib/threads";
import type { Tab } from "../../../lib/types";
import { SubagentMap, type MapThread } from "./SubagentMap";

type Request = { termId: string; callId?: string };
interface Props {
  tabs: Tab[];
  colors: ProjectColors;
  projectName: (path: string) => string;
}

function mapThread(tabs: Tab[], colors: ProjectColors, termId: string): MapThread | undefined {
  const session = agents.get(termId);
  if (!session) return undefined;
  const tab = tabs.find(tab => leaves(tab.root).some(leaf => leaf.term === termId));
  const project = tab?.project?.path || session.cwd;
  const first = session.items.find(item => item.kind === "user");
  return {
    session, project, color: tabColorHex(colors[projectKey(project)]) ?? undefined,
    title: tab ? threadTitle(tab, first?.text, session.label) : first?.text,
  };
}

function LiveMap({ tabs, colors, projectName, request, close }: Props & { request: Request; close: () => void }) {
  const [, refresh] = useReducer(n => n + 1, 0);
  useEffect(() => {
    let timer = 0;
    const stop = agents.subscribe(request.termId, () => {
      if (!timer) timer = window.setTimeout(() => { timer = 0; refresh(); }, 160);
    });
    return () => { stop(); window.clearTimeout(timer); };
  }, [request.termId]);
  return <SubagentMap thread={mapThread(tabs, colors, request.termId)} initialCall={request.callId}
    projectName={projectName} onClose={close}
    open={callId => { close(); bus.emit("agent:open", { termId: request.termId, callId }); }}
    inspect={(term, worker) => {
      // The desktop adapter only accepts top-level tasks in this exact session.
      if (agents.get(term)?.items.includes(worker.item)) {
        void agents.inspectSubagent(term, worker.callId, worker.threadId);
      }
    }} />;
}

export function WorkspaceAgentMap(props: Props) {
  const [request, setRequest] = useState<Request>();
  useEffect(() => bus.on("agent:map", setRequest), []);
  return request && <LiveMap {...props} request={request} close={() => setRequest(undefined)} />;
}
