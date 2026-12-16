import type { ParticipationRole } from "../../utils/api/contract";

const decimal = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
export const amount = (value: number | null) => value === null ? "—" : decimal.format(value);
export const eventRoleNames: Partial<Record<ParticipationRole, string>> = {
  event_leader: "Главорг", event_deputy: "Зам. главорга", subevent_leader: "Ответственный",
  subevent_deputy: "Зам. ответственного", organizer: "Организатор", subevent_hr: "HR подмероприятия",
};
