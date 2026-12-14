import { useState } from "react";
import { splitContinuation } from "../../lib/threads";
import { highlightAgentComposer } from "../../lib/agentComposerSyntax";

/** Keep sent prompts visually consistent with the composer without changing their text. */
export function AgentMessageText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const { prompt, label, excerpt } = splitContinuation(text);
  return <>{highlightAgentComposer(prompt).map((token, index) => (
    token.kind === "plain" ? token.text : (
      <span key={index} className={`agent-message-token token-${token.kind}`}>
        {token.text}
      </span>
    )
  ))}
    {excerpt && <>
      <button type="button" className="thread-excerpt" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "Hide" : "Show"} context from {label}
      </button>
      {expanded && <span className="thread-excerpt-text">{excerpt}</span>}
    </>}
  </>;
}
