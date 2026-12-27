import { isFeedbackQueue } from "../../utils/feedbackQueues";
import { useId, useState } from "react";
import { Link } from "react-router-dom";
import type { Task, TaskLinkKind, TaskType, TrackerTaskRef } from "../../utils/api/contract";
import { tasksApi } from "../../utils/api/tasks.api";
import { can } from "../../utils/session";
import { userMessage } from "../../utils/api/messages";
import { getTaskCreateRoute, getTaskRoute } from "../../utils/routes";
import { useWorkspaceActions } from "../../utils/hooks/useWorkspace";
import { useDialogHold, useTaskCommand, useTaskFormCommand } from "./taskCommands";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { UnsavedChangesScope } from "../../components/Workspace/UnsavedChanges";
import { TrackerTaskDialog } from "./TrackerTaskDialog";
import { TrackerCommentMenu } from "./TrackerCommentMenu";
import { TrackerParentSelector } from "./TrackerParentSelector";
import { TaskStatusBadge } from "./TaskStatusBadge";
import s from "./TrackerTaskStage2.module.css";
import w from "../../components/Workspace/Workspace.module.css";
const relationNames: Record<TaskLinkKind, string> = {
  related: "Связана с",
  blocks: "Блокирует",
  blocked_by: "Зависит от",
  epic: "Входит в эпик",
  epic_member: "Задачи эпика",
};
type LinkChoice = TaskLinkKind | "parent";
const kindChoices: Record<LinkChoice, string> = {
  parent: "Родительская задача",
  related: "Связана с",
  blocks: "Блокирует",
  blocked_by: "Зависит от",
  epic: "Входит в эпик",
  epic_member: "Добавить задачу в эпик",
};
/** One line per kind, as the server treats it (tracker_stage2.py): a dependency only warns, until the task
 *  waited for is «Закрыта», and never stops a status change. */
const kindHelp: Record<LinkChoice, string> = {
  parent: "Эта задача станет подзадачей выбранной",
  related: "Ссылка в обе стороны, ни на что не влияет",
  blocks: "Выбранная ждёт эту: предупреждение, пока эта не «Закрыта»",
  blocked_by: "Эта ждёт выбранную: предупреждение, пока та не «Закрыта»",
  epic: "Задача войдёт в эпик; эпик у задачи один",
  epic_member: "Выбранная задача войдёт в этот эпик; эпик у задачи один",
};
function TaskReference({ task }: { task: TrackerTaskRef }) {
  return (
    <Link className={s.taskLink} to={getTaskRoute(task)}>
      <strong>{task.task_key}</strong>
      <span>{task.title}</span>
      <TaskStatusBadge status={task.status} className={s.taskStatus} />
    </Link>
  );
}
const canAddTaskLink = (task: Task) =>
  can(task, "add_task_links") || can(task, "manage_task_links");
type RelationTarget = NonNullable<Task["parent_task"]>;
type SelectedRelation = { target: RelationTarget } & (
  { relation: "child" | "parent" } | { relation: "link"; linkId: string; kind: TaskLinkKind }
);
type RelationAction = { mode: "change" | "remove"; selected: SelectedRelation };

function replacementKinds(task: Task, selected: SelectedRelation): LinkChoice[] {
  const current = selected.relation === "link" ? selected.kind : selected.relation;
  const taskType = task.task_type ?? "task";
  const targetType = selected.target.task_type ?? "task";
  const hasEpic = task.links?.some(
    (link) =>
      link.kind === "epic" && (selected.relation !== "link" || selected.linkId !== link.link_id),
  );
  return (Object.keys(kindChoices) as LinkChoice[]).filter((kind) => {
    if (kind === current) return false;
    if (kind === "parent")
      return (
        can(task, "edit_task") &&
        targetType !== "backlog" &&
        !task.parent_task_id &&
        !task.parent_task_unavailable
      );
    if (kind === "epic") return taskType === "task" && targetType === "epic" && !hasEpic;
    if (kind === "epic_member") return taskType === "epic" && targetType === "task";
    return true;
  });
}

