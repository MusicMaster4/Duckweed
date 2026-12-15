import { useEffect, useReducer, useState } from "react";
import * as bus from "../../../lib/bus";
import * as agents from "../../../lib/agents/session";
import { activeSubagentCount } from "../../../lib/agents/subagents";
import { leaves } from "../../../lib/layout";
import { tabColorHex } from "../../../lib/tabColors";
import { projectKey, threadTitle, type ProjectColors } from "../../../lib/threads";
import type { Tab } from "../../../lib/types";
import { SubagentMap, type MapThread } from "./SubagentMap";

type Request = { termId?: string; callId?: string };
interface Props {
  tabs: Tab[];
  colors: ProjectColors;
  projectName: (path: string) => string;
}

function LiveMap({ tabs, colors, projectName, request, close }: Props & { request: Request; close: () => void }) {
  const [, refresh] = useReducer(n => n + 1, 0);
  useEffect(() => {
    let timer = 0;
    const stop = agents.subscribeAll(() => {
      if (!timer) timer = window.setTimeout(() => { timer = 0; refresh(); }, 160);
    });
    return () => { stop(); window.clearTimeout(timer); };
  }, []);
  const threads: MapThread[] = [];
  for (const tab of tabs) {
    for (const { term } of leaves(tab.root)) {
      const session = agents.get(term);
      if (!session?.items.some(item => item.kind === "tool" && item.tool === "task")) continue;
      const project = tab.project?.path || session.cwd;
      const first = session.items.find(item => item.kind === "user");
      threads.push({
        session, project, color: tabColorHex(colors[projectKey(project)]) ?? undefined,
        title: threadTitle(tab, first?.text, session.label), running: activeSubagentCount(session.items),
      });
    }
  }
  return <SubagentMap threads={threads} initialTerm={request.termId} initialCall={request.callId}
    projectName={projectName} onClose={close}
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
