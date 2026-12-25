import { useState } from "react";
import { OwnTaskStartForm } from "../../components/Workspace/OwnTaskStartForm";
import { UnsavedChangesScope } from "../../components/Workspace/UnsavedChanges";
import type { Task } from "../../utils/api/contract";
import { displayTaskDate } from "../../utils/dates";
import { TrackerTaskDialog } from "./TrackerTaskDialog";
import s from "./TrackerTaskDetail.module.css";

export function TaskStartParameter({ task, onSaved }: { task: Task; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  return <div><dt>Начало, МСК</dt><dd>
    {task.starts_at ? <time dateTime={task.starts_at}>{displayTaskDate(task.starts_at, task.starts_all_day)}</time> : <span>Не задано</span>}
    <button type="button" className={s.deadlineEdit} onClick={() => setOpen(true)}>Изменить дату начала</button>
    {open && <UnsavedChangesScope><TrackerTaskDialog title="Изменить дату начала" onClose={() => setOpen(false)}>
      <OwnTaskStartForm task={task} onSaved={() => { setOpen(false);onSaved(); }} />
    </TrackerTaskDialog></UnsavedChangesScope>}
  </dd></div>;
}
