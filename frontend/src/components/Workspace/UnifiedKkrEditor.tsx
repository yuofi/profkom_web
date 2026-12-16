import { useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Task, TaskInputs } from '../../utils/api/contract';
import { kkrApi, type AccountingBatch, type AccountingSave } from '../../utils/api/kkr.api';
import { userMessage } from '../../utils/api/messages';
import { can } from '../../utils/session';
import { useDebouncedValue } from '../../utils/hooks/useDebouncedValue';
import { displayTaskDate, taskDateChanged, taskDateDraft, toTaskDateUtc } from '../../utils/dates';
import { profileFeaturesApi, type KkrTemplate, type TemplateSelection } from '../../utils/api/profileFeatures.api';
import { ApiError, normalizeApiError } from '../../utils/api/request';
import { keys } from '../../utils/api/queryKeys';
import { tasksApi } from '../../utils/api/tasks.api';
import { TaskDateField } from '../../pages/Workspace/TaskDateField';
import { CriteriaGroup } from './CriteriaGroup';
import { ActionForm } from './ActionForm';
import { OwnTaskStartForm } from './OwnTaskStartForm';
import { templateRefused, useFittingTemplates, type TemplateTarget } from '../../utils/kkrTemplates';
import { text } from './formValues';
import { useGuardedAction, useUnsavedChanges } from './unsavedChangesHooks';
import { KkrExecutors } from './KkrExecutors';
import { QueryState, Empty } from './WorkspaceUI';
import s from './AssessmentPanel.module.css';
import w from './Workspace.module.css';
import u from './UnifiedKkrEditor.module.css';

const startKkrHint = 'Для надбавки за срочность используется плановое начало. Если оно не указано, берётся дата создания задачи.';

/** The KKR window's form. Its bar at the window's bottom holds «Закрыть» and «Сохранить ККР» (owner A2);
 *  «Закрыть», ✕, Escape and the backdrop close the window through the unsaved-changes guard (A3). */
export function UnifiedKkrEditor({task,onClose}: {task:Task;onClose?:()=>void}) {
  const query=useQuery({queryKey:['accounting-batch',task.task_id],queryFn:()=>kkrApi.batch(task.task_id),enabled:can(task,'view_assessment_inputs')});
  if (!can(task,'view_assessment_inputs')) return <Empty>Учёт ККР доступен уполномоченным руководителям.</Empty>;
  return <QueryState loading={query.isLoading} error={query.error} retry={()=>void query.refetch()}>{query.data&&<BatchEditor task={task} saved={query.data} onClose={onClose} target={task.scope.kind==='queue'?{kind:'chair',id:null}:{kind:task.scope.kind,id:task.scope.id}}/>}</QueryState>;
}
function accountingCommand(batch: AccountingBatch, baseline: AccountingBatch): AccountingSave {
  const original = new Map(baseline.assignments.map(row => [row.assignment_id, row.effective_completed_at]));
  const corrections = can(baseline, 'edit_assessment_completion');
  return {
    expected_public_revision: baseline.public_revision,
    expected_revision: baseline.revision,
    criteria: batch.criteria,
    assignments: batch.assignments.map(row => ({
      assignment_id: row.assignment_id,
      expected_revision: row.revision,
      hours: row.hours,
      evaluation: row.evaluation,
      excluded: row.excluded,
      ...(row.effective_completed_at && (batch.historical_entry || (
        corrections && !row.excluded && (row.evaluation === 1 || row.evaluation === 1.5)
        && row.effective_completed_at !== original.get(row.assignment_id)
      )) ? { effective_completed_at: row.effective_completed_at } : {}),
    })),
  };
}

