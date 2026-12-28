import { useEffect, useMemo, useRef, useState } from "react";
import { AnchoredPopover } from "../../components/Workspace/AnchoredPopover";
import { Glyph } from "../../components/Workspace/WorkspaceUI";
import type {
  ChatAudience,
  ChatAudienceMember,
  ChatAudienceMode,
  ManagedTaskChatContext,
} from "../../utils/api/taskChat.types";
import {
  audienceMembers,
  audienceProblem,
  audienceSize,
  type ChatAudienceChoice,
} from "./chatAudience";
import s from "./TaskChat.module.css";
import w from "../../components/Workspace/Workspace.module.css";

export function ChatAudiencePeople({
  members,
  checked,
  onChange,
  label,
  describe,
  disabled,
  focusSearch,
}: {
  members: ChatAudienceMember[];
  checked: number[];
  onChange: (ids: number[]) => void;
  label: string;
  describe?: (person: ChatAudienceMember) => string;
  disabled?: boolean;
  focusSearch?: boolean;
}) {
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusSearch) search.current?.focus();
  }, [focusSearch]);
  const ordered = useMemo(
    () => [...members].sort((a, b) => a.name.localeCompare(b.name, "ru") || a.vk_id - b.vk_id),
    [members],
  );
  const selected = new Set(checked);
  const visible = ordered.filter((person) =>
    person.name.toLocaleLowerCase("ru").includes(query.trim().toLocaleLowerCase("ru")),
  );
  return (
    <>
      <label className={s.audienceSearch}>
        <input
          ref={search}
          type="search"
          aria-label="Поиск участников беседы"
          placeholder="Поиск по имени"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      <div className={s.peopleHeader}>
        <span>Участники беседы</span>
        <span>{label}</span>
      </div>
      <div className={s.audiencePeople} role="group" aria-label={label}>
        {visible.map((person) => {
          const description = describe?.(person);
          const initials = person.name
            .split(/\s+/)
            .slice(0, 2)
            .map((part) => part[0])
            .join("");
          return (
            <label className={s.audiencePerson} key={person.vk_id}>
              <span className={s.initials} aria-hidden="true">
                {initials}
              </span>
              <span>
                {person.name}
                {description && <small className={s.note}>{description}</small>}
              </span>
              <input
                type="checkbox"
                checked={selected.has(person.vk_id)}
                disabled={disabled}
                onChange={(event) => {
                  onChange(
                    event.target.checked
                      ? [...checked, person.vk_id]
                      : checked.filter((id) => id !== person.vk_id),
                  );
                }}
              />
            </label>
          );
        })}
        {!visible.length && (
          <p className={s.note}>
            {query.trim() ? "Нет участников с таким именем." : "В беседе нет доступных участников."}
          </p>
        )}
      </div>
    </>
  );
}

const modeLabels: Record<ChatAudienceMode, string> = {
  all: "Обычный тег",
  assignees: "Исполнители",
  juniors: "Джуны команды",
  selected: "Список для этой задачи",
  none: "Без упоминаний",
};

