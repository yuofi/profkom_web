import { userMessage } from "../../utils/api/messages";
import type { PilotKind } from "../../utils/api/types";
export const forms: Record<PilotKind, string> = {
  project1: "9а · Проект 1",
  project2: "9а · Проект 2",
  support: "9б · Обеспечение",
  combined: "Единый документ",
  main: "Главорги мероприятия",
  sub: "9а · Мероприятие",
  reps: "Профорги групп",
};
export const stages = {
  review: "На проверке",
  approved: "Согласовано",
  signing: "На подписании",
  published: "Опубликовано",
};
export const stamp = (at: string) =>
  new Date(at).toLocaleString("ru-RU", {
    timeZone: "Europe/Moscow",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
export const group = (kind: PilotKind) => kind !== "combined" && kind !== "main" && kind !== "sub";
export function message(e: unknown) {
  const data = (e as { response?: { data?: { detail?: unknown } } })?.response?.data;
  return typeof data?.detail === "string" && /[а-я]/i.test(data.detail) ? data.detail : userMessage(e);
}