function BatchEditor({task,saved,target,onClose}:{task:Task;saved:AccountingBatch;target:TemplateTarget;onClose?:()=>void}) {
  const { task_id:taskId, season_id:seasonId } = task;
  const formId=useId(),leave=useGuardedAction(),message=useRef<HTMLDivElement>(null);
  const client=useQueryClient();const [template,setTemplate]=useState<TemplateSelection|null>(null);const templates=useQuery({queryKey:['kkrTemplates'],queryFn:profileFeaturesApi.templates,enabled:can(saved,'edit_assessment_inputs')});
  // Only templates the server takes for this task's team (B3).
  const offered=useFittingTemplates(templates.data?.items,target);const [draft,setDraft]=useState(saved),[baseline,setBaseline]=useState(saved),[reason,setReason]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
  // The code of a save refused because of its template: it offers to save without it (B6).
  const [refusal,setRefusal]=useState('');
  const editable=can(saved,'edit_assessment_inputs');const dirty=JSON.stringify(draft)!==JSON.stringify(baseline)||!!reason||!!template;
  const stale=saved.revision!==baseline.revision||saved.public_revision!==baseline.public_revision||saved.assignments.some(row=>baseline.assignments.find(old=>old.assignment_id===row.assignment_id)?.revision!==row.revision);
  if(stale&&!dirty&&!busy){setDraft(saved);setBaseline(saved);}
  const command = accountingCommand(draft, baseline);
  const scoreSignature = JSON.stringify(command);
  const scoresChanged = scoreSignature !== JSON.stringify(accountingCommand(baseline, baseline));
  const previewSignature = editable && !stale && scoresChanged ? scoreSignature : '';
  const settledSignature = useDebouncedValue(previewSignature);
  const showPreview = !!previewSignature && settledSignature === previewSignature;
  const preview = useQuery({
    queryKey: ['accounting-batch', taskId, 'preview', settledSignature],
    queryFn: ({ signal }) => kkrApi.previewBatch(taskId, command, signal),
    enabled: showPreview,
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });
  const scoreRows = scoresChanged ? (showPreview && !preview.isError ? preview.data?.assignments ?? [] : []) : draft.assignments;
  const scores = new Map(scoreRows.map(row => [row.assignment_id, row]));
  const correctingDate = !baseline.historical_entry && command.assignments.some(row => row.effective_completed_at);
  const needsReason = saved.season_closed || correctingDate;
  const save=async(withoutTemplate=false)=>{
    if(busy||!editable||stale)return false;
    if (needsReason && !reason.trim()) {
      setError('Укажите причину исправления.');
      return false;
    }
    const applied=withoutTemplate?null:template;
    if(withoutTemplate)setTemplate(null);
    setError('');setNotice('');setRefusal('');setBusy(true);
    try {
      const originalComments = new Map(baseline.assignments.map(row => [row.assignment_id, row.comment]));
      const comments = new Map(draft.assignments.map(row => [row.assignment_id, row.comment]));
      const value = await kkrApi.saveBatch(taskId, {
        ...command,
        reason: needsReason ? reason.trim() : undefined,
        ...(applied ? { template_selection: applied } : {}),
        assignments: command.assignments.map(row => {
          const comment = comments.get(row.assignment_id);
          return comment === originalComments.get(row.assignment_id) ? row : { ...row, comment: comment || null };
        }),
      });
      setDraft(value);setBaseline(value);setReason('');setTemplate(null);client.setQueryData(['accounting-batch',taskId],value);
      await Promise.all([client.invalidateQueries({queryKey:['summary']}),client.invalidateQueries({queryKey:['assessments']}),client.invalidateQueries({queryKey:['season-statistics']}),client.invalidateQueries({queryKey:['kkr-control']}),client.invalidateQueries({queryKey:['kkr-history']}),client.invalidateQueries({queryKey:keys.blockKkr}),client.invalidateQueries({queryKey:keys.eventKkr}),client.invalidateQueries({queryKey:['history','assignment']}),client.invalidateQueries({queryKey:['summaryVersions']})]);
      setNotice('ККР сохранён');return true;
    } catch(e){setError(userMessage(e));if(templateRefused(e))setRefusal(normalizeApiError(e).code);return false;} finally {setBusy(false);}
  };
  useUnsavedChanges({dirty,busy,label:'ККР задачи',save:()=>save(),discard:()=>{setDraft(saved);setBaseline(saved);setReason('');setTemplate(null);setRefusal('');}});
  /** The template's values in the draft; executors' exclusions and the reason stay. */
  const apply=async(chosen:KkrTemplate)=>{
    const result=await profileFeaturesApi.prepare(chosen);setTemplate(result.selection);
    setDraft(value=>({...value,criteria:result.values.criteria,assignments:value.assignments.map(row=>({...row,hours:result.values.hours,evaluation:result.values.evaluation}))}));
  };
  const reapply=async()=>{
    if(!template)return;setBusy(true);setError('');setNotice('');
    try {
      const list=await client.fetchQuery({queryKey:['kkrTemplates'],queryFn:profileFeaturesApi.templates,staleTime:0});
      const current=list.items.find(item=>item.template_id===template.template_id);
      if(!current||current.archived)throw current?new ApiError('Шаблон в архиве',409,'template_archived'):new ApiError('Шаблон недоступен',404,'template_unavailable');
      await apply(current);setRefusal('');setNotice('Шаблон подставлен заново. Проверьте поля и сохраните.');
    } catch(e){setError(userMessage(e));} finally {setBusy(false);}
  };
  const patch=(id:string,values:Partial<AccountingBatch['assignments'][number]>)=>setDraft(value=>({...value,assignments:value.assignments.map(row=>row.assignment_id===id?{...row,...values}:row)}));
  // The outcome of a save stands above the bar: the window scrolls to it when the bar was pressed further up.
  useEffect(()=>{if(notice||error)message.current?.scrollIntoView?.({block:'nearest'});},[notice,error]);
  return <section className={u.batch}><form id={formId} className={s.unified} onSubmit={event=>{event.preventDefault();void save();}}>
    {saved.historical_entry ? <p className={w.muted}>Задача внесена задним числом. Укажите фактическую дату завершения для каждого исполнителя с положительной оценкой.</p> : <p className={w.muted}>Дата выполнения по умолчанию — {displayTaskDate(saved.completion_at ?? saved.closed_at, true)}.{!saved.closed_at?' У прежней закрытой задачи дата закрытия не зафиксирована. Сохраняется известная расчётная дата.':can(saved,'edit_assessment_completion')?' Если работу отметили позже, исправьте дату у исполнителя. Дедлайн задачи сохранится.':''}</p>}
    {saved.season_closed&&<p className={w.warning}>Закрытый сезон: исправление создаст новую версию итогов. Укажите причину.</p>}
    {stale&&<p className={w.warning}>Данные изменились. <button type="button" className={w.button} onClick={()=>{setDraft(saved);setBaseline(saved);setReason('');}}>Загрузить сохранённые</button></p>}
    {editable&&offered.length>0&&<label className={`${w.field} ${s.templateField}`}>Применить шаблон<select aria-label="Шаблон ККР" value={template?.template_id??''} disabled={busy||stale} onChange={event=>{const chosen=offered.find(item=>item.template_id===event.target.value);if(!chosen){setTemplate(null);return;}setBusy(true);setRefusal('');void apply(chosen).catch(e=>setError(userMessage(e))).finally(()=>setBusy(false));}}><option value="">Выберите шаблон</option>{offered.map(item=><option key={item.template_id} value={item.template_id}>{item.values.title}</option>)}</select></label>}
    <CriteriaGroup seasonId={seasonId} legend="Общие признаки задачи" disabled={!editable||busy||stale} checked={key=>draft.criteria[key]} onChange={(key,on)=>setDraft(value=>({...value,criteria:{...value.criteria,[key]:on}}))}/>
    <KkrExecutors rows={draft.assignments} scores={scores} baseline={baseline}
      historical={saved.historical_entry ? {min:saved.assigned_at,max:saved.closed_at ?? new Date().toISOString()} : undefined} disabled={!editable||busy||stale} onPatch={patch}
      onFill={editable ? (hours,evaluation)=>setDraft(value=>({...value,assignments:value.assignments.map(row=>row.excluded ? row : {...row,hours,evaluation})})) : undefined} />
    {showPreview && preview.isError && <p className={w.error} role="status">Не удалось показать расчёт ККР. <button type="button" className={w.button} onClick={() => void preview.refetch()}>Повторить расчёт</button></p>}
    {needsReason&&editable&&<label className={w.field}>Причина исправления{correctingDate && ' даты выполнения'}
      <textarea required name="completion_reason" placeholder={correctingDate ? 'Например, отчёт сдали вовремя, но отметили позже' : undefined}
        value={reason} disabled={busy||stale} onChange={event=>setReason(event.target.value)}/>
    </label>}
    {(notice||error)&&<div ref={message} className={u.messages}>
      {notice&&<p role="status">{notice}</p>}
      {error&&<div className={w.error} role="alert">{error}{refusal&&editable&&<div className={w.row}>
        <button type="button" className={w.button} disabled={busy||stale} onClick={()=>void save(true)}>Сохранить без шаблона</button>
        {refusal==='template_changed'&&template&&<button type="button" className={w.button} disabled={busy||stale} onClick={()=>void reapply()}>Подставить заново</button>}
      </div>}</div>}
    </div>}
  </form>{can(saved,'edit_assessment_dates') ? <AccountingDates taskId={taskId} /> :
    can(task,'edit_own_task_start') && <details><summary>Изменить даты задачи</summary><p className={w.muted}>{startKkrHint}</p><OwnTaskStartForm task={task} /></details>}
  {(onClose||editable)&&<div className={u.footer}>
    {onClose&&<button type="button" className={w.button} disabled={busy} onClick={()=>leave(onClose)}>Закрыть</button>}
    {editable&&<button type="submit" form={formId} className={`${w.button} ${w.primary}`} disabled={busy||stale}>{busy?'Сохраняем…':'Сохранить ККР'}</button>}
  </div>}</section>;
}

