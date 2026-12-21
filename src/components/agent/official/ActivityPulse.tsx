import { useEffect, useMemo, useRef } from "react";

import { sampledChoreography } from "./thinkingChoreography/catalog";
import { REST } from "./thinkingChoreography/kit";
import { pulseLight } from "./thinkingPulseLight";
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
 *
 * Every indicator is levelled to the same mean visibility: a dim envelope or
 * a movement that draws little ink gets a stronger steady body under its dots.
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
  const light = useMemo(() => {
    if (!active) return null;
    return pulseLight(pattern.motion, sampledChoreography(pattern.choreography)?.ink ?? 1);
  }, [active, pattern.motion, pattern.choreography]);

  useEffect(() => {
    const node = root.current;
    if (!active || !node || typeof node.animate !== "function") return;
    if (prefersReducedMotion()) return;

    const sampled = sampledChoreography(pattern.choreography);
    if (!sampled) return;

    const animations: Animation[] = [];
    for (const dot of sampled.dots) {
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
      style={
        light
          ? ({
              transform: pattern.turn ? `rotate(${pattern.turn}deg)` : undefined,
              "--pulse-body": light.body.toFixed(3),
              "--pulse-rest": light.rest.toFixed(3),
            } as React.CSSProperties)
          : undefined
      }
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
