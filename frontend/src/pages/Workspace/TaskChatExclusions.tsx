import { useState } from "react";
import { useUnsavedChanges } from "../../components/Workspace/unsavedChangesHooks";
import type { ChatAudience, ChatExclusions } from "../../utils/api/taskChat.types";
import { normalizeApiError } from "../../utils/api/request";
import { userMessage } from "../../utils/api/messages";
import { ChatAudiencePeople } from "./TaskChatAudience";
import s from "./TaskChat.module.css";
import w from "../../components/Workspace/Workspace.module.css";

export function TaskChatExclusions({ audience, bindingRevision, busy, onSave, onRefresh }: {
  audience: ChatAudience | null | undefined; bindingRevision: number; busy: boolean;
  onSave: (command: ChatExclusions) => Promise<void>; onRefresh: () => void;
}) {
  const [draft, setDraft] = useState<{ ids: number[]; revision: number; bindingRevision: number } | null>(null);
  const [error, setError] = useState("");
  const excluded = audience?.excluded_vk_ids ?? [];
  const checked = draft?.ids ?? excluded;
  const dirty = !!draft && (checked.length !== excluded.length || checked.some(id => !excluded.includes(id)));
  const stale = !!draft && (draft.bindingRevision !== bindingRevision || draft.revision !== audience?.revision);
  const members = audience?.members ?? [];
  const present = new Set(members.map(person => person.vk_id));
  const rows = [...members, ...checked.filter(id => !present.has(id)).map(vk_id => ({ vk_id, name: "Участник вне беседы", junior: false }))];
  const excludedNames = members.filter(person => excluded.includes(person.vk_id));
  const absentCount = excluded.length - excludedNames.length;
  const closeDraft = () => {setDraft(null);setError("");};
  const save = async () => {
    if (!draft || !audience || stale || !dirty || busy) return !dirty;
    setError("");
    try {
      await onSave({ expected_revision: draft.revision, binding_revision: draft.bindingRevision, excluded_vk_ids: draft.ids });
      setDraft(null);
      return true;
    } catch (failure) {
      setError(userMessage(failure));
      if (["revision_conflict", "chat_audience_changed", "chat_audience_unavailable"].includes(normalizeApiError(failure).code)) onRefresh();
      return false;
    }
  };
  useUnsavedChanges({ dirty, busy, label: "Исключения для блока", save, discard: closeDraft });
  return <section className={s.card} aria-label="Исключения для блока">
    <h3>Исключения для блока</h3>
    <p className={s.note}>Этих людей бот по умолчанию пропускает в списках блока. Для отдельной задачи их можно вернуть в список.</p>
    {!audience ? <>
      <p className={s.note}>Бот ещё не обновил список участников беседы.</p>
      <button type="button" className={s.link} disabled={busy} onClick={onRefresh}>Обновить список</button>
      {draft && <button type="button" className={s.link} disabled={busy} onClick={closeDraft}>Отменить правки</button>}
    </> : <>
      {excluded.length ? <div className={s.audienceChips} aria-label="Сохранённые исключения">
        {excludedNames.map(person => <span className={s.audienceChip} key={person.vk_id}>{person.name}</span>)}
        {!!absentCount && <span className={s.audienceChip}>Вне беседы: {absentCount}</span>}
      </div> : <p className={s.note}>Сохранённых исключений нет.</p>}
      <ChatAudiencePeople members={rows} checked={checked} label="Исключить" disabled={busy || stale} onChange={ids => {
        setDraft(current => ({ ids, revision: current?.revision ?? audience.revision, bindingRevision: current?.bindingRevision ?? bindingRevision }));
      }} />
      <div className={s.audienceFooter}>
        <p className={s.note} role="status">Исключены: {checked.length}</p>
        <div className={s.actions}>
          {(dirty || stale) && <button type="button" className={w.button} disabled={busy} onClick={closeDraft}>{stale ? "Загрузить сохранённые исключения" : "Отменить правки"}</button>}
          <button type="button" className={`${w.button} ${w.primary}`} disabled={!dirty || stale || busy} onClick={() => void save()}>{busy ? "Сохраняем…" : "Сохранить исключения"}</button>
        </div>
      </div>
      {stale && <p className={w.warning} role="status">Настройки чата изменились. Загрузите сохранённые исключения перед новой правкой.</p>}
    </>}
    {error && <p className={w.error} role="alert">{error}</p>}
  </section>;
}