export function TaskChatAudience({
  context,
  audience,
  selection,
  onSelect,
  disabled,
}: {
  context: ManagedTaskChatContext;
  audience: ChatAudience;
  selection?: ChatAudienceChoice;
  onSelect: (selection: ChatAudienceChoice) => void;
  disabled?: boolean;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<number[] | null>(null);
  const mode = selection?.mode ?? context.recipient_mode;
  const members = audienceMembers(audience, mode, selection?.vk_ids);
  const blocked = new Set(audience.excluded_vk_ids);
  const excludedCount = audience.members.filter((person) => blocked.has(person.vk_id)).length;
  const detail =
    mode === "all"
      ? excludedCount
        ? `Вся беседа · исключены ${excludedCount}`
        : "Вся беседа"
      : mode === "none"
        ? "Только сообщение в беседу"
        : `Отметим ${audienceSize(members.length)}`;
  const baseMode = mode === "selected" ? (selection?.baseMode ?? context.recipient_mode) : mode;
  const baseline = new Set(audienceMembers(audience, baseMode).map((person) => person.vk_id));
  const pending = new Set(draft ?? []);
  const added = [...pending].filter((id) => !baseline.has(id)).length;
  const removed = [...baseline].filter((id) => !pending.has(id)).length;
  const apply = (value: ChatAudienceMode, ids?: number[]) => {
    onSelect({
      mode: value,
      token: audience.token,
      ...(ids ? { baseMode, vk_ids: [...ids].sort((a, b) => a - b) } : {}),
    });
    setOpen(false);
    setDraft(null);
  };
  const problem = audienceProblem(context, selection);
  const option = (value: ChatAudienceMode, description?: string) => (
    <button
      type="button"
      className={s.audienceOption}
      aria-pressed={mode === value}
      onClick={() => apply(value)}
    >
      <span>
        <strong>{modeLabels[value]}</strong>
        {description && <small className={s.note}>{description}</small>}
      </span>
      {mode === value && <Glyph name="check" />}
    </button>
  );

  return (
    <>
      <button
        type="button"
        className={s.audienceSummary}
        aria-haspopup="dialog"
        aria-expanded={open}
        ref={anchor}
        disabled={disabled}
        onClick={() => {
          setDraft(null);
          setOpen(!open);
        }}
      >
        <span>
          <strong>{modeLabels[mode]}</strong>
          <small className={s.note}>{detail}</small>
        </span>
        <Glyph name="expand_more" />
      </button>
      {problem && (
        <p className={w.warning} role="status">
          {problem}
        </p>
      )}
      <AnchoredPopover
        open={open}
        anchorRef={anchor}
        label="Кого отметить в VK"
        onRequestClose={() => {
          setOpen(false);
          setDraft(null);
        }}
        width={draft ? 420 : 304}
        placement="beside"
        className={s.audienceLayer}
      >
        {draft === null ? (
          <>
            <p className={s.note}>Списки команды</p>
            {context.recipient_mode === "assignees" && option("assignees")}
            {option(
              "all",
              excludedCount ? `Вся беседа · исключены ${excludedCount}` : "Вся беседа",
            )}
            {context.scope?.kind === "block" && option("juniors")}
            <p className={`${s.note} ${s.menuDivider}`}>Для этой задачи</p>
            <button
              type="button"
              className={s.audienceOption}
              onClick={() => setDraft(members.map((person) => person.vk_id))}
            >
              Выбрать или исключить…
            </button>
            {option("none")}
          </>
        ) : (
          <>
            <p className={s.note}>Исходный список — «{modeLabels[baseMode]}»</p>
            <ChatAudiencePeople
              members={audience.members}
              checked={draft}
              label="Упомянуть"
              onChange={setDraft}
              focusSearch
              describe={(person) => {
                const checked = pending.has(person.vk_id);
                if (checked !== baseline.has(person.vk_id))
                  return checked ? "Добавлен для этого сообщения" : "Исключён для этого сообщения";
                return blocked.has(person.vk_id) ? "В исключениях блока" : "";
              }}
            />
            <p role="status">
              {draft.length ? `Отметим ${audienceSize(draft.length)}` : "Некого отметить."}
              {!!(added || removed) && (
                <small className={s.selectionDelta}>
                  Добавлены: {added} · Исключены: {removed}
                </small>
              )}
            </p>
            {!!(added || removed) && (
              <button type="button" className={s.link} onClick={() => setDraft([...baseline])}>
                Вернуть исходный список
              </button>
            )}
            <div className={s.audienceFooter}>
              <span className={s.note}>Только для этой задачи</span>
              <button
                type="button"
                className={`${w.button} ${w.primary}`}
                disabled={!draft.length}
                onClick={() => apply("selected", draft)}
              >
                Применить
              </button>
            </div>
          </>
        )}
      </AnchoredPopover>
    </>
  );
}
