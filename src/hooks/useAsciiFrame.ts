import { useEffect, useState } from "react";
import type { Painter } from "../components/agent/ascii/canvas";
import { observeAnimationActivity } from "../lib/animationActivity";

export function useAsciiFrame(paint: Painter, origin: number, fps: number) {
  const [frame, setFrame] = useState(() => paint((performance.now() - origin) / 1000));

  useEffect(() => {
    const draw = () => setFrame(paint((performance.now() - origin) / 1000));
    draw();
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    // Sample the same animation clock at the scene's own rate, even on 144 Hz displays.
    let timer = 0;
    const stop = observeAnimationActivity(active => {
      window.clearInterval(timer);
      if (active) timer = window.setInterval(draw, 1000 / Math.max(1, fps));
    });
    return () => {
      stop();
      window.clearInterval(timer);
    };
  }, [paint, origin, fps]);

  return frame;
}
