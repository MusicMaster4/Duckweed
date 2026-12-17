import {
  OfficialTranscriptExperience,
  shortAssistantUpdatesAsThinking,
  type ExperienceProps,
  type OfficialTranscriptConfig,
} from "./OfficialShared";

const CHATGPT_CONFIG: OfficialTranscriptConfig = {
  variant: "chatgpt",
  transformItems: (items, working) => shortAssistantUpdatesAsThinking(items, working, 300),
  errorStopsStillWorking: true,
  emptyLiveTraceMode: "after-prompt-empty",
};

export function ChatGPTExperience(props: ExperienceProps) {
  return <OfficialTranscriptExperience props={props} config={CHATGPT_CONFIG} />;
}