/** `editing`/`onEditingChange` let the task card open the link editor from elsewhere. */
export function TrackerTaskRelations({
  task,
  onEditParent,
  editing: openedOutside,
  onEditingChange,
}: {
  task: Task;
  onEditParent: () => void;
  editing?: boolean;
  onEditingChange?: (open: boolean) => void;
}) {
  const canAdd = canAddTaskLink(task),
    canRemove = can(task, "manage_task_links"),
    parentEditable = can(task, "edit_task"),
    links = task.links ?? [];
  const [editingHere, setEditingHere] = useState(false);
  const [action, setAction] = useState<RelationAction | null>(null);
  const editing = openedOutside ?? editingHere,
    setEditing = onEditingChange ?? setEditingHere;
  const linkHold = useDialogHold();
  const blocked = links.filter(
    (link) => link.kind === "blocked_by" && link.task.status !== "closed",
  );
  const renderMenu = (selected: SelectedRelation) => {
    const changeAllowed = replacementKinds(task, selected).length > 0;
    return (
      <TrackerCommentMenu
        label={`Действия со связью ${selected.target.task_key}`}
        actions={[
          ...(changeAllowed
            ? [
                {
                  label: "Изменить тип связи",
                  icon: "share" as const,
                  opensChoices: true,
                  onSelect: () => setAction({ mode: "change", selected }),
                },
              ]
            : []),
          {
            label: "Удалить связь",
            icon: "delete",
            danger: true,
            onSelect: () => setAction({ mode: "remove", selected }),
          },
        ]}
      />
    );
  };
  return (
    <section id="task-relations" className={s.section} aria-label="Связанные задачи">
      <div className={s.heading}>
        <h2>Связанные задачи</h2>
        <div className={s.headingActions}>
          {task.queue && can(task, "create_subtask") && (
            <Link
              className={s.subtle}
              to={getTaskCreateRoute({ queueId: task.queue.queue_id, parentTaskId: task.task_id })}
            >
              + Создать подзадачу
            </Link>
          )}
          {(canAdd || parentEditable) && (
            <button
              type="button"
              className={s.subtle}
              onClick={() => setEditing(true)}
              aria-label="Добавить связь"
            >
              + Добавить связь
            </button>
          )}
        </div>
      </div>
      {!!blocked.length && (
        <p className={s.notice}>
          Есть незавершённые зависимости: {blocked.map((link) => link.task.task_key).join(", ")}.
          Рабочий статус можно менять независимо.
        </p>
      )}
      <div className={s.relationGroups}>
        <div className={s.relationGroup}>
          <h3>Родительская задача</h3>
          <div className={s.relationRow}>
            {task.parent_task ? (
              <>
                <Link className={s.taskLink} to={getTaskRoute(task.parent_task)}>
                  <strong>{task.parent_task.task_key}</strong>
                  <span>{task.parent_task.title}</span>
                </Link>
                {task.parent_task.can_manage_relation &&
                  renderMenu({ relation: "parent", target: task.parent_task })}
              </>
            ) : (
              <span className={s.hint}>
                {task.parent_task_unavailable ? "Недоступна" : "Не выбрана"}
              </span>
            )}
            {parentEditable && (
              <button type="button" className={s.subtle} onClick={onEditParent}>
                Изменить родительскую задачу
              </button>
            )}
          </div>
        </div>
        {!!task.children?.length && (
          <div className={s.relationGroup}>
            <h3>Подзадачи</h3>
            <ul className={s.relationList}>
              {task.children.map((child) => (
                <li className={s.relationRow} key={child.task_id}>
                  <TaskReference task={child} />
                  {child.can_manage_relation && renderMenu({ relation: "child", target: child })}
                </li>
              ))}
            </ul>
          </div>
        )}
        {(Object.keys(relationNames) as TaskLinkKind[]).map((kind) => {
          const group = links.filter((link) => link.kind === kind);
          return (
            !!group.length && (
              <div className={s.relationGroup} key={kind}>
                <h3>{relationNames[kind]}</h3>
                <ul className={s.relationList}>
                  {group.map((link) => (
                    <li className={s.relationRow} key={link.link_id}>
                      <TaskReference task={link.task} />
                      {canRemove &&
                        !link.managed &&
                        renderMenu({
                          relation: "link",
                          target: link.task,
                          kind: link.kind,
                          linkId: link.link_id,
                        })}
                    </li>
                  ))}
                </ul>
              </div>
            )
          );
        })}
      </div>
      {action && <RelationEditor task={task} action={action} onClose={() => setAction(null)} />}
      {editing && (canAdd || parentEditable || linkHold.held) && (
        <UnsavedChangesScope>
          <LinkEditor
            task={task}
            onSend={linkHold.hold}
            onClose={() => {
              setEditing(false);
              linkHold.release();
            }}
          />
        </UnsavedChangesScope>
      )}
    </section>
  );
}
function RelationEditor({
  task,
  action,
  onClose,
}: {
  task: Task;
  action: RelationAction;
  onClose: () => void;
}) {
  const { mode, selected } = action;
  const choices = replacementKinds(task, selected);
  const [kind, setKind] = useState<LinkChoice>(choices[0] ?? "related");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const { refresh } = useWorkspaceActions(),
    run = useTaskCommand(task);
  const savingKind = mode === "change" ? kind : null;
  const apply = async () => {
    setBusy(true);
    setError("");
    try {
      await run((expected) =>
        tasksApi.changeRelation(task.task_id, {
          expected_revision: expected,
          target_task_id: selected.target.task_id,
          relation: selected.relation,
          link_id: selected.relation === "link" ? selected.linkId : undefined,
          kind: savingKind,
        }),
      );
      onClose();
    } catch (failure) {
      setError(userMessage(failure));
      await refresh();
    } finally {
      setBusy(false);
    }
  };
  return (
    <TrackerTaskDialog
      title={mode === "remove" ? "Удалить связь?" : "Изменить тип связи"}
      onClose={onClose}
      busy={busy}
    >
      <p>
        <strong>{selected.target.task_key}</strong> · {selected.target.title}
      </p>
      {mode === "remove" ? (
        <p className={s.hint}>Связанная задача останется в своей очереди.</p>
      ) : (
        <KindCards
          choices={choices}
          value={kind}
          unavailable={{}}
          disabled={busy}
          onChange={setKind}
        />
      )}
      {error && (
        <p role="alert" className={w.error}>
          {error}
        </p>
      )}
      <div className={s.relationDialogActions}>
        <button type="button" className={s.subtle} onClick={onClose} disabled={busy}>
          Отмена
        </button>
        <button
          type="button"
          className={mode === "remove" ? `${w.button} ${w.danger}` : w.button}
          disabled={busy || (mode === "change" && !choices.includes(kind))}
          onClick={() => {
            void apply();
          }}
        >
          {mode === "remove" ? "Удалить связь" : "Сохранить"}
        </button>
      </div>
    </TrackerTaskDialog>
  );
}
function LinkEditor({
  task,
  onClose,
  onSend,
}: {
  task: Task;
  onClose: () => void;
  onSend?: () => void;
}) {
  const [kind, setKind] = useState<LinkChoice>("related"),
    [target, setTarget] = useState(""),
    [busy, setBusy] = useState(false);
  const { refresh } = useWorkspaceActions(),
    save = useTaskFormCommand(task.task_id, onSend),
    reasonId = useId();
  const type = task.task_type ?? "task",
    allowed = canAddTaskLink(task),
    hasEpic = task.links?.some((link) => link.kind === "epic");
  const choices = (Object.keys(kindChoices) as LinkChoice[]).filter((key) =>
    key === "parent"
      ? can(task, "edit_task")
      : allowed &&
        (key === "epic" ? type === "task" : key === "epic_member" ? type === "epic" : true),
  );
  // A held dialog (useDialogHold) whose rights are gone keeps the chosen kind and target in sight.
  const actualKind = choices.includes(kind) ? kind : (choices[0] ?? kind),
    targetType: TaskType | undefined =
      actualKind === "epic" ? "epic" : actualKind === "epic_member" ? "task" : undefined;
  const acrossSeasons = actualKind === "related" && isFeedbackQueue(task.queue?.key);
  // A chosen epic dims «Входит в эпик» with the reason below; a held dialog without rights dims the kind it keeps.
  const epicTaken = !!hasEpic && type === "task",
    unavailable: Partial<Record<LinkChoice, string>> = !choices.length
      ? { [actualKind]: "" }
      : epicTaken
        ? { epic: reasonId }
        : {};
  return (
    <TrackerTaskDialog title="Добавить связь" onClose={onClose} busy={busy}>
      <ActionForm
        fields={[]}
        revision={task.revision}
        record={`task:${task.task_id}`}
        externalState={{ kind: actualKind, target }}
        savedExternalState={{
          kind: choices.includes("related") ? "related" : choices[0],
          target: "",
        }}
        onReplaceWithSaved={() => {
          setKind(choices.includes("related") ? "related" : choices[0]);
          setTarget("");
        }}
        onConflict={refresh}
        submitLabel="Добавить связь"
        actions={
          allowed && !busy ? (
            <Link className={w.button} to={getTaskCreateRoute({ relatedTaskId: task.task_id })}>
              Создать новую задачу
            </Link>
          ) : undefined
        }
        onSubmit={async (_, expectedRevision) => {
          if (!target) throw Error("Выберите доступную задачу для связи");
          setBusy(true);
          try {
            const saved = await save(expectedRevision!, (expected) =>
              actualKind === "parent"
                ? tasksApi.update(task.task_id, {
                    expected_revision: expected,
                    parent_task_id: target,
                  })
                : tasksApi.addLink(task.task_id, {
                    expected_revision: expected,
                    target_task_id: target,
                    kind: actualKind,
                  }),
            );
            onClose();
            return saved;
          } finally {
            setBusy(false);
          }
        }}
      >
        <KindCards
          choices={choices.length ? choices : [actualKind]}
          value={actualKind}
          unavailable={unavailable}
          disabled={busy}
          onChange={(value) => {
            setKind(value);
            setTarget("");
          }}
        />
        <TrackerParentSelector
          key={`${actualKind}:${targetType ?? "any"}`}
          value={target}
          onChange={setTarget}
          taskId={task.task_id}
          seasonId={acrossSeasons ? undefined : task.season_id}
          taskType={targetType}
          excludeBacklog={actualKind === "parent"}
          label="Связанная задача"
          disabled={busy}
        />
        {epicTaken && (
          <p id={reasonId} className={s.hint}>
            У задачи уже выбран эпик. Чтобы заменить его, сначала удалите прежнюю связь.
          </p>
        )}
      </ActionForm>
    </TrackerTaskDialog>
  );
}
/** The kinds of link as radio cards (owner 2026-11-08, В1, variant Б): every kind the task's type allows at once,
 *  each with its line of explanation. A kind in `unavailable` stays in sight, dimmed, and cannot be chosen; its
 *  value is the id of the element saying why ("" when none does). */
function KindCards({
  choices,
  value,
  unavailable,
  disabled,
  onChange,
}: {
  choices: LinkChoice[];
  value: LinkChoice;
  unavailable: Partial<Record<LinkChoice, string>>;
  disabled: boolean;
  onChange: (kind: LinkChoice) => void;
}) {
  const id = useId();
  return (
    <fieldset className={s.kindCards} disabled={disabled}>
      <legend>Тип связи</legend>
      <div className={s.kindGrid}>
        {choices.map((key) => {
          const why = unavailable[key],
            off = why !== undefined,
            help = `${id}-${key}-help`;
          return (
            <label className={s.kindCard} key={key} data-unavailable={off || undefined}>
              <input
                type="radio"
                name="relation_kind"
                value={key}
                checked={value === key}
                disabled={off}
                aria-labelledby={`${id}-${key}`}
                aria-describedby={why ? `${help} ${why}` : help}
                onChange={() => onChange(key)}
              />
              <span id={`${id}-${key}`} className={s.kindName}>
                {kindChoices[key]}
              </span>
              <span id={help} className={s.kindHelp}>
                {kindHelp[key]}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
