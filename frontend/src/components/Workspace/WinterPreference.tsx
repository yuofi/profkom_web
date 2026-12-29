import { useEffect, useId, useRef, useSyncExternalStore } from "react";
import { isDemoMode } from "../../utils/demoData";
import s from "./WinterPreference.module.css";

const key = "profkom:winter-mode";
const motionQuery = "(prefers-reduced-motion: reduce)";
type Mode = "off" | "static" | "snow";
const enabled = () => isDemoMode || import.meta.env.VITE_WINTER_THEME === "true";
const defaultMode: Mode = "snow";
const parse = (value: string | null): Mode =>
  value === "off" || value === "static" || value === "snow" ? value : defaultMode;

// The header, both menus and the shell share one subscription and one storage read.
const listeners = new Set<() => void>();
let current: Mode | undefined;
let temporary: Mode | undefined;
let motion: MediaQueryList | undefined;

function read(): Mode {
  if (!enabled()) return "off";
  if (current) return current;
  try { current = temporary ?? parse(window.localStorage.getItem(key)); }
  catch { current = defaultMode; }
  return current;
}

function notify() {
  listeners.forEach(update => update());
}

function choose(mode: Mode) {
  try {
    window.localStorage.setItem(key, mode);
    temporary = undefined;
  } catch {
    // When storage is blocked, the setting still works across routes in this tab.
    temporary = mode;
  }
  current = mode;
  notify();
}

function sync(event: StorageEvent) {
  if (event.key !== key && event.key !== null) return;
  current = temporary = undefined;
  notify();
}

function subscribe(update: () => void) {
  if (!enabled()) return () => {};
  if (!listeners.size) {
    motion = window.matchMedia?.(motionQuery);
    motion?.addEventListener?.("change", notify);
    window.addEventListener("storage", sync);
  }
  listeners.add(update);
  return () => {
    listeners.delete(update);
    if (!listeners.size) {
      window.removeEventListener("storage", sync);
      motion?.removeEventListener?.("change", notify);
      motion = current = undefined;
    }
  };
}

function snapshot() {
  const mode = read();
  return mode === "snow" && motion?.matches ? "reduced" : mode;
}

function useChoice() {
  return useSyncExternalStore(subscribe, snapshot, () => "off" as const);
}

// eslint-disable-next-line react-refresh/only-export-components
export function useWinterMode(): "static" | "snow" | undefined {
  const choice = useChoice();
  return choice === "off" ? undefined : choice === "reduced" ? "static" : choice;
}

const frameMs = 125;
const readingMs = 3_000;
const idleMs = 20_000;
const activityEvents = ["pointermove", "pointerdown", "keydown", "scroll"] as const;

/** One shared clock for the page and visible headers, independent of React renders. */
export function PageSnow() {
  const choice = useChoice();
  const layer = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const node = layer.current;
    const shell = node?.closest("[data-winter]");
    if (choice !== "snow" || !node || !shell) return;
    let timer: number | undefined;
    let lastActivity = 0;
    let time = 0;
    let layers: Animation[] = [];

    // CSS steps alone keep the compositor awake between visible frames.
    // Rebind only when layers appear or disappear, never on a frame tick.
    const bindLayers = () => {
      layers = [];
      if (document.hidden) return;
      for (const layer of shell.querySelectorAll("[data-page-snow], [data-header-snow][data-running]")) {
        for (const animation of layer.getAnimations?.({ subtree: true }) ?? []) {
          animation.pause();
          animation.currentTime = time;
          layers.push(animation);
        }
      }
    };
    const tick = () => {
      const elapsed = performance.now() - lastActivity;
      if (elapsed >= idleMs || document.hidden) {
        timer = undefined;
        shell.setAttribute("data-snow-idle", "");
        return;
      }
      // Keep displacement small while reading and never catch up missed frames.
      time += frameMs;
      for (const layer of layers) layer.currentTime = time;
      const delay = elapsed < readingMs ? frameMs : frameMs * 2;
      timer = window.setTimeout(tick, Math.min(delay, Math.ceil(idleMs - elapsed)));
    };
    const wake = () => {
      if (document.hidden) return;
      lastActivity = performance.now();
      if (timer !== undefined) return;
      shell.removeAttribute("data-snow-idle");
      timer = window.setTimeout(tick, frameMs);
    };
    const sync = () => {
      node.toggleAttribute("data-running", !document.hidden);
      if (!document.hidden) {
        bindLayers();
        wake();
        return;
      }
      window.clearTimeout(timer);
      timer = undefined;
      layers = [];
    };
    shell.addEventListener("snowlayerschange", bindLayers);
    sync();
    document.addEventListener("visibilitychange", sync);
    for (const event of activityEvents) {
      document.addEventListener(event, wake, { capture: true, passive: true });
    }
    return () => {
      window.clearTimeout(timer);
      for (const event of activityEvents) document.removeEventListener(event, wake, true);
      document.removeEventListener("visibilitychange", sync);
      shell.removeEventListener("snowlayerschange", bindLayers);
      shell.removeAttribute("data-snow-idle");
      node.removeAttribute("data-running");
    };
  }, [choice]);

  if (choice !== "snow" && choice !== "reduced") return null;
  return <span ref={layer} aria-hidden="true" className={s.snow} data-page-snow="" />;
}

const modes = [
  { value: "off", label: "Выкл.", title: "Отключить зимнее оформление",
    icon: "M20.5 12a8.5 8.5 0 1 1-17 0 8.5 8.5 0 1 1 17 0ZM6 6l12 12" },
  { value: "static", label: "Декор", title: "Показать украшения без снегопада",
    icon: "m12 2-6 8h3l-5 7h16l-5-7h3zM12 17v4" },
  { value: "snow", label: "Снег", title: "Показать украшения и снегопад на всей странице",
    icon: "M12 2v20M4 7l16 10M4 17 20 7M9 4l3 3 3-3M9 20l3-3 3 3M4 11l4-1-1-4M17 18l-1-4 4-1M4 13l4 1-1 4M17 6l-1 4 4 1" },
] as const;

export function WinterPreference() {
  const choice = useChoice();
  const reduced = choice === "reduced";
  const selected = reduced ? "snow" : choice;
  const hint = useId();
  if (!enabled()) return null;
  return (
    <div className={s.setting} data-winter-preference="">
      <div className={s.title} aria-hidden="true">Зимнее оформление</div>
      <div className={s.group} role="group" aria-label="Зимнее оформление">
        {modes.map(({ value, label, title, icon }) => (
          <button type="button" key={value} title={title} aria-pressed={selected === value}
            aria-describedby={reduced && value === "snow" ? hint : undefined} onClick={() => choose(value)}>
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7"><path d={icon} /></svg>
            {label}
          </button>
        ))}
      </div>
      {reduced && <small id={hint} role="status">Снежинки неподвижны по настройкам системы. Чтобы они двигались, отключите уменьшение движения.</small>}
    </div>
  );
}
