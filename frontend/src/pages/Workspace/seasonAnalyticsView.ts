import type { SeasonSummary, SourceKind } from "../../utils/api/contract";
export const sourceNames: Record<SourceKind | "unallocated", string> = {
  block_task: "Задачи блоков",
  event_task: "Задачи мероприятий",
  chair_task: "Работа председателя",
  subevent_task: "Задачи подмероприятий",
  head_merit: "Заслуги главоргов",
  chair_merit: "Особые заслуги",
  block_volunteer: "Волонтёрство в блоках",
  subevent_volunteer: "Волонтёрство на мероприятиях",
  master_bonus: "Бонусы мастеров",
  block_deputy_bonus: "Бонусы заместителей мастеров",
  subevent_leader_bonus: "Бонусы ответственных",
  subevent_deputy_bonus: "Бонусы заместителей ответственных",
  unallocated: "Источник неизвестен",
};
export const analyticsKey = (id: string, participant = "", block = "") => [
  "summary",
  "analytics",
  id,
  participant,
  block,
];
export const analyticsParams = (participant = "", block = "") => ({
  ...(participant ? { participant_id: participant } : {}),
  ...(block ? { block_id: block } : {}),
});
export const metricValue = (value: number | null | undefined) =>
  value == null ? "—" : new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(value);
/** Places mean something once someone has a score; with every total at zero they are all a tie. */
export const ranked = (summary: SeasonSummary) => summary.rows.some((row) => row.total_score !== 0);
/** The Russian form of a noun after a number: plural(2, "сезон", "сезона", "сезонов"). */
export const plural = (count: number, one: string, few: string, many: string) => {
  const rule = new Intl.PluralRules("ru-RU").select(count);
  return rule === "one" ? one : rule === "few" ? few : many;
};
