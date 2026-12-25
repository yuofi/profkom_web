// Store just the position in this history entry. No draft text, rendered HTML or account tokens.
export function isReload() {
  return typeof performance !== "undefined" && (performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined)?.type === "reload";
}

export function rememberGuide(key: string, value: unknown) {
  try {
    const state = {...history.state};
    if (value == null) delete state[key];
    else state[key] = value;
    history.replaceState(state, "");
  } catch { /* The guide remains usable in restricted browsers. */ }
}

export function practiceURL(saved: unknown) {
  if (!saved || typeof saved !== "object" || !("lesson" in saved) || !("index" in saved)) return null;
  const {lesson, index} = saved;
  if (lesson !== "tracker" && lesson !== "master" && lesson !== "responsible") return null;
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > 100) return null;
  const next = lesson === "tracker" && "next" in saved && saved.next === true ? "&next=kkr" : "";
  return "/training.html?lesson=" + lesson + next + "&resume=" + index;
}