function AccountingDates({taskId}:{taskId:string}) {
  const [open,setOpen]=useState(false);
  const query=useQuery({queryKey:['assessments','task',taskId],queryFn:()=>tasksApi.inputs(taskId),enabled:open});
  return <details onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>Изменить даты задачи</summary>
    <p className={w.muted}>{startKkrHint}</p>
    {open&&<QueryState loading={query.isLoading} error={query.error} retry={()=>void query.refetch()}>
      {query.data&&<AccountingDateForm inputs={query.data} refresh={()=>query.refetch()}/>}
    </QueryState>}
  </details>;
}

const dateRevision = (inputs: TaskInputs) => `${inputs.revision}:${inputs.public_revision}`;

function AccountingDateForm({ inputs, refresh }: { inputs: TaskInputs; refresh: () => Promise<unknown> }) {
  const client = useQueryClient();
  const initial = {
    start: taskDateDraft(inputs.starts_at, inputs.starts_all_day),
    deadline: taskDateDraft(inputs.deadline_at, inputs.deadline_all_day),
  };
  const [draft, setDraft] = useState(initial);
  const startChanged = taskDateChanged(draft.start, initial.start);
  const deadlineChanged = !!draft.deadline.value && taskDateChanged(draft.deadline, initial.deadline);

  return <ActionForm
    revisionKey={dateRevision(inputs)}
    onConflict={refresh}
    externalState={draft}
    savedExternalState={initial}
    onReplaceWithSaved={() => setDraft(initial)}
    resetFieldsOnSuccess={["reason"]}
    submitDisabled={!startChanged && !deadlineChanged}
    fields={[{ name: "reason", label: "Причина изменения дат", required: true }]}
    beforeFields={form => <>
      <TaskDateField name="starts_at" label="Начало задачи, МСК" {...draft.start} disabled={form.isSubmitting}
        onChange={(value, allDay) => setDraft(previous => ({ ...previous, start: { value, allDay } }))} />
      <TaskDateField name="deadline_at" label="Дедлайн, МСК" {...draft.deadline} min={inputs.assigned_at}
        onChange={(value, allDay) => setDraft(previous => ({ ...previous, deadline: { value, allDay } }))}
        end required={!!inputs.deadline_at} disabled={form.isSubmitting} />
    </>}
    onSubmit={async (values, _, revisionKey) => {
      const [expectedRevision, expectedPublicRevision] = revisionKey!.split(":").map(Number);
      const saved = await tasksApi.updateInputs(inputs.task_id, {
        expected_revision: expectedRevision,
        ...(startChanged ? {
          expected_public_revision: expectedPublicRevision,
          starts_at: toTaskDateUtc(draft.start.value, draft.start.allDay),
          starts_all_day: !!draft.start.value && draft.start.allDay,
        } : {}),
        ...(deadlineChanged ? {
          deadline_at: toTaskDateUtc(draft.deadline.value, draft.deadline.allDay, true),
          deadline_all_day: draft.deadline.allDay,
        } : {}),
        reason: text(values, "reason"),
      });
      client.setQueryData(["assessments", "task", inputs.task_id], saved);
      await Promise.all([
        client.invalidateQueries({ queryKey: ["accounting-batch", inputs.task_id] }),
        client.invalidateQueries({ queryKey: ["tasks"] }),
        client.invalidateQueries({ queryKey: ["history", "task", inputs.task_id] }),
        client.invalidateQueries({ queryKey: ["kkr-history"] }),
        client.invalidateQueries({ queryKey: ["calendar"] }),
        client.invalidateQueries({ queryKey: ["summary"] }),
        client.invalidateQueries({ queryKey: ["summaryVersions"] }),
        client.invalidateQueries({ queryKey: ["season-statistics"] }),
        client.invalidateQueries({ queryKey: keys.blockKkr }),
        client.invalidateQueries({ queryKey: keys.eventKkr }),
      ]);
      return { revisionKey: dateRevision(saved) };
    }}
  />;
}
