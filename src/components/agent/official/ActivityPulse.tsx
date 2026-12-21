import { useEffect, useRef } from "react";

import { sampledChoreography } from "./thinkingChoreography/catalog";
import { REST } from "./thinkingChoreography/kit";
import { thinkingPulsePatternFor } from "./thinkingPulsePatterns";

const CELLS = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * The thinking indicator: nine dots that move through a choreography while a
 * lighting pattern plays over them. Settled, or with reduced motion, the dots
 * rest in the 3 by 3 matrix.
 *
 * Movement runs through the Web Animations API on transform and opacity only,
 * so it stays on the compositor and costs the UI thread nothing per frame.
 * The lighting is plain CSS on the inner dot, picked by data-motion.
 */
export function ActivityPulse({
  active,
  clusterId,
}: {
  active: boolean;
  /** Stable id for this thinking wait; keeps the indicator across remounts. */
  clusterId: string;
}) {
  // Registry-backed: remounts (tab switch, pane split) must not roll a new pattern.
  const pattern = thinkingPulsePatternFor(clusterId);
  const root = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const node = root.current;
    if (!active || !node || typeof node.animate !== "function") return;
    if (prefersReducedMotion()) return;

    const dots = sampledChoreography(pattern.choreography);
    if (!dots) return;

    const animations: Animation[] = [];
    for (const dot of dots) {
      const mover = node.children[dot.cell];
      if (!(mover instanceof HTMLElement)) continue;
      const animation = mover.animate(
        dot.frames.map((frame) => ({
          offset: frame.offset,
          transform: `translate(${frame.x}px, ${frame.y}px) scale(${frame.scale})`,
          opacity: frame.opacity,
        })),
        { duration: dot.durationMs, iterations: Infinity },
      );
      // Phase-lock to the document timeline: a remount mid-wait (tab switch,
      // pane split) picks the movement up where it would have been instead of
      // snapping back to its first frame.
      animation.startTime = 0;
      animations.push(animation);
    }

    return () => {
      for (const animation of animations) animation.cancel();
    };
  }, [active, pattern.choreography]);

  return (
    <span
      ref={root}
      className={`agent-activity-pulse${active ? " is-active" : " is-settled"}`}
      data-motion={pattern.motion}
      data-pattern={pattern.id}
      data-choreography={pattern.choreography}
      aria-hidden="true"
      style={active && pattern.turn ? { transform: `rotate(${pattern.turn}deg)` } : undefined}
    >
      {CELLS.map((cell) => {
        const step = pattern.steps[cell]!;
        return (
          <span
            key={cell}
            style={{
              transform: `translate(${REST[cell % 3]}px, ${REST[Math.floor(cell / 3)]}px)`,
            }}
          >
            {step < 0 ? (
              <span className="is-idle" />
            ) : (
              <span
                style={
                  {
                    "--pulse-duration": `${pattern.durationMs}ms`,
                    "--pulse-delay": `${step * pattern.stepMs}ms`,
                  } as React.CSSProperties
                }
              />
            )}
          </span>
        );
      })}
    </span>
  );
}
