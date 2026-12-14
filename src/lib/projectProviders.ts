import * as sessions from "./agents/session";
import { observeProviderHistory, type ProjectProvider } from "./projectProviderHistory";

export type { ProjectProvider };

export function subscribeProjectProviders(onChange: (providers: ProjectProvider[]) => void): () => void {
  return observeProviderHistory(sessions, onChange);
}
