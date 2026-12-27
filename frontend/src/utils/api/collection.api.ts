import { isDemoMode } from "../demoData";
import { request } from "./request";
import type { FeedbackReceipt } from "./support.api";
import type { QueryClient } from "@tanstack/react-query";

export const pilot = (isDemoMode && import.meta.env.MODE !== "test") ||
  (import.meta.env.VITE_ACHIEVEMENT_PILOT === "true");
export type Collection = {
  earned: Record<string, string>;
  visible: string[];
  found?: string[];
  read?: string[];
  goals?: Record<string, number>;
  scores?: Record<string, number>;
};
export const keyFor = (id: number) => ["collection", id];
export const visit = () => update("visit", Intl.DateTimeFormat().resolvedOptions().timeZone);
export function update(kind: string, value: string) {
  return request<Collection>("post", "/profile/me/collection", {kind, value});
}
export function reorderBadges(order: string[]) {
  return request<Collection>("post", "/profile/me/collection", {kind:"reorder", order});
}
export async function tourCompleted(client: QueryClient, id: number) {
  if (pilot) client.setQueryData(keyFor(id), await update("tour", ""));
}

export const collectionOf = (id: number) => request<Collection>("get", "/profiles/"+id+"/collection");
export const suggestIdea = (title: string, body: string, token: string) =>
  request<FeedbackReceipt>("post", "/profile/me/collection/ideas", { title, body, token });
