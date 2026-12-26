import { useEffect, useState } from "react";

const WIDE = "(min-width: 769px)";

/** The wide layout hides the toggle, so always reopen filters when widening.
 * Returning to a phone preserves the user's current disclosure state. */
export function useFilterDisclosure() {
  const [wide, setWide] = useState(() => typeof window.matchMedia !== "function" || window.matchMedia(WIDE).matches);
  const [filtersOpen, setFiltersOpen] = useState(wide);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(WIDE);
    const sync = (event: MediaQueryListEvent) => {
      const matches = event?.matches ?? media.matches;
      setWide(matches);
      if (matches) setFiltersOpen(true);
    };
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  return { wide, filtersOpen, setFiltersOpen };
}
