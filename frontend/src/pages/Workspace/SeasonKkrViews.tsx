import { useEffect, useState, useRef, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { membershipApi } from "../../utils/api/membership.api";
import { kkrApi, type AccountingStatistic, type KkrControl } from "../../utils/api/kkr.api";
import type { SeasonSummary } from "../../utils/api/contract";
import { getTaskRoute } from "../../utils/routes";
import { userMessage } from "../../utils/api/messages";
import { normalizeApiError } from "../../utils/api/request";
import { AnchoredPopover } from "../../components/Workspace/AnchoredPopover";
import {
  useUnsavedChanges,
  useGuardedAction,
} from "../../components/Workspace/unsavedChangesHooks";
import { EntityPicker } from "../../components/Workspace/EntityPicker";
import { UserChip } from "../../components/Workspace/UserChip";
import { QueryState, Empty, Glyph } from "../../components/Workspace/WorkspaceUI";
import { DecisionBadges } from "./SummaryTable";
import u from "./SeasonWorkspace.module.css";
import w from "../../components/Workspace/Workspace.module.css";
const n = (value: number | null) =>
  value === null ? "—" : new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(value);

type StatisticsGroup = { id: string; title: string; rows: AccountingStatistic[] };

function statisticsGroups(items: AccountingStatistic[]) {
  const blocks: StatisticsGroup = { id: "block", title: "Блоки", rows: [] };
  const chair: StatisticsGroup = { id: "chair", title: "Председатель", rows: [] };
  const other: StatisticsGroup = { id: "other", title: "Другие мероприятия", rows: [] };
  const events = items
    .filter((row) => row.source_kind === "event")
    .map((row) => ({
      id: `event:${row.source_id}`,
      title: row.title,
      rows: [row],
    }));
  for (const row of items) {
    if (row.source_kind === "block") blocks.rows.push(row);
    else if (row.source_kind === "chair" || row.source_kind === "chair_merit") chair.rows.push(row);
    else if (row.source_kind !== "event") {
      // Older approved snapshots only kept the parent title for subevents.
      const id = row.source_kind === "head_merit" ? row.source_id : row.parent_id;
      const matches = events.filter((group) =>
        id ? group.id === `event:${id}` : group.title === row.parent_title,
      );
      (matches.length === 1 ? matches[0] : other).rows.push(row);
    }
  }
  return [blocks, ...events, other, chair].filter((group) => group.rows.length);
}

export function SeasonStatistics({
  seasonId,
  summary,
}: {
  seasonId: string;
  summary?: SeasonSummary;
}) {
  const query = useQuery({
    queryKey: ["season-statistics", seasonId],
    queryFn: () => kkrApi.statistics(seasonId),
  });
  const [tab, setTab] = useState("block");
  const [active, setActive] = useState<string | null>(null);
  const guard = useGuardedAction();
  const groups = statisticsGroups(query.data?.items ?? []);
  const current = groups.find((group) => group.id === tab) ?? groups[0];

  return (
    <section className={u.stack}>
      <div className={u.chartModes} role="group" aria-label="Источники ККР">
        {groups.map((group) => (
          <button
            key={group.id}
            type="button"
            aria-pressed={current === group}
            onClick={() =>
              guard(() => {
                setActive(null);
                setTab(group.id);
              })
            }
          >
            {group.title}
          </button>
        ))}
      </div>
      <QueryState loading={query.isLoading} error={query.error} retry={() => void query.refetch()}>
        {current && (
          <div className={u.summaryWrap} key={current.id}>
            <table className={`${u.summaryTable} ${u.statisticsTable}`} aria-label={current.title}>
              <thead>
                <tr>
                  {[
                    "Источник",
                    "Коэффициент",
                    "Задач",
                    "Организаторов",
                    "Задач / организатора",
                    "Средний ККР",
                    "Часов / задачу",
                  ].map((label) => (
                    <th key={label} scope="col">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {current.rows.map((row) => {
                  const key = row.source_kind + ":" + row.source_id;
                  return (
                    <tr key={key}>
                      <td>
                        {row.title}
                        {current.id === "other" && row.parent_title && (
                          <small className={u.statisticsParent}>{row.parent_title}</small>
                        )}
                      </td>
                      <td>
                        {row.capabilities.includes("edit_coefficient") ? (
                          <CoefficientInput
                            row={row}
                            seasonId={seasonId}
                            summary={summary}
                            closed={query.data?.preliminary === false}
                            open={active === key}
                            onOpen={() =>
                              active && active !== key
                                ? guard(() => setActive(key))
                                : setActive(key)
                            }
                            onClose={() => setActive(null)}
                          />
                        ) : (
                          n(row.value)
                        )}
                      </td>
                      <td>{n(row.task_count)}</td>
                      <td>{n(row.people_count)}</td>
                      <td>{n(row.tasks_per_person)}</td>
                      <td>{n(row.mean_kkr)}</td>
                      <td>{n(row.mean_person_hours)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </QueryState>
    </section>
  );
}
type CoefficientDraft = {
  value: string;
  revision: number;
  baseline: number;
  summaryVersion?: number;
};
/** Above this a coefficient is more often a typo than a weight: it is saved only after an explicit answer (owner 2026-10-31, SE-26). */
const LARGE_COEFFICIENT = 10,
  largeWarning = `Коэффициент больше ${LARGE_COEFFICIENT} — проверьте, нет ли опечатки`;
function CoefficientInput({
  row,
  seasonId,
  summary,
  closed,
  open,
  onOpen,
  onClose,
}: {
  row: AccountingStatistic;
  seasonId: string;
  summary?: SeasonSummary;
  closed: boolean;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}) {
  const client = useQueryClient(),
    leave = useGuardedAction(),
    anchor = useRef<HTMLInputElement>(null),
    saving = useRef(false),
    skipBlur = useRef(false),
    adopted = useRef(false);
  const [draft, setDraft] = useState<CoefficientDraft | null>(null),
    [reason, setReason] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [conflict, setConflict] = useState(false);
  const stale =
    !!draft &&
    (draft.revision !== row.revision || (closed && draft.summaryVersion !== summary?.version));
  const dirty = !!draft && (draft.value !== String(draft.baseline) || !!reason);
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ["summary", seasonId] }),
      client.invalidateQueries({ queryKey: ["season-statistics", seasonId] }),
    ]);
  const discard = () => {
    setDraft(null);
    setReason("");
    setError("");
    setConflict(false);
    onClose();
  };
  const save = async (selected = draft, adopt = false, confirmed = false): Promise<boolean> => {
    if (saving.current || !selected) return false;
    if (
      !selected.value.trim() ||
      !Number.isFinite(Number(selected.value)) ||
      Number(selected.value) < 0
    ) {
      setError("Введите конечный неотрицательный коэффициент");
      return false;
    }
    if (Number(selected.value) === selected.baseline && !reason) {
      setDraft(null);
      setError("");
      return true;
    }
    if (!adopt && (stale || conflict)) {
      setConflict(true);
      setError(
        "Коэффициент или итоги изменились. Проверьте актуальное значение перед повторным сохранением.",
      );
      return false;
    }
    if (closed && !summary) {
      setError("Дождитесь загрузки версии итогов");
      return false;
    }
    // Blur and Enter save an open season's value at once; a large one waits in the popover for «Сохранить».
    if (!closed && !confirmed && Number(selected.value) > LARGE_COEFFICIENT) {
      adopted.current = adopt;
      if (!open) onOpen();
      return false;
    }
    if (closed && !reason.trim()) {
      onOpen();
      return false;
    }
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      const saved = await kkrApi.coefficient(seasonId, {
        source_kind: row.source_kind,
        source_id: row.source_id,
        value: Number(selected.value),
        expected_revision: adopt ? row.revision : selected.revision,
        ...(closed
          ? {
              reason: reason.trim(),
              expected_summary_version: adopt ? summary!.version : selected.summaryVersion,
            }
          : {}),
      });
      client.setQueryData<Awaited<ReturnType<typeof kkrApi.statistics>>>(
        ["season-statistics", seasonId],
        (old) =>
          old
            ? {
                ...old,
                items: old.items.map((item) =>
                  item.source_kind === saved.source_kind && item.source_id === saved.source_id
                    ? { ...item, ...saved }
                    : item,
                ),
              }
            : old,
      );
      setDraft(null);
      setReason("");
      setConflict(false);
      onClose();
      await Promise.all([
        refresh(),
        client.invalidateQueries({ queryKey: ["kkr-history"] }),
        client.invalidateQueries({ queryKey: ["masterBonuses", seasonId] }),
        client.invalidateQueries({ queryKey: ["block-kkr"] }),
        client.invalidateQueries({ queryKey: ["event-kkr"] }),
      ]);
      return true;
    } catch (e) {
      setError(userMessage(e));
      if (normalizeApiError(e).code === "revision_conflict") {
        setConflict(true);
        await refresh();
      }
      return false;
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  useUnsavedChanges({ dirty, busy, label: `Коэффициент: ${row.title}`, save, discard });
  const large = !!draft && Number(draft.value) > LARGE_COEFFICIENT,
    cancel = closed ? () => leave(discard) : discard;
  const conflictActions = (conflict || stale) && (
    <div className={u.coefficientConflict}>
      <span>Актуальное значение: {n(row.value)}</span>
      <button type="button" disabled={busy} onClick={() => void refresh()}>
        Обновить данные
      </button>
      <button type="button" disabled={busy} onClick={() => void save(draft, true, open)}>
        Сохранить мой ввод с обновлённой версией
      </button>
    </div>
  );
  return (
    <div className={u.coefficientField}>
      <input
        ref={anchor}
        type="number"
        min="0"
        step="any"
        inputMode="decimal"
        aria-label={`Коэффициент: ${row.title}`}
        aria-invalid={!!error}
        aria-busy={busy}
        value={draft?.value ?? String(row.value)}
        disabled={busy}
        onChange={(event) => {
          setError("");
          setDraft((previous) => ({
            ...(previous ?? {
              revision: row.revision,
              baseline: row.value,
              summaryVersion: summary?.version,
            }),
            value: event.target.value,
          }));
        }}
        onBlur={() => {
          if (skipBlur.current) {
            skipBlur.current = false;
            return;
          }
          if (!open) void save();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            void save();
          }
          if (event.key === "Escape") {
            event.preventDefault();
            skipBlur.current = true;
            discard();
            anchor.current?.blur();
          }
        }}
      />
      {!open && error && (
        <p role="alert" className={w.error}>
          {error}
        </p>
      )}
      {!open && conflictActions}
      {/* A closed season asks for the reason; an open one only confirms a large value, focused on the dialog so a held Enter does not answer. */}
      <AnchoredPopover
        open={open}
        anchorRef={anchor}
        label={`Коэффициент: ${row.title}`}
        busy={busy}
        width={340}
        focusRoot={!closed}
        onRequestClose={cancel}
      >
        <form
          className={u.coefficientCorrection}
          onSubmit={(event) => {
            event.preventDefault();
            void save(draft, !closed && adopted.current, true);
          }}
        >
          <p>
            Новое значение:{" "}
            <strong>
              {draft && draft.value.trim() !== "" && Number.isFinite(Number(draft.value))
                ? n(Number(draft.value))
                : draft?.value}
            </strong>
          </p>
          {large && (
            <p role="alert" className={w.warning}>
              {largeWarning}
            </p>
          )}
          {closed && (
            <label>
              Причина исправления
              <input
                required
                value={reason}
                disabled={busy}
                onChange={(event) => setReason(event.target.value)}
              />
            </label>
          )}
          {error && (
            <p role="alert" className={w.error}>
              {error}
            </p>
          )}
          {conflictActions}
          <div className={w.row}>
            <button className={`${w.button} ${w.primary}`} disabled={busy} type="submit">
              {closed ? "Сохранить коэффициент" : "Сохранить"}
            </button>
            <button className={w.button} disabled={busy} type="button" onClick={cancel}>
              Отмена
            </button>
          </div>
        </form>
      </AnchoredPopover>
    </div>
  );
}

export function SeasonKkrHistory() {
  const [count, setCount] = useState(4),
    [search, setSearch] = useState(""),
    [block, setBlock] = useState(""),
    [course, setCourse] = useState("");
  // The field keeps what is typed (it may be empty for a moment); a valid number applies on blur or Enter.
  const [countText, setCountText] = useState("4");
  const applyCount = () => {
    const value = Number(countText);
    if (countText.trim() && Number.isInteger(value) && value >= 1 && value <= 24) setCount(value);
    else setCountText(String(count));
  };
  // One read per season count; name, course and current block filter the loaded rows (PB-29).
  const query = useQuery({
    queryKey: ["kkr-history", count],
    queryFn: () => kkrApi.history({ count }),
    staleTime: 60_000,
  });
  const currentBlocks = useQuery({ queryKey: ["workspaceBlocks"], queryFn: membershipApi.blocks });
  const blocks = currentBlocks.data ?? [];
  const rows = useMemo(() => {
    const selected = block
      ? currentBlocks.data?.find((item) => item.block_id === block)
      : undefined;
    const team =
      selected &&
      new Set(
        [
          selected.master?.user.user_id,
          ...(selected.master?.deputy_user_ids ?? []),
          ...selected.members.map((member) => member.user.user_id),
        ].filter((id) => id != null),
      );
    const text = search.toLocaleLowerCase("ru");
    return query.data?.rows.filter(
      (row) =>
        (!search ||
          `${row.user.display_name} ${row.group_number ?? ""}`
            .toLocaleLowerCase("ru")
            .includes(text)) &&
        (!course || (!!row.group_number && row.group_number.startsWith(course))) &&
        (!block || (!!team && row.user.user_id !== null && team.has(row.user.user_id))),
    );
  }, [query.data, currentBlocks.data, search, course, block]);
  return (
    <section className={u.stack}>
      <div className={u.toolbar}>
        <label>
          Имя или группа
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
        <EntityPicker
          name="history-block"
          label="Текущий блок"
          value={block}
          onChange={setBlock}
          loading={currentBlocks.isLoading}
          placeholder="Все блоки"
          options={[
            { value: "", label: "Все блоки" },
            ...blocks.map((item) => ({ value: item.block_id, label: item.name, block: item })),
          ]}
        />
        <label>
          Курс
          <select value={course} onChange={(e) => setCourse(e.target.value)}>
            <option value="">Все курсы</option>
            {[1, 2, 3, 4, 5, 6].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label>
          Последних сезонов
          <input
            type="number"
            min="1"
            max="24"
            value={countText}
            onChange={(e) => setCountText(e.target.value)}
            onBlur={applyCount}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                applyCount();
              }
            }}
          />
        </label>
      </div>
      <QueryState loading={query.isLoading} error={query.error} retry={() => void query.refetch()}>
        <div className={u.summaryWrap}>
          <table className={u.summaryTable}>
            <thead>
              <tr>
                <th>Участник</th>
                {query.data?.seasons.map((season) => (
                  <th key={season.season_id}>
                    {season.title}
                    {season.state !== "closed" && <small>Предварительно</small>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows?.map((row) => (
                <tr key={row.participant_id}>
                  <td>
                    <UserChip user={row.user} />
                    <small>{row.group_number}</small>
                  </td>
                  {row.cells.map((cell) => (
                    <td key={cell.season_id}>
                      {cell.total_score === null ? (
                        <span aria-label="Не участвовал в сезоне">—</span>
                      ) : (
                        <>
                          <strong>{n(cell.total_score)}</strong>
                          {cell.rank !== null && <small>место {cell.rank}</small>}
                          {cell.decisions.length > 0 && <DecisionBadges values={cell.decisions} />}
                        </>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </QueryState>
      <p className={u.note}>
        Фильтры используют текущий состав. Числа закрытых сезонов сохранены в утверждённых версиях.
      </p>
    </section>
  );
}

const controlOpen = "Все закрытые задачи заполнены. Контроль остаётся открытым до конца сезона.",
  controlFinished = "Контроль завершён вместе с сезоном.";
function controlTaskLabel(task: KkrControl["open_tasks"][number]) {
  return [task.task_type === "epic" && "Эпик", task.task_key, task.title].filter(Boolean).join(" · ");
}
export function SeasonKkrControl({
  seasonId,
  closed = false,
  personal = false,
}: {
  seasonId: string;
  closed?: boolean;
  personal?: boolean;
}) {
  const query = useQuery({
    queryKey: ["kkr-control", seasonId, personal ? "personal" : "all"],
    queryFn: () => kkrApi.controls(seasonId, personal),
  });
  const items = query.data?.items ?? [],
    finished = (item: KkrControl) => closed || item.status === "closed";
  const outstanding = (item: KkrControl) => item.missing_count + item.open_tasks.length;
  const gaps = items
    .filter((item) => outstanding(item) > 0)
    .sort((a, b) => outstanding(b) - outstanding(a));
  const filled = items.filter((item) => !outstanding(item));
  const allFinished = items.every(finished),
    phrase = allFinished ? controlFinished : controlOpen;
  const missing = items.reduce((sum, item) => sum + item.missing_count, 0);
  const open = items.reduce((sum, item) => sum + item.open_tasks.length, 0);
  return (
    <section className={`${u.stack} ${u.kkrControl}`} aria-label="Заполнение ККР">
      <QueryState loading={query.isLoading} error={query.error} retry={() => void query.refetch()}>
        {items.length > 0 && (
          <>
            <div className={`${u.summaryMeta} ${u.kkrSummary}`}>
              <p>
                Закрыть задач · <strong>{open}</strong> · Заполнить ККР · <strong>{missing}</strong>
              </p>
            </div>
            <section className={`${u.panel} ${u.kkrGaps}`} aria-label="Осталось сделать">
              {gaps.length ? (
                <ul className={u.kkrGapList}>
                  {gaps.map((item) => (
                    <li key={item.control_id}>
                      <div className={u.panelHeader}>
                        <h2>{item.title}</h2>
                      </div>
                      {!personal && <Responsibles users={item.responsibles} />}
                      {item.open_tasks.length > 0 && (
                        <>
                          <strong>Закрыть задачи · {item.open_tasks.length}</strong>
                          <ul className={u.detailList}>
                            {item.open_tasks.map((task) => (
                              <li key={task.task_id}>
                                <Link to={getTaskRoute(task)}>{controlTaskLabel(task)}</Link>
                              </li>
                            ))}
                          </ul>
                        </>
                      )}
                      {item.missing_tasks.length > 0 && (
                        <>
                          <strong>Заполнить ККР · {item.missing_count}</strong>
                          <ul className={u.detailList}>
                            {item.missing_tasks.map((task) => (
                              <li key={task.task_id}>
                                <Link to={`${getTaskRoute(task)}?kkr=1`}>
                                  {controlTaskLabel(task)}
                                </Link>
                                {!personal && (
                                  <div className={w.row}>
                                    {task.missing_assignees.map((user) => (
                                      <UserChip key={user.user_id} user={user} />
                                    ))}
                                  </div>
                                )}
                              </li>
                            ))}
                          </ul>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={u.note}>{phrase}</p>
              )}
            </section>
            {filled.length > 0 && (
              <FilledControls
                items={filled}
                note={gaps.length ? phrase : ""}
                finished={(item) => !allFinished && finished(item)}
              />
            )}
          </>
        )}
        {query.data?.items.length === 0 && (
          <Empty>
            {personal
              ? "Нет задач, которые нужно закрыть или оценить."
              : "В этом сезоне пока нет команд."}
          </Empty>
        )}
      </QueryState>
    </section>
  );
}
function Responsibles({ users }: { users: KkrControl["responsibles"] }) {
  return users.length ? (
    <div className={w.row}>
      {users.map((user) => (
        <UserChip key={user.user_id} user={user} />
      ))}
    </div>
  ) : (
    <span className={w.muted}>—</span>
  );
}
/** Folded until asked for: a row per filled queue, its responsibles one click away. The rows stay in the page while
 *  folded, so the browser's find opens the list on a queue name. `finished`: a row whose control ended apart from the others. */
function FilledControls({
  items,
  note,
  finished,
}: {
  items: KkrControl[];
  note: string;
  finished: (item: KkrControl) => boolean;
}) {
  return (
    <details className={u.disclosure}>
      <summary>
        <span>Заполнено · {items.length}</span>
        <Glyph name="expand_more" />
      </summary>
      <div className={u.disclosureBody}>
        {note && <p className={u.note}>{note}</p>}
        <table className={`${u.sourcesTable} ${u.kkrTable}`}>
          <thead>
            <tr>
              <th>Очередь</th>
              <th>Ответственные</th>
              <th>Без ККР</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.control_id}>
                <td>
                  {item.title}
                  {finished(item) && <small>{controlFinished}</small>}
                </td>
                <td>
                  <Responsibles users={item.responsibles} />
                </td>
                <td>{item.missing_count} без ККР</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function sentTime(value: string) {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

export function SeasonKkrSummon({ seasonId }: { seasonId: string }) {
  const client = useQueryClient();
  const timingKey = ["kkr-control", seasonId, "timing"];
  const timing = useQuery({ queryKey: timingKey, queryFn: () => kkrApi.reminderTiming(seasonId) });
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [failed, setFailed] = useState(false);
  const saving = useRef(false);
  const [clock, setClock] = useState(Date.now);
  const next = timing.data?.next_allowed_at;
  const locked = !!next && Date.parse(next) > clock;
  useEffect(() => {
    if (!next || !locked) return;
    const timeout = setTimeout(
      () => setClock(Date.now()),
      Math.max(0, Date.parse(next) - Date.now()) + 100,
    );
    return () => clearTimeout(timeout);
  }, [next, locked, clock]);
  async function send() {
    if (saving.current || locked) return;
    saving.current = true;
    setBusy(true);
    setMessage("");
    setFailed(false);
    try {
      const result = await kkrApi.remind(seasonId);
      client.setQueryData(timingKey, result);
      setMessage(
        result.recipient_count
          ? `Получателей · ${result.recipient_count}`
          : "Нет получателей для напоминания.",
      );
      await client.invalidateQueries({ queryKey: ["kkr-control", seasonId] });
    } catch (error) {
      setFailed(true);
      setMessage(
        normalizeApiError(error).code === "kkr_reminder_cooldown"
          ? "Напоминание уже отправлено."
          : userMessage(error),
      );
      await timing.refetch();
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }
  return (
    <div className={u.summon}>
      <button
        type="button"
        className={u.primary}
        disabled={busy || locked || timing.isLoading}
        aria-busy={busy}
        onClick={() => void send()}
      >
        <Glyph name="notifications" />
        Призвать на заполнение
      </button>
      {timing.data?.last_sent_at && (
        <p>
          Последняя отправка · {sentTime(timing.data.last_sent_at)} МСК
          {locked && `. Повторно с ${sentTime(next)} МСК`}
        </p>
      )}
      {message && <p role={failed ? "alert" : "status"}>{message}</p>}
    </div>
  );
}
