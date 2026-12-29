import { practiceMode } from "../../utils/demoData";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Task } from "../../utils/api/contract";
import { kkrApi, type AccountingBatch, type AccountingRow, type AccountingSave } from "../../utils/api/kkr.api";
import { userMessage } from "../../utils/api/messages";
import { can } from "../../utils/session";
import { useDebouncedValue } from "../../utils/hooks/useDebouncedValue";
import { displayTaskDate, taskDateChanged, taskDateDraft, toTaskDateUtc } from "../../utils/dates";
import {
  profileFeaturesApi,
  type KkrTemplate,
  type TemplateSelection,
} from "../../utils/api/profileFeatures.api";
import { ApiError, normalizeApiError } from "../../utils/api/request";
import { keys } from "../../utils/api/queryKeys";
import { TaskDateField } from "../../pages/Workspace/TaskDateField";
import { CriteriaGroup } from "./CriteriaGroup";
import { OwnTaskStartForm } from "./OwnTaskStartForm";
import {
  templateRefused,
  useFittingTemplates,
  type TemplateTarget,
} from "../../utils/kkrTemplates";
import { useGuardedAction, useUnsavedChanges } from "./unsavedChangesHooks";
import { KkrExecutors } from "./KkrExecutors";
import { QueryState, Empty } from "./WorkspaceUI";
import s from "./AssessmentPanel.module.css";
import w from "./Workspace.module.css";
import u from "./UnifiedKkrEditor.module.css";

const savedNotice = "ККР сохранён";
const startKkrHint =
  "Для надбавки за срочность используется плановое начало. Если оно не указано, берётся дата создания задачи.";

/** The KKR window's form. Its bar at the window's bottom holds «Закрыть» and «Сохранить ККР» (owner A2);
 *  «Закрыть», ✕, Escape and the backdrop close the window through the unsaved-changes guard (A3). */
export function UnifiedKkrEditor({ task, onClose }: { task: Task; onClose?: () => void }) {
  const query = useQuery({
    queryKey: ["accounting-batch", task.task_id],
    queryFn: () => kkrApi.batch(task.task_id),
    enabled: can(task, "view_assessment_inputs"),
  });
  if (!can(task, "view_assessment_inputs"))
    return <Empty>Учёт ККР доступен уполномоченным руководителям.</Empty>;
  return (
    <QueryState loading={query.isLoading} error={query.error} retry={() => void query.refetch()}>
      {query.data && (
        <BatchEditor
          task={task}
          saved={query.data}
          onClose={onClose}
          target={
            task.scope.kind === "queue"
              ? { kind: "chair", id: null }
              : { kind: task.scope.kind, id: task.scope.id }
          }
        />
      )}
    </QueryState>
  );
}
function accountingCommand(
  batch: AccountingBatch,
  baseline: AccountingBatch,
  original: ReadonlyMap<string, AccountingRow>,
): AccountingSave {
  const corrections = can(baseline, "edit_assessment_completion");
  return {
    expected_public_revision: baseline.public_revision,
    expected_revision: baseline.revision,
    criteria: batch.criteria,
    assignments: batch.assignments.map((row) => ({
      assignment_id: row.assignment_id,
      expected_revision: row.revision,
      hours: row.hours,
      evaluation: row.evaluation,
      excluded: row.excluded,
      ...(row.effective_completed_at &&
      (batch.historical_entry ||
        (corrections &&
          !row.excluded &&
          (row.evaluation === 1 || row.evaluation === 1.5) &&
          row.effective_completed_at !== original.get(row.assignment_id)?.effective_completed_at))
        ? { effective_completed_at: row.effective_completed_at }
        : {}),
    })),
  };
}

