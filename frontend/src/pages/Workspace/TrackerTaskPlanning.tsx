import { TaskClassificationIcon } from "./TaskClassificationMenu";
import { planningDraft, planningPayload, type PlanningDraft } from "./trackerStage2Drafts";
import { useState } from "react";
import type { Task, TaskPriority, TaskType } from "../../utils/api/contract";
import { tasksApi } from "../../utils/api/tasks.api";
import { useWorkspaceActions } from "../../utils/hooks/useWorkspace";
import { useTaskFormCommand } from "./taskCommands";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { TrackerTaskDialog } from "./TrackerTaskDialog";
import { taskTypeNames, taskPriorityNames } from "./trackerPlanning";
import w from "../../components/Workspace/Workspace.module.css";
import s from "./TrackerTaskStage2.module.css";

export function TaskPlanningFields({
  value,
  onChange,
  disabled = false,
  creating = false,
}: {
  value: PlanningDraft;
  onChange: (value: PlanningDraft) => void;
  disabled?: boolean;
  creating?: boolean;
}) {
  return (
    <div className={s.planningFields}>
      <label className={w.field}>
        <span className={s.classificationLabel}>
          <TaskClassificationIcon field="task_type" value={value.task_type} />
          Тип задачи
        </span>
        <select
          name="task_type"
          value={value.task_type}
          disabled={disabled || (value.task_type === "backlog" && !creating)}
          onChange={(event) => onChange({ ...value, task_type: event.target.value as TaskType })}
        >
          {Object.entries(taskTypeNames)
            .filter(
              ([key]) =>
                creating || (value.task_type === "backlog" ? key === "backlog" : key !== "backlog"),
            )
            .map(([key, label]) => (
              <option value={key} key={key}>
                {label}
              </option>
            ))}
        </select>
      </label>
      <label className={w.field}>
        <span className={s.classificationLabel}>
          <TaskClassificationIcon field="priority" value={value.priority} />
          Приоритет
        </span>
        <select
          name="priority"
          value={value.priority}
          disabled={disabled}
          onChange={(event) => onChange({ ...value, priority: event.target.value as TaskPriority })}
        >
          {Object.entries(taskPriorityNames).map(([key, label]) => (
            <option value={key} key={key}>
              {label}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
export function TaskPlanningEditor({
  task,
  onClose,
  onSend,
  onSaved,
}: {
  task: Task;
  onClose: () => void;
  onSend?: () => void;
  onSaved?: () => void;
}) {
  const [draft, setDraft] = useState(() => planningDraft(task)),
    [busy, setBusy] = useState(false);
  const { refresh } = useWorkspaceActions(),
    save = useTaskFormCommand(task.task_id, onSend);
  return (
    <TrackerTaskDialog title="Планирование задачи" onClose={onClose} busy={busy}>
      <ActionForm
        fields={[]}
        revision={task.revision}
        record={`task:${task.task_id}`}
        externalState={draft}
        savedExternalState={planningDraft(task)}
        onReplaceWithSaved={() => setDraft(planningDraft(task))}
        onConflict={refresh}
        submitLabel="Сохранить параметры"
        savedDetails={
          <p>
            {taskTypeNames[task.task_type ?? "task"]}
            {" · "}
            {taskPriorityNames[task.priority ?? "normal"]}
          </p>
        }
        onSubmit={async (_, expectedRevision) => {
          const payload =
            task.task_type === "backlog" ? { priority: draft.priority } : planningPayload(draft);
          setBusy(true);
          try {
            const saved = await save(expectedRevision!, (expected) =>
              tasksApi.update(task.task_id, { expected_revision: expected, ...payload }),
            );
            onSaved?.();
            onClose();
            return saved;
          } finally {
            setBusy(false);
          }
        }}
      >
        <TaskPlanningFields value={draft} onChange={setDraft} disabled={busy} />
        <p className={s.hint}>Эпик объединяет задачи по общему результату.</p>
      </ActionForm>
    </TrackerTaskDialog>
  );
}
