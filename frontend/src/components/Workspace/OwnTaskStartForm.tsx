import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Task } from "../../utils/api/contract";
import { tasksApi } from "../../utils/api/tasks.api";
import { displayTaskDate, taskDateChanged, taskDateDraft, toTaskDateUtc } from "../../utils/dates";
import { TaskDateField } from "../../pages/Workspace/TaskDateField";
import { useTaskFormCommand } from "../../pages/Workspace/taskCommands";
import { ActionForm } from "./ActionForm";
import { text } from "./formValues";

export function OwnTaskStartForm({ task, onSaved }: { task: Task; onSaved?: () => void }) {
  const client = useQueryClient();
  const save = useTaskFormCommand(task.task_id);
  const initial = taskDateDraft(task.starts_at, task.starts_all_day);
  const [draft, setDraft] = useState(initial);
  return <ActionForm
    revision={task.revision}
    record={`task:${task.task_id}`}
    onConflict={() => client.invalidateQueries({ queryKey: ["tasks", task.task_id], exact: true })}
    externalState={draft}
    savedExternalState={initial}
    savedDetails={<p>Начало, МСК: {task.starts_at ? displayTaskDate(task.starts_at, task.starts_all_day) : "не задано"}</p>}
    onReplaceWithSaved={() => setDraft(initial)}
    resetFieldsOnSuccess={["reason"]}
    submitDisabled={!taskDateChanged(draft, initial)}
    fields={[{ name: "reason", label: "Причина изменения даты начала", required: true }]}
    beforeFields={form => <TaskDateField name="starts_at" label="Начало задачи, МСК" {...draft} max={task.deadline_at ?? undefined}
      disabled={form.isSubmitting} onChange={(value, allDay) => setDraft({ value, allDay })} />}
    onSubmit={async (values, revision) => {
      const saved = await save(revision!, expected => tasksApi.correctStart(task.task_id, {
        expected_revision: expected,
        starts_at: toTaskDateUtc(draft.value, draft.allDay),
        starts_all_day: !!draft.value && draft.allDay,
        reason: text(values, "reason"),
      }));
      onSaved?.();
      return saved;
    }}
  />;
}
