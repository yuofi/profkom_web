import type { Task } from "../../utils/api/contract";
import { displayTaskDate } from "../../utils/dates";
import { UserChip } from "../../components/Workspace/UserChip";
import { TeamChip } from "../../components/Workspace/TeamChip";
import { taskStatus } from "./trackerStatus";
import { TaskStatusBadge } from "./TaskStatusBadge";
import { taskPriorityNames, taskTypeNames } from "./trackerPlanning";
import s from "./TrackerPlanning.module.css";

export function TrackerPlanPreview({ task }: { task: Task }) {
  return (
    <div className={s.preview}>
      <small>{task.task_key ?? "Задача"}</small>
      <strong>{task.title}</strong>
      <p className={s.previewMeta}>
        <TaskStatusBadge status={taskStatus(task)} />
        <span>
          {taskTypeNames[task.task_type ?? "task"]} · {taskPriorityNames[task.priority ?? "normal"]}
        </span>
      </p>
      <dl>
        <div>
          <dt>Дата выдачи</dt>
          <dd>
            {displayTaskDate(
              task.starts_at ?? task.created_at,
              !task.starts_at || task.starts_all_day,
            )}
          </dd>
        </div>
        <div>
          <dt>Дедлайн</dt>
          <dd>{displayTaskDate(task.deadline_at, task.deadline_all_day)}</dd>
        </div>
      </dl>
      {(task.links ?? []).some((link) => link.kind === "epic") && (
        <p>
          {"Эпик: "}
          {(task.links ?? [])
            .filter((link) => link.kind === "epic")
            .map((link) => `${link.task.task_key} · ${link.task.title}`)
            .join(", ")}
        </p>
      )}
      <TeamChip
        scope={task.scope}
        title={task.scope_title}
        avatarUrl={task.scope_avatar_url}
        interactive={false}
      />
      {!!(task.assignees?.length ?? task.assignments.length) && (
        <div className={s.previewPeople}>
          {(task.assignees ?? task.assignments.map((item) => item.assignee)).map((user, index) => (
            <UserChip key={`${user.user_id}-${index}`} user={user} interactive={false} />
          ))}
        </div>
      )}
    </div>
  );
}
