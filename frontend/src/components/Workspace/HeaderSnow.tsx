import { useEffect, useRef } from "react";
import { useWinterMode } from "./WinterPreference";
import s from "./Workspace.module.css";

/** Observe the clipped header, not the moving texture inside it. */
export function HeaderSnow() {
  const enabled = useWinterMode() === "snow";
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const layer = ref.current;
    if (!enabled || !layer?.parentElement) return;
    // A header can mount later on route changes or reappear after scrolling.
    // Align its steps once, without a JS animation loop.
    const align = () => {
      const page = layer.closest("[data-winter]")?.querySelector("[data-page-snow]");
      const start = page?.getAnimations?.({ subtree: true })[0]?.startTime;
      const animation = layer.getAnimations?.()[0];
      if (animation && start != null && animation.startTime !== start) animation.startTime = start;
    };
    layer.addEventListener("animationstart", align);
    let visible = true;
    const sync = () => layer.toggleAttribute("data-running", visible && !document.hidden);
    sync();
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      visible = entries[entries.length - 1].isIntersecting;
      sync();
    });
    observer?.observe(layer.parentElement);
    document.addEventListener("visibilitychange", sync);
    return () => {
      observer?.disconnect();
      layer.removeEventListener("animationstart", align);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [enabled]);

  return enabled ? <span ref={ref} className={s.headerSnow} aria-hidden="true" /> : null;
}
