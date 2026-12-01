import { createClientId } from "../../utils/clientId";
import type { Task, TaskPlanning, TaskPriority, TaskType, TaskChecklistInput } from "../../utils/api/contract";
export interface PlanningDraft { task_type: TaskType; priority: TaskPriority }
export const planningDraft = (task?: Task): PlanningDraft => ({
  task_type: task?.task_type ?? "task", priority: task?.priority ?? "normal",
});
export const planningPayload = (draft: PlanningDraft): TaskPlanning => ({
  task_type: draft.task_type, priority: draft.priority,
});
export type ChecklistDraft = TaskChecklistInput & { key: string };
export const checklistDraft = (items: TaskChecklistInput[] = []): ChecklistDraft[] => items.map(item => ({ ...item, key: item.item_id ?? createClientId() }));
export const checklistPayload = (items: ChecklistDraft[]): TaskChecklistInput[] => items.map(({ item_id, text, checked }) => ({ ...(item_id ? { item_id } : {}), text: text.trim(), checked }));
