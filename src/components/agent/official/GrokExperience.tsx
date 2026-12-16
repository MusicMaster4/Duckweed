import {
  OfficialTranscriptExperience,
  type ExperienceProps,
  type OfficialTranscriptConfig,
} from "./OfficialShared";

const GROK_CONFIG: OfficialTranscriptConfig = {
  variant: "grok",
  answerLayerClass: "grok-answer-layer",
  answerDividerClass: "grok-answer-divider",
  answerShowStreaming: true,
  stillWorking: false,
  emptyLiveTraceMode: "no-activity",
};

export function GrokExperience(props: ExperienceProps) {
  return <OfficialTranscriptExperience props={props} config={GROK_CONFIG} />;
}
