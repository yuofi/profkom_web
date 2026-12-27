export const isDemoMode = import.meta.env.DEV && import.meta.env.VITE_DEMO_MODE !== "false";

// Only the separate training entry runs the synthetic task interface.
const mode = typeof document === "undefined" ? null : document.querySelector('meta[name="profkom-training"]')
  ? new URLSearchParams(location.search).get("lesson") : null;
export const practiceMode = mode === "tracker" || mode === "master" || mode === "responsible" ? mode : null;

export const nextKkr = practiceMode === "tracker" && new URLSearchParams(location.search).get("next") === "kkr";

// Only startDevelopmentMocks registers the synthetic journal files.
export const demoGuideImages = new Map<string, string>();

export const resumeStep = practiceMode ? Number(new URLSearchParams(location.search).get("resume")) : 0;
