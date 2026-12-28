import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { SeasonPlacementEditor } from "../../components/Workspace/SeasonPlacementEditor";
import { UnsavedChangesScope } from "../../components/Workspace/UnsavedChanges";
import { Glyph, QueryState } from "../../components/Workspace/WorkspaceUI";
import type { Task } from "../../utils/api/contract";
import { eventsApi } from "../../utils/api/events.api";
import { seasonsApi } from "../../utils/api/seasons.api";
import { getEventRoute, getSeasonRoute } from "../../utils/routes";
import { can, useSession } from "../../utils/session";
import { TrackerTaskDialog } from "./TrackerTaskDialog";
import { TaskInitialSeasonEditor } from "./TaskSeasonDialog";
import { useDialogHold } from "./taskCommands";
import s from "./TrackerTaskDetail.module.css";

const SUBEVENT_SEASON_HINT = "Сезон меняется вместе с мероприятием и его задачами.";

export function TaskSeasonParameter({ task }: { task: Task }) {
  const { session } = useSession();
  const [editing, setEditing] = useState<"initial" | "correction" | null>(null),
    hintId = useId();
  const hold = useDialogHold(),
    closeEditor = () => {
      setEditing(null);
      hold.release();
    };
  // The task page reads the seasons with the task (PF-14); the parameter joins that entry.
  const seasons = useQuery({
    queryKey: ["seasons"],
    queryFn: seasonsApi.list,
    refetchOnMount: false,
  });
  const correctionAllowed = can(session, "correct_season") && !can(task, "event_read_only");
  const carryForward =
    !correctionAllowed && task.scope.kind === "block" && can(task, "carry_task_forward");
  const canMove = correctionAllowed || carryForward;
  const subevent = useQuery({
    queryKey: ["events", "subevent", task.scope.id],
    queryFn: () => eventsApi.subevent(task.scope.id),
    enabled: correctionAllowed && task.scope.kind === "subevent",
  });
  const season = seasons.data?.items.find((item) => item.season_id === task.season_id);
  const eventLocked = season?.state === "closed" || can(subevent.data, "event_read_only");
  const seasonHint = season?.state === "closed"
    ? "Сезон закрыт. Перенести мероприятие и его задачи нельзя."
    : can(subevent.data, "event_read_only")
      ? "Чтобы изменить сезон, сначала откройте мероприятие снова."
      : SUBEVENT_SEASON_HINT;
  // The hint is the links' tooltip (D-03); it stays their description and shows on a touch screen.
  const hint =
    correctionAllowed && task.scope.kind === "subevent"
      ? { title: seasonHint, "aria-describedby": hintId }
      : {};
  return (
    <div>
      <dt>Сезон</dt>
      <dd>
        {task.season_id ? (
          <Link to={getSeasonRoute(task.season_id)} {...hint}>
            {season?.title ?? "Открыть сезон"}
          </Link>
        ) : task.scope.kind === "block" && task.task_type !== "backlog" ? (
          <span className={s.missingSeason}>Укажите сезон до закрытия</span>
        ) : (
          <span>Без сезона</span>
        )}
        {task.scope.kind === "block" && (task.season_id ? canMove : can(task, "assign_season")) && (
          <button
            type="button"
            className={s.seasonEdit}
            onClick={() => setEditing(task.season_id ? "correction" : "initial")}
          >
            <Glyph name="edit" />
            {carryForward
              ? "Перенести в следующий сезон"
              : task.season_id
                ? "Изменить сезон"
                : "Указать сезон"}
          </button>
        )}
        {correctionAllowed && task.scope.kind === "subevent" && (
          <div className={s.seasonContext}>
            <p id={hintId} className={s.seasonHint}>
              {seasonHint}
            </p>
            <QueryState loading={subevent.isLoading} error={subevent.error}>
              {subevent.data && (
                <Link to={getEventRoute(subevent.data.event_id)} {...hint}>
                  {eventLocked ? "К мероприятию" : "Изменить сезон мероприятия"}
                </Link>
              )}
            </QueryState>
          </div>
        )}
        {correctionAllowed && task.season_id && task.scope.kind === "queue" && (
          <p className={s.seasonContext}>
            Перенос независимой задачи в другой сезон пока не поддерживается.
          </p>
        )}
        {editing === "correction" && canMove && task.scope.kind === "block" && task.season_id && (
          <UnsavedChangesScope>
            <TrackerTaskDialog title="Сезон задачи" onClose={closeEditor}>
              <p>
                Задача: {task.task_key ? `${task.task_key} · ` : ""}
                {task.title}
              </p>
              <SeasonPlacementEditor
                carryForward={carryForward}
                objectKind="block_task"
                objectId={task.task_id}
                currentSeasonId={task.season_id}
                revision={task.revision}
                onSaved={closeEditor}
              />
            </TrackerTaskDialog>
          </UnsavedChangesScope>
        )}
        {editing === "initial" &&
          task.scope.kind === "block" &&
          (can(task, "assign_season") || hold.held) && (
            <UnsavedChangesScope>
              <TrackerTaskDialog title="Сезон задачи" onClose={closeEditor}>
                <TaskInitialSeasonEditor task={task} onSending={hold.hold} onSaved={closeEditor} />
              </TrackerTaskDialog>
            </UnsavedChangesScope>
          )}
      </dd>
    </div>
  );
}
