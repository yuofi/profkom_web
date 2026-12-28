import { useEffect, useRef, useId, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { TaskQueue } from "../../utils/api/contract";
import { EntityPicker } from "../../components/Workspace/EntityPicker";
import { UrlSearchInput } from "../../components/Workspace/UrlSearchInput";
import { Glyph } from "../../components/Workspace/WorkspaceUI";
import { HoverCard } from "../../components/Workspace/HoverCard";
import { taskTypeNames, taskPriorityNames } from "./trackerPlanning";
import { publicStatusNames as statusNames } from "./trackerStatus";
import { queueCreationShort } from "./queuePlace";
import type { TrackerLocation } from "./useTrackerLocation";
import type { TrackerToolbarProps } from "./useTrackerToolbar";
import w from "../../components/Workspace/Workspace.module.css";
import s from "./TrackerList.module.css";

function useFilterMenu() {
  const filterMenu = useRef<HTMLDetailsElement>(null);
  function closeAndFocus() {
    const menu = filterMenu.current;
    if (!menu) return;
    menu.open = false;
    menu.querySelector("summary")?.focus();
  }
  useEffect(() => {
    const close = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !filterMenu.current?.contains(event.target) &&
        !(event.target instanceof Element && event.target.closest("[data-entity-picker-popup]"))
      )
        filterMenu.current?.removeAttribute("open");
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && filterMenu.current?.open) closeAndFocus();
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", escape);
    };
  }, []);
  return { filterMenu, closeAndFocus };
}