function BatchEditor({
  task,
  saved,
  target,
  onClose,
}: {
  task: Task;
  saved: AccountingBatch;
  target: TemplateTarget;
  onClose?: () => void;
}) {
  const { task_id: taskId, season_id: seasonId } = task;
  const formId = useId(),
    leave = useGuardedAction(),
    message = useRef<HTMLDivElement>(null);
  const client = useQueryClient();
  const [template, setTemplate] = useState<TemplateSelection | null>(null);
  const templates = useQuery({
    queryKey: ["kkrTemplates"],
    queryFn: profileFeaturesApi.templates,
    enabled: can(saved, "edit_assessment_inputs"),
  });
  // Only templates the server takes for this task's team (B3).
  const offered = useFittingTemplates(templates.data?.items, target);
  const [draft, setDraft] = useState(saved),
    [baseline, setBaseline] = useState(saved),
    [reason, setReason] = useState(""),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false);
  // The code of a save refused because of its template: it offers to save without it (B6).
  const [refusal, setRefusal] = useState("");
  const editable = can(saved, "edit_assessment_inputs");
  const initialStart = taskDateDraft(
    baseline.starts_at ?? baseline.created_at,
    baseline.starts_all_day,
  );
  const initialDeadline = taskDateDraft(baseline.deadline_at, baseline.deadline_all_day);
  const [dates, setDates] = useState<{
    start?: typeof initialStart;
    deadline?: typeof initialDeadline;
  }>({});
  useEffect(() => {
    if (!practiceMode) return;
    function example(e: Event) {
      const what = (e as CustomEvent).detail;
      if (what === "criteria" || what === "correct")
        setDraft((v) => ({
          ...v,
          criteria: {
            ...v.criteria,
            creative: true,
            ...(what === "correct" ? { external_communication: true } : {}),
          },
        }));
      if (what === "hours" || what === "grades" || what === "omit" || what === "note")
        setDraft((v) => ({
          ...v,
          assignments: v.assignments.map((row, i) => {
            if (what === "hours") return { ...row, hours: [2, 1.5, 1][i] ?? 1 };
            if (what === "grades")
              return { ...row, evaluation: i === 0 ? (1.5 as const) : (1 as const) };
            if (what === "note" && !i)
              return {
                ...row,
                comment:
                  "Сама придумала и нарисовала карту аудиторий. Она получилась настолько понятной, что её взяли для навигации на всех площадках.",
              };
            if (what === "omit" && i === 2) return { ...row, excluded: true };
            return row;
          }),
        }));
      if (what === "dates") {
        const when = (n: number) => ({
          value: new Date(Date.now() + n * 86400000).toISOString().slice(0, 10),
          allDay: true,
        });
        setDates({ start: when(-1), deadline: when(4) });
        setReason("Начали вчера, а публикацию перенесли на три дня раньше.");
      }
    }
    window.addEventListener("kkr-example", example);
    return () => window.removeEventListener("kkr-example", example);
  }, []);
  const start = dates.start ?? initialStart;
  const deadline = dates.deadline ?? initialDeadline;
  const startChanged = taskDateChanged(start, initialStart);
  const deadlineChanged = taskDateChanged(deadline, initialDeadline);
  const datesChanged = startChanged || deadlineChanged;
  const issueAt = startChanged
    ? (toTaskDateUtc(start.value, start.allDay) ?? baseline.created_at)
    : (baseline.starts_at ?? baseline.created_at);
  // Creation timestamps may include seconds hidden by the minute-precision inputs.
  const dueAt = !deadlineChanged
    ? baseline.deadline_at
    : !deadline.allDay && !start.allDay && deadline.value && deadline.value === start.value
      ? issueAt
      : toTaskDateUtc(deadline.value, deadline.allDay, true);
  const dateError =
    deadlineChanged && !dueAt
      ? "Укажите дедлайн."
      : datesChanged && issueAt && dueAt && Date.parse(issueAt) > Date.parse(dueAt)
        ? "Дедлайн не может быть раньше даты начала."
        : "";
  const original = useMemo(
    () => new Map(baseline.assignments.map((row) => [row.assignment_id, row])),
    [baseline.assignments],
  );
  const baselineJson = useMemo(() => JSON.stringify(baseline), [baseline]);
  const draftChanged = useMemo(
    () => draft !== baseline && JSON.stringify(draft) !== baselineJson,
    [draft, baseline, baselineJson],
  );
  const baselineScore = useMemo(
    () => JSON.stringify(accountingCommand(baseline, baseline, original)),
    [baseline, original],
  );
  const dirty = datesChanged || draftChanged || !!reason || !!template;
  const stale =
    saved.revision !== baseline.revision ||
    saved.public_revision !== baseline.public_revision ||
    saved.assignments.length !== original.size ||
    saved.assignments.some((row) => original.get(row.assignment_id)?.revision !== row.revision);
  if (stale && !dirty && !busy) {
    setDraft(saved);
    setBaseline(saved);
    setDates({});
  }
  const command = accountingCommand(draft, baseline, original);
  if (datesChanged)
    command.dates = {
      ...(startChanged
        ? {
            starts_at: toTaskDateUtc(start.value, start.allDay),
            starts_all_day: !!start.value && start.allDay,
          }
        : {}),
      ...(deadlineChanged ? { deadline_at: dueAt, deadline_all_day: deadline.allDay } : {}),
    };
  const scoreSignature = JSON.stringify(command);
  const scoresChanged = scoreSignature !== baselineScore;
  const previewSignature = editable && !stale && !dateError && scoresChanged ? scoreSignature : "";
  const settledSignature = useDebouncedValue(previewSignature);
  const showPreview = !!previewSignature && settledSignature === previewSignature;
  const preview = useQuery({
    queryKey: ["accounting-batch", taskId, "preview", settledSignature],
    queryFn: ({ signal }) => kkrApi.previewBatch(taskId, command, signal),
    enabled: showPreview,
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });
  const scoreRows = scoresChanged
    ? showPreview && !preview.isError
      ? (preview.data?.assignments ?? [])
      : []
    : draft.assignments;
  const scores = new Map(scoreRows.map((row) => [row.assignment_id, row]));
  const correctingDate =
    !baseline.historical_entry && command.assignments.some((row) => row.effective_completed_at);
  const needsReason = saved.season_closed || correctingDate || datesChanged;
  const completion = saved.completion_at ?? saved.closed_at;
  const save = async (withoutTemplate = false) => {
    if (busy || !editable || stale) return false;
    if (dateError) {
      setError(dateError);
      return false;
    }
    if (needsReason && !reason.trim()) {
      setError("Укажите причину исправления.");
      return false;
    }
    const applied = withoutTemplate ? null : template;
    if (withoutTemplate) setTemplate(null);
    setError("");
    setNotice("");
    setRefusal("");
    setBusy(true);
    try {
      const comments = new Map(draft.assignments.map((row) => [row.assignment_id, row.comment]));
      const value = await kkrApi.saveBatch(taskId, {
        ...command,
        reason: needsReason ? reason.trim() : undefined,
        ...(applied ? { template_selection: applied } : {}),
        assignments: command.assignments.map((row) => {
          const comment = comments.get(row.assignment_id);
          return comment === original.get(row.assignment_id)?.comment
            ? row
            : { ...row, comment: comment || null };
        }),
      });
      setDraft(value);
      setBaseline(value);
      setDates({});
      setReason("");
      setTemplate(null);
      client.setQueryData(["accounting-batch", taskId], value);
      await Promise.all([
        ...(datesChanged
          ? [["tasks"], ["calendar"], ["history", "task", taskId]].map((queryKey) =>
              client.invalidateQueries({ queryKey }),
            )
          : []),
        client.invalidateQueries({ queryKey: ["summary"] }),
        client.invalidateQueries({ queryKey: ["assessments"] }),
        client.invalidateQueries({ queryKey: ["season-statistics"] }),
        client.invalidateQueries({ queryKey: ["kkr-control"] }),
        client.invalidateQueries({ queryKey: ["kkr-history"] }),
        client.invalidateQueries({ queryKey: keys.blockKkr }),
        client.invalidateQueries({ queryKey: keys.eventKkr }),
        client.invalidateQueries({ queryKey: ["history", "assignment"] }),
        client.invalidateQueries({ queryKey: ["summaryVersions"] }),
      ]);
      setNotice(savedNotice);
      return true;
    } catch (e) {
      setError(userMessage(e));
      if (templateRefused(e)) setRefusal(normalizeApiError(e).code);
      return false;
    } finally {
      setBusy(false);
    }
  };
  useUnsavedChanges({
    dirty,
    busy,
    label: "ККР задачи",
    save: () => save(),
    discard: () => {
      setDraft(saved);
      setBaseline(saved);
      setDates({});
      setReason("");
      setTemplate(null);
      setRefusal("");
    },
  });
  /** The template's values in the draft; executors' exclusions and the reason stay. */
  const apply = async (chosen: KkrTemplate) => {
    const result = await profileFeaturesApi.prepare(chosen);
    setTemplate(result.selection);
    setDraft((value) => ({
      ...value,
      criteria: result.values.criteria,
      assignments: value.assignments.map((row) => ({
        ...row,
        hours: result.values.hours,
        evaluation: result.values.evaluation,
      })),
    }));
  };
  const reapply = async () => {
    if (!template) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const list = await client.fetchQuery({
        queryKey: ["kkrTemplates"],
        queryFn: profileFeaturesApi.templates,
        staleTime: 0,
      });
      const current = list.items.find((item) => item.template_id === template.template_id);
      if (!current || current.archived)
        throw current
          ? new ApiError("Шаблон в архиве", 409, "template_archived")
          : new ApiError("Шаблон недоступен", 404, "template_unavailable");
      await apply(current);
      setRefusal("");
      setNotice("Шаблон подставлен заново. Проверьте поля и сохраните.");
    } catch (e) {
      setError(userMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const patch = (id: string, values: Partial<AccountingBatch["assignments"][number]>) =>
    setDraft((value) => ({
      ...value,
      assignments: value.assignments.map((row) =>
        row.assignment_id === id ? { ...row, ...values } : row,
      ),
    }));
  // The outcome of a save stands above the bar: the window scrolls to it when the bar was pressed further up.
  useEffect(() => {
    if (notice || error) message.current?.scrollIntoView?.({ block: "nearest" });
  }, [notice, error]);
  return (
    <section className={u.batch} data-kkr-editor="">
      <form
        id={formId}
        className={s.unified}
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {saved.historical_entry ? (
          <p className={w.muted}>
            Задача внесена задним числом. Укажите фактическую дату завершения для каждого
            исполнителя с положительной оценкой.
          </p>
        ) : (
          <p className={w.muted}>
            Дата выполнения по умолчанию — {completion ? displayTaskDate(completion, true) : "—"}.
            {!saved.closed_at
              ? " У прежней закрытой задачи дата закрытия не зафиксирована. Сохраняется известная расчётная дата."
              : " Берётся последний переход в статус «Выполнена». Если его не было, используется дата закрытия."}
            {can(saved, "edit_assessment_completion") &&
              " Для каждого исполнителя можно указать фактическую дату с причиной исправления."}
          </p>
        )}
        {saved.season_closed && (
          <p className={w.warning}>
            Закрытый сезон: исправление создаст новую версию итогов. Укажите причину.
          </p>
        )}
        {stale && (
          <p className={w.warning}>
            {"Данные изменились. "}
            <button
              type="button"
              className={w.button}
              onClick={() => {
                setDraft(saved);
                setBaseline(saved);
                setDates({});
                setReason("");
              }}
            >
              Загрузить сохранённые
            </button>
          </p>
        )}
        {editable && offered.length > 0 && (
          <label className={`${w.field} ${s.templateField}`}>
            Применить шаблон
            <select
              aria-label="Шаблон ККР"
              value={template?.template_id ?? ""}
              disabled={busy || stale}
              onChange={(event) => {
                const chosen = offered.find((item) => item.template_id === event.target.value);
                if (!chosen) {
                  setTemplate(null);
                  return;
                }
                setBusy(true);
                setRefusal("");
                void apply(chosen)
                  .catch((e) => setError(userMessage(e)))
                  .finally(() => setBusy(false));
              }}
            >
              <option value="">Выберите шаблон</option>
              {offered.map((item) => (
                <option key={item.template_id} value={item.template_id}>
                  {item.values.title}
                </option>
              ))}
            </select>
          </label>
        )}
        <CriteriaGroup
          seasonId={seasonId}
          legend="Общие признаки задачи"
          disabled={!editable || busy || stale}
          checked={(key) => draft.criteria[key]}
          onChange={(key, on) =>
            setDraft((value) => ({ ...value, criteria: { ...value.criteria, [key]: on } }))
          }
        />
        <KkrExecutors
          rows={draft.assignments}
          scores={scores}
          baseline={datesChanged ? { ...baseline, completion_min: issueAt } : baseline}
          historical={
            saved.historical_entry
              ? { min: saved.assigned_at, max: saved.closed_at ?? new Date().toISOString() }
              : undefined
          }
          disabled={!editable || busy || stale}
          onPatch={patch}
          onFill={
            editable
              ? (hours, evaluation) =>
                  setDraft((value) => ({
                    ...value,
                    assignments: value.assignments.map((row) =>
                      row.excluded ? row : { ...row, hours, evaluation },
                    ),
                  }))
              : undefined
          }
        />
        {showPreview && preview.isError && (
          <p className={w.error} role="status">
            {"Не удалось показать расчёт ККР. "}
            <button type="button" className={w.button} onClick={() => void preview.refetch()}>
              Повторить расчёт
            </button>
          </p>
        )}
        {editable && (
          <details>
            <summary>Изменить даты задачи</summary>
            <p className={w.muted}>
              Дата начала считается датой выдачи для ККР. Обе даты сохранятся вместе с оценками.
            </p>
            <div className={w.row}>
              <TaskDateField
                name="starts_at"
                label="Дата начала, МСК"
                {...start}
                disabled={busy || stale}
                onChange={(value, allDay) =>
                  setDates((prev) => ({ ...prev, start: { value, allDay } }))
                }
              />
              <TaskDateField
                name="deadline_at"
                label="Дедлайн, МСК"
                {...deadline}
                end
                disabled={busy || stale}
                onChange={(value, allDay) =>
                  setDates((prev) => ({ ...prev, deadline: { value, allDay } }))
                }
              />
            </div>
          </details>
        )}
        {dateError && (
          <p className={w.error} role="alert">
            {dateError}
          </p>
        )}
        {needsReason && editable && (
          <label className={w.field}>
            {datesChanged
              ? "Причина изменения дат"
              : correctingDate
                ? "Причина исправления даты выполнения"
                : "Причина исправления"}
            <textarea
              required
              name="completion_reason"
              placeholder={
                correctingDate ? "Например, отчёт сдали вовремя, но отметили позже" : undefined
              }
              value={reason}
              disabled={busy || stale}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
        )}
        {(notice || error) && (
          <div ref={message} className={u.messages}>
            {notice && <p role="status" data-kkr-saved={notice === savedNotice || undefined}>{notice}</p>}
            {error && (
              <div className={w.error} role="alert">
                {error}
                {refusal && editable && (
                  <div className={w.row}>
                    <button
                      type="button"
                      className={w.button}
                      disabled={busy || stale}
                      onClick={() => void save(true)}
                    >
                      Сохранить без шаблона
                    </button>
                    {refusal === "template_changed" && template && (
                      <button
                        type="button"
                        className={w.button}
                        disabled={busy || stale}
                        onClick={() => void reapply()}
                      >
                        Подставить заново
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </form>
      {!editable && can(task, "edit_own_task_start") && (
        <details>
          <summary>Изменить даты задачи</summary>
          <p className={w.muted}>{startKkrHint}</p>
          <OwnTaskStartForm task={task} />
        </details>
      )}
      {(onClose || editable) && (
        <div className={u.footer}>
          {onClose && (
            <button
              type="button"
              className={w.button}
              disabled={busy}
              onClick={() => leave(onClose)}
            >
              Закрыть
            </button>
          )}
          {editable && (
            <button
              type="submit"
              form={formId}
              className={`${w.button} ${w.primary}`}
              disabled={busy || stale || !!dateError}
            >
              {busy ? "Сохраняем…" : "Сохранить ККР"}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
