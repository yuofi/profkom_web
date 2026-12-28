import type { Page, ScopeRef, Season, TaskQueueCatalog } from "../../utils/api/contract";
import type { ContactSummary } from "../../utils/api/types";
import { taskPriorityNames, taskTypeNames } from "./trackerPlanning";
import { publicStatusNames } from "./trackerStatus";
import type { trackerTaskRead } from "./trackerTaskRead";

type Filters = ReturnType<typeof trackerTaskRead>["filters"];

const optionLabels = {
  mine: "Назначение",
  status: "Статус",
  season_id: "Сезон",
  scope: "Команда",
  assignee_user_id: "Исполнитель",
  unfinished: "Незавершённые",
  overdue: "Просроченные",
  q: "Поиск",
  queue_id: "Очередь",
  task_type: "Тип",
  priority: "Приоритет",
  favorite: "Избранное",
};
export const scopeKindNames: Record<ScopeRef["kind"], string> = {
  block: "блок",
  subevent: "подмероприятие",
  event: "мероприятие",
  chair: "Работа председателя",
};

function chip(key: keyof typeof optionLabels, label: string) {
  return { key, label, removeLabel: `Убрать фильтр: ${optionLabels[key]}` };
}

function taskChips({ status, task_type, priority, favorite }: Filters) {
  const chips = [];
  if (status) {
    const name = publicStatusNames[status as keyof typeof publicStatusNames] ?? status;
    chips.push(chip("status", `Статус: ${name}`));
  }
  if (task_type) chips.push(chip("task_type", `Тип: ${taskTypeNames[task_type] ?? task_type}`));
  if (priority)
    chips.push(chip("priority", `Приоритет: ${taskPriorityNames[priority] ?? priority}`));
  if (favorite)
    chips.push(chip("favorite", favorite === "true" ? "Избранные задачи" : "Неизбранные задачи"));
  return chips;
}

interface ChipContext {
  inQueue: boolean;
  explicitMine: boolean;
  oldDefaultSeason: boolean;
  scope: ScopeRef | null;
  scopeTitle?: string;
  ownAssigneeId: string | null;
  queues: { data?: TaskQueueCatalog };
  seasons: { data?: Page<Season>; isLoading: boolean };
  people: { data?: ContactSummary[] };
}

function queueName(id: string, { queues }: ChipContext) {
  return queues.data?.items.find((item) => item.queue_id === id)?.name ?? "выбрана";
}

function seasonName(id: string, { seasons }: ChipContext) {
  const season = seasons.data?.items.find((item) => item.season_id === id);
  return season?.title ?? (seasons.isLoading ? "…" : "выбран");
}

function assigneeName(id: string, { ownAssigneeId, people }: ChipContext) {
  const person = people.data?.find((item) => String(item.user_id) === id);
  if (id === ownAssigneeId) return "Я";
  return person ? `${person.surname} ${person.name}` : "выбран";
}

function scopeName(kind: ScopeRef["kind"], title?: string) {
  return kind === "chair" ? scopeKindNames.chair : (title ?? scopeKindNames[kind]);
}

/** Keep the order stable as option labels load. A queue's own name is already in its header. */
export function trackerFilterChips(filters: Filters, context: ChipContext) {
  const chips = [];
  if (!context.inQueue && filters.queue_id) {
    chips.push(chip("queue_id", `Очередь: ${queueName(filters.queue_id, context)}`));
  }
  if (context.explicitMine) {
    const mine = filters.watching ? "Мои и наблюдаемые" : "Мои задачи";
    chips.push(chip("mine", filters.mine === "true" ? mine : "Все доступные"));
  }
  chips.push(...taskChips(filters));
  if (filters.q) chips.push(chip("q", `Поиск: ${filters.q}`));
  if (filters.live_only) chips.push(chip("season_id", "Без закрытых сезонов"));
  if (filters.season_id && !context.oldDefaultSeason) {
    chips.push(chip("season_id", `Сезон: ${seasonName(filters.season_id, context)}`));
  }
  if (context.scope) {
    chips.push(chip("scope", `Команда: ${scopeName(context.scope.kind, context.scopeTitle)}`));
  }
  if (filters.assignee_user_id) {
    const name = assigneeName(filters.assignee_user_id, context);
    chips.push(chip("assignee_user_id", `Исполнитель: ${name}`));
  }
  if (filters.unfinished === "true") chips.push(chip("unfinished", optionLabels.unfinished));
  if (filters.overdue === "true") chips.push(chip("overdue", optionLabels.overdue));
  return chips;
}
