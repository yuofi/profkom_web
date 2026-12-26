import { useEffect, useRef } from "react";
import { useWinterMode } from "./WinterPreference";
import s from "./Workspace.module.css";

/** Observe the clipped header, not the moving texture inside it. */
export function HeaderSnow() {
  const enabled = useWinterMode() === "snow";
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const layer = ref.current;
    if (!enabled || !layer?.parentElement || typeof IntersectionObserver === "undefined") return;
    let visible = false;
    const sync = () => layer.toggleAttribute("data-running", visible && !document.hidden);
    const observer = new IntersectionObserver(entries => {
      visible = entries[entries.length - 1].isIntersecting;
      sync();
    });
    observer.observe(layer.parentElement);
    document.addEventListener("visibilitychange", sync);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [enabled]);

  return enabled ? <span ref={ref} className={s.headerSnow} aria-hidden="true" /> : null;
}