export function TrackerListToolbar({
  address,
  queue,
  refusal,
  createRoute,
  options,
  setFiltersOpen,
}: TrackerToolbarProps) {
  const { filterMenu, closeAndFocus } = useFilterMenu();
  const { active, canClear } = options;
  const {
    read: { view, filters },
    update,
    needsDefaults,
  } = address;
  return (
    <>
      <div className={refusal ? `${s.topbar} ${s.refusing}` : s.topbar}>
        <label className={s.search}>
          <svg
            aria-hidden="true"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
          >
            <circle cx="10.5" cy="10.5" r="6.5" />
            <path d="m16 16 5 5" />
          </svg>
          <UrlSearchInput
            type="search"
            aria-label="Поиск задач"
            placeholder="Название или ключ"
            value={filters.q}
            onChange={(event) => update("q", event.target.value, true)}
          />
        </label>
        {queue && refusal && <RefusedCreate queue={queue} reason={refusal} />}
        {createRoute && (
          <Link className={w.linkButton} to={createRoute} title="Создать задачу">
            <Glyph name="add" />
            <span className={s.toolLabel}>Создать задачу</span>
          </Link>
        )}
        <div className={s.views} aria-label="Представление задач">
          {(
            [
              ["list", "Список"],
              ["calendar", "Календарь"],
              ["gantt", "Гант"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={view === key}
              onClick={() => update("view", key === "list" ? "" : key)}
            >
              {label}
            </button>
          ))}
        </div>
        <details
          ref={filterMenu}
          className={s.filters}
          onToggle={(event) => setFiltersOpen(event.currentTarget.open)}
        >
          <summary title="Добавить фильтр">
            <Glyph name="filter_list" />
            <span className={s.toolLabel}>Добавить фильтр</span>
          </summary>
          <div className={s.filterPanel}>
            <FilterFields address={address} options={options} />
            <div className={s.sheetActions}>
              <button type="button" className={w.button} onClick={closeAndFocus}>
                Готово
              </button>
            </div>
          </div>
        </details>
      </div>
      <div className={s.activeFilters} aria-label="Активные фильтры">
        {active.map((filter) => (
          <span className={s.filterChip} key={filter.key}>
            {filter.label}
            <button
              type="button"
              aria-label={filter.removeLabel}
              onClick={() => update(filter.key, "")}
            >
              <Glyph name="close" />
            </button>
          </span>
        ))}
        {!active.length && !needsDefaults && (
          <span className={s.filterHint}>Показаны все доступные вам задачи</span>
        )}
        {canClear && (
          <button type="button" className={s.clear} onClick={address.clear}>
            Сбросить все
          </button>
        )}
      </div>
    </>
  );
}

function FilterSelect({
  label,
  ariaLabel = label,
  value,
  onChange,
  children,
}: {
  label: string;
  ariaLabel?: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  return (
    <label className={w.field}>
      {label}
      <select
        aria-label={ariaLabel}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {children}
      </select>
    </label>
  );
}

function namedOptions(names: Record<string, string>) {
  return Object.entries(names).map(([value, label]) => (
    <option key={value} value={value}>
      {label}
    </option>
  ));
}

const checkboxes = [
  ["favorite", "Только избранные"],
  ["unfinished", "Незавершённые"],
  ["overdue", "Просроченные"],
] as const;

function FilterFields({
  address,
  options,
}: {
  address: TrackerLocation;
  options: TrackerToolbarProps["options"];
}) {
  const {
    read: { filters },
    update,
    changeSort,
  } = address;
  const { ownAssigneeId, assigneeOptions, team, queueOptions, seasonOptions } = options;
  return (
    <>
      <FilterSelect
        label="Назначение"
        value={filters.watching ? "watching" : (address.mine ?? "")}
        onChange={(value) => update("mine", value)}
      >
        <option value="">Без фильтра</option>
        <option value="true">Мои задачи</option>
        <option value="watching">Мои и наблюдаемые</option>
        <option value="false">Все доступные</option>
      </FilterSelect>
      <FilterSelect
        label="Статус"
        value={filters.status}
        onChange={(value) => update("status", value)}
      >
        <option value="">Любой статус</option>
        {namedOptions(statusNames)}
      </FilterSelect>
      <FilterSelect
        label="Тип"
        ariaLabel="Тип задачи"
        value={filters.task_type}
        onChange={(value) => update("task_type", value)}
      >
        <option value="">Все типы</option>
        {namedOptions(taskTypeNames)}
      </FilterSelect>
      <FilterSelect
        label="Приоритет"
        value={filters.priority}
        onChange={(value) => update("priority", value)}
      >
        <option value="">Все приоритеты</option>
        {namedOptions(taskPriorityNames)}
      </FilterSelect>
      <FilterSelect
        label="Сезон"
        value={filters.live_only ? "__live__" : filters.season_id}
        onChange={(value) => update("season_id", value)}
      >
        <option value="">Все сезоны</option>
        <option value="__live__">Без закрытых сезонов</option>
        {seasonOptions?.map((item) => (
          <option key={item.season_id} value={item.season_id}>
            {item.title}
          </option>
        ))}
      </FilterSelect>
      {team && (
        <>
          <FilterSelect
            label="Очередь"
            value={filters.queue_id}
            onChange={(value) => update("queue_id", value)}
          >
            <option value="">Все доступные очереди</option>
            {queueOptions?.map((item) => (
              <option key={item.queue_id} value={item.queue_id}>
                {item.key} · {item.name}
              </option>
            ))}
          </FilterSelect>
          <EntityPicker
            label="Команда"
            value={team.scopeValue}
            onChange={(value) => update("scope", value)}
            placeholder="Все команды"
            options={team.options}
          />
        </>
      )}
      <div className={s.assigneeFilter}>
        <EntityPicker
          label="Исполнитель"
          value={filters.assignee_user_id}
          onChange={(value) => update("assignee_user_id", value)}
          placeholder="Все исполнители"
          options={assigneeOptions}
        />
        {ownAssigneeId && (
          <button
            type="button"
            className={`${w.button} ${s.assigneeMe}`}
            aria-label="Я — фильтр по себе"
            aria-pressed={filters.assignee_user_id === ownAssigneeId}
            onClick={() =>
              update(
                "assignee_user_id",
                filters.assignee_user_id === ownAssigneeId ? "" : ownAssigneeId,
              )
            }
          >
            Я
          </button>
        )}
      </div>
      <FilterSelect label="Сортировать" value={filters.sort} onChange={changeSort}>
        <option value="deadline">По дедлайну</option>
        <option value="updated">По обновлению</option>
        <option value="created">По созданию</option>
        <option value="priority">По приоритету</option>
        <option value="starts">По плановому началу</option>
      </FilterSelect>
      <FilterSelect
        label="Порядок"
        value={filters.order}
        onChange={(value) => update("order", value)}
      >
        <option value="asc">По возрастанию</option>
        <option value="desc">По убыванию</option>
      </FilterSelect>
      {checkboxes.map(([key, label]) => (
        <label className={w.check} key={key}>
          <input
            type="checkbox"
            checked={filters[key] === "true"}
            onChange={(event) => update(key, event.target.checked ? "true" : "")}
          />
          {label}
        </label>
      ))}
    </>
  );
}

/** «Создать задачу» of a queue that takes no new task now (owner 2026-11-08, В8, variant В): disabled in place with a
 *  few words beside it; the full reason opens on hover, keyboard focus or a tap and is the button's description. */
function RefusedCreate({ queue, reason }: { queue: TaskQueue; reason: string }) {
  const described = useId();
  return (
    <>
      <HoverCard
        className={s.refusedAnchor}
        delay={150}
        content={() => <p className={s.refusedTip}>{reason}</p>}
      >
        {/* A tap focuses the button, which opens the hint on a phone too; the click does nothing else. */}
        <button
          type="button"
          className={`${w.linkButton} ${s.refusedCreate}`}
          aria-disabled="true"
          aria-describedby={described}
          onClick={(event) => event.currentTarget.focus()}
        >
          <Glyph name="add" />
          <span className={s.toolLabel}>Создать задачу</span>
        </button>
      </HoverCard>
      <span id={described} hidden>
        {reason}
      </span>
      <span className={s.refusedNote} aria-hidden="true">
        {queueCreationShort(queue)}
      </span>
    </>
  );
}
