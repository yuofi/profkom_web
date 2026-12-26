import { useId, useSyncExternalStore } from "react";
import { isDemoMode } from "../../utils/demoData";
import s from "./WinterPreference.module.css";

const key = "profkom:winter-mode";
const motionQuery = "(prefers-reduced-motion: reduce)";
type Mode = "off" | "static" | "snow";
const enabled = () => isDemoMode || import.meta.env.VITE_WINTER_THEME === "true";
const parse = (value: string | null): Mode => value === "off" || value === "snow" ? value : "static";

// The header, both menus and the shell share one subscription and one storage read.
const listeners = new Set<() => void>();
let current: Mode | undefined;
let temporary: Mode | undefined;
let motion: MediaQueryList | undefined;

function read(): Mode {
  if (!enabled()) return "off";
  if (current) return current;
  try { current = temporary ?? parse(window.localStorage.getItem(key)); }
  catch { current = "static"; }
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

export function WinterPreference() {
  const choice = useChoice();
  const reduced = choice === "reduced";
  const hint = useId();
  if (!enabled()) return null;
  return (
    <div className={s.setting}>
      <label>
        <span>Зимнее оформление</span>
        <select value={reduced ? "snow" : choice} onChange={event => choose(parse(event.currentTarget.value))}
          aria-describedby={reduced ? hint : undefined}>
          <option value="off">Без украшений</option>
          <option value="static">Статичное</option>
          <option value="snow">Со снегом</option>
        </select>
      </label>
      {reduced && <small id={hint}>Снег не движется по настройкам системы.</small>}
    </div>
  );
}
