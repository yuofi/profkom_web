import type { Collection } from "../utils/api/collection.api";
import { KKR_GUIDE_MATERIAL_ID, PARTICIPANT_GUIDE_MATERIAL_ID, TRACKER_GUIDE_MATERIAL_ID } from "../components/Workspace/siteTourLaunch";

const guides: Record<string, string> = {
  [PARTICIPANT_GUIDE_MATERIAL_ID]: "site",
  [KKR_GUIDE_MATERIAL_ID]: "kkr",
  [TRACKER_GUIDE_MATERIAL_ID]: "tracker",
};

// Keep all changes within the current mock transport, just like demo tasks.
export function guideCollection() {
  const visible = ["online", "first", "delegate", "bug", "reliable", "generator", "sanitary", "veteran", "master", "control"];
  const earned: Record<string, string> = Object.fromEntries(visible.map(key => [key, "2026-12-10T12:00:00Z"]));
  const read = new Set<string>();
  const found = new Set<string>();
  const award = (key:string) => {
    if (earned[key]) return;
    earned[key] = new Date().toISOString();
    visible.unshift(key);
  };
  return (data: Record<string, unknown>, own = true): Collection => {
    if (!own) return { earned: {first: earned.first, online: earned.online}, visible: ["first", "online"] };
    const value = String(data.value);
    if (data.kind === "tour") read.add("site");
    if (data.kind === "read" && Object.hasOwn(guides, value)) read.add(guides[value]);
    if (read.has("site")) award("start");
    if (read.has("kkr")) award("kkr");
    if (read.size === 3) award("excellent");
    if (data.kind === "find") {
      found.add(value);
      award("duck");
      if (found.size === 7) award("hunter");
    }
    if (data.kind === "reorder" && Array.isArray(data.order) && data.order.length === visible.length &&
        new Set(data.order).size === visible.length && data.order.every(item => visible.includes(item))) {
      visible.splice(0, visible.length, ...data.order);
    }
    if (["hide","show","pin"].includes(String(data.kind)) && Object.hasOwn(earned, value)) {
      if (visible.includes(value)) visible.splice(visible.indexOf(value), 1);
      if (data.kind !== "hide") visible.unshift(value);
    }
    return {earned: {...earned}, visible: [...visible], read: [...read], found: [...found],
      goals: {machine: 100, excellent: 3, pension: 12}, scores: {machine: 57, excellent: read.size, pension: 9}};
  };
}
