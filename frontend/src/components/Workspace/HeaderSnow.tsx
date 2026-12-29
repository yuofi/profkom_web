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
    const shell = layer.closest("[data-winter]");
    const update = (running: boolean) => {
      if (running === layer.hasAttribute("data-running")) return;
      layer.toggleAttribute("data-running", running);
      shell?.dispatchEvent(new Event("snowlayerschange"));
    };
    let visible = true;
    const sync = () => update(visible && !document.hidden);
    sync();
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      visible = entries[entries.length - 1].isIntersecting;
      sync();
    });
    observer?.observe(layer.parentElement);
    document.addEventListener("visibilitychange", sync);
    return () => {
      observer?.disconnect();
      update(false);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [enabled]);

  return enabled ? <span ref={ref} data-header-snow="" className={s.headerSnow} aria-hidden="true" /> : null;
}
