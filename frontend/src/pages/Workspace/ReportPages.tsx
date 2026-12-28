import { canRetainData } from "../../utils/api/request";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  Page,
  Card,
  QueryState,
  RouteLink,
  Badge,
  Empty,
  Glyph,
} from "../../components/Workspace/WorkspaceUI";
import { Markdown } from "../../components/Workspace/WorkspaceMarkdown";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { text } from "../../components/Workspace/formValues";
import {
  AttachmentPicker,
  Attachments,
} from "../../components/Workspace/Attachments";
import { reportsApi } from "../../utils/api/reports.api";
import { eventsApi } from "../../utils/api/events.api";
import { seasonsApi } from "../../utils/api/seasons.api";
import { richText, type FileRef, type Report, type Subevent } from "../../utils/api/contract";
import { can } from "../../utils/session";
import { displayDate, moscowInput, toUtc } from "../../utils/dates";
import { getContactRoute, getEventRoute, getMeetingRoute, getReportRoute, getSubeventRoute } from "../../utils/routes";
import { useWorkspaceActions } from "../../utils/hooks/useWorkspace";
import s from "../../components/Workspace/Workspace.module.css";
const template =
  "## Что сделали\n\n\n## Проблемы\n\n\n## Дальнейшие планы\n\n\n## Необходимая помощь\n\n";
const ownerRoute = (kind: string, id: string) => kind === "event" ? getEventRoute(id) : getSubeventRoute(id);
const ownerReports = (kind: string, id: string) => `/reports?owner_kind=${encodeURIComponent(kind)}&owner_id=${encodeURIComponent(id)}`;
/** `seasons` labels each report with its instance's season, as the history needs (A-EVT-5);
 *  `owners` names the event or subevent in lists that mix them. */
function ReportLinks({ reports, seasons, owners = false }: { reports: Report[]; seasons?: Map<string, string>; owners?: boolean }) {
  return (
    <ul className={s.list}>
      {reports.map((r) => (
        <li key={r.report_id}>
          <RouteLink to={getReportRoute(r.report_id)}>{r.title}</RouteLink>{" "}
          {owners && r.owner_title && <><span className={s.muted}>{r.owner_title}</span>{" "}</>}
          <Badge tone={r.kind === "final" ? "mint" : undefined}>{r.kind === "final" ? "Финальный" : "Регулярный"}</Badge>{" "}
          {seasons && <Badge>Сезон: {seasons.get(r.season_id) ?? "недоступен"}</Badge>}{" "}
          <span className={s.muted}>
            {r.state === "published"
              ? `${seasons ? "Последняя версия" : "Публикация"} ${displayDate(r.published_at)}`
              : "Черновик"}
          </span>
        </li>
      ))}
    </ul>
  );
}
export function ReportsPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { perform } = useWorkspaceActions();
  const kind = params.get("owner_kind");
  const ownerId = params.get("owner_id") ?? "";
  const valid = kind === "event" || kind === "subevent";
  const owner = useQuery({
    queryKey: ["events", "report-owner", kind, ownerId],
    queryFn: async () =>
      kind === "event"
        ? await eventsApi.get(ownerId)
        : await eventsApi.subevent(ownerId),
    enabled: valid && !!ownerId,
  });
  const query = useQuery({
    queryKey: ["reports", "list", kind, ownerId],
    queryFn: () =>
      reportsApi.list(
        valid && ownerId ? { owner_kind: kind, owner_id: ownerId } : {},
      ),
  });
  const filtered = valid && !!ownerId, ownerTitle = filtered ? owner.data?.title : undefined;
  const finalOnly = can(owner.data, "event_read_only");
  const hasFinal = query.data?.items.some((item) => item.kind === "final");
  // The server filters a team's reports to an empty list for people who may not read them, such as
  // outsiders or the team's HR curator; say so instead of "none yet". Capabilities are empty only in a
  // closed season, whose snapshot readers the server decides by itself.
  const sub = kind === "subevent" ? (owner.data as Subevent | undefined) : undefined;
  const refused = !!sub && query.data?.items.length === 0 && (sub.working_access === false || (sub.capabilities.length > 0 && !can(sub, "view_reports")));
  return (
    <Page
      title={ownerTitle ? `Отчёты · ${ownerTitle}` : "Отчёты"}
      actions={<>{ownerTitle && <RouteLink to={ownerRoute(kind!, ownerId)}><Glyph name="arrow_back" />{ownerTitle}</RouteLink>}<RouteLink to="/reports/history">Поиск по истории</RouteLink></>}
    >
      <div className={s.stack}>
        {/* A missing or closed owner is said as such, not as an empty list (GL-21). */}
        <QueryState keepDataOnError={!!query.data}
        loading={query.isLoading || owner.isLoading} error={owner.error ?? query.error}>
          <Card>
            <ReportLinks reports={query.data?.items ?? []} owners={!filtered} />
            {refused ? <Empty>Отчёты подмероприятия доступны только его команде.</Empty> : query.data?.items.length === 0 && <Empty>Отчётов пока нет.</Empty>}
          </Card>
        </QueryState>
        {can(owner.data, "create_report") && valid && (!finalOnly || (query.isSuccess && !hasFinal)) && (
          <Card title={finalOnly ? "Финальный отчёт" : "Новый отчёт"}>
            {finalOnly && <p>Мероприятие закрыто. К черновику финального отчёта можно прикрепить файлы.</p>}
            <ActionForm
              beforeFields={(form) => (
                <button
                  type="button"
                  className={s.button}
                  disabled={!!form.values.body}
                  onClick={(event) => {
                    void form.setFieldValue("body", template);
                    event.currentTarget.form?.querySelector("textarea")?.focus();
                  }}
                >
                  Вставить шаблон отчёта
                </button>
              )}
              fields={[
                { name: "title", label: "Название", required: true },
                ...(finalOnly ? [] : [{
                  name: "kind",
                  label: "Тип отчёта",
                  type: "select" as const,
                  required: true,
                  value: "regular",
                  options: [
                    { value: "regular", label: "Регулярный" },
                    { value: "final", label: "Финальный" },
                  ],
                }]),
                {
                  name: "body",
                  label: "Текст в Markdown",
                  type: "textarea",
                  hint: "Файлы можно прикрепить после создания черновика.",
                },
              ]}
              onSubmit={async (v) => {
                await perform(async () => {
                  const r = await reportsApi.create({
                    owner_kind: kind,
                    owner_id: ownerId,
                    title: text(v, "title"),
                    kind: finalOnly ? "final" : text(v, "kind") as "regular" | "final",
                    content: richText(text(v, "body")),
                    file_ids: [],
                  });
                  navigate(getReportRoute(r.report_id));
                });
              }}
              submitLabel="Создать черновик"
            />
          </Card>
        )}
      </div>
    </Page>
  );
}
function ReportEditor({ report }: { report: Report }) {
  const { perform, refresh } = useWorkspaceActions();
  // The publish form follows our own revision immediately, even while the GET is pending.
  const [saved, setSaved] = useState<Report>();
  const latest = saved && saved.revision > report.revision ? saved : report;
  const draft = latest.draft_content ?? latest.content;
  const savedFiles = latest.draft_files ?? latest.files;
  const hasContent = !!draft.body.trim() || savedFiles.length > 0;
  const [files, setFiles] = useState<FileRef[]>(savedFiles);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const savedPreview = (
    <>
      <Markdown content={draft} />
      <Attachments files={savedFiles} />
    </>
  );
  return (
    <Card title="Следующая редакция">
      <p>
        Опубликованная версия остаётся доступной читателям до новой публикации.
        Сохранённый черновик доступен соавторам.
      </p>
      {/* Title, text and attachments are one draft; the preview of the saved draft sits beside its save. */}
      <ActionForm
        disabled={busy}
        externalState={files}
        savedExternalState={savedFiles}
        externalBusy={busy}
        revision={latest.revision}
        record={`report:${report.report_id}`}
        savedDetails={<Attachments files={savedFiles} />}
        onReplaceWithSaved={() => setFiles(savedFiles)}
        fields={[
          {
            name: "title",
            label: "Название",
            required: true,
            value: latest.draft_title ?? latest.title,
          },
          {
            name: "body",
            label: "Текст в Markdown",
            type: "markdown",
            rows: 12,
            value: draft.body,
          },
        ]}
        onSubmit={async (v, expectedRevision) => {
          const updated = await perform(() =>
            reportsApi.update(report.report_id, {
              expected_revision: expectedRevision!,
              title: text(v, "title"),
              content: richText(text(v, "body")),
              file_ids: files.map((f) => f.file_id),
            }),
          );
          setSaved(updated);
          return updated;
        }}
        onConflict={refresh}
        submitLabel="Сохранить черновик"
        actions={
          <button
            type="button"
            className={`${s.button} ${s.toggle}`}
            aria-pressed={preview}
            onClick={() => setPreview(!preview)}
          >
            Предпросмотр сохранённого черновика
          </button>
        }
      >
        <AttachmentPicker
          owner_kind="report"
          owner_id={report.report_id}
          purpose="report"
          files={files}
          onChange={setFiles}
          onBusyChange={setBusy}
          uploadLabel="Прикрепить файлы"
        />
      </ActionForm>
      {preview && savedPreview}
      {can(report, "publish_report") && (
        <ActionForm
          revision={latest.revision}
          record={`report:${report.report_id}`}
          savedDetails={savedPreview}
          fields={[]}
          submitDisabled={busy || !hasContent}
          submitLabel="Опубликовать сохранённый отчёт"
          onSubmit={async (_v, expectedRevision) => {
            return perform(() =>
              reportsApi.publish(report.report_id, {
                expected_revision: expectedRevision!,
              }),
            );
          }}
          onConflict={refresh}
        >
          {!hasContent && (
            <p className={s.muted} role="status">
              Для публикации добавьте текст или прикрепите файл и сохраните черновик.
            </p>
          )}
        </ActionForm>
      )}
    </Card>
  );
}
export function ReportPage() {
  const { id = "" } = useParams();
  const query = useQuery({
    queryKey: ["reports", id],
    queryFn: () => reportsApi.get(id),
  });
  const report = query.data;
  const versions = useQuery({
    queryKey: ["reports", id, "versions"],
    queryFn: () => reportsApi.versions(id),
    enabled: can(report, "view_report_versions"),
  });
  // The history link is offered only for a series whose history the server opens (A-EVT-6).
  const series = useQuery({ queryKey: ["reports", "series"], queryFn: eventsApi.series, enabled: !!report });
  const historyReadable = !!report && !!series.data?.items.some((x) => x.series_id === report.report_series_id);
  return (
    <Page
      title={report?.title ?? "Отчёт"}
      actions={report ? <>
        <RouteLink to={ownerRoute(report.owner_kind, report.owner_id)}><Glyph name="arrow_back" />{report.owner_title || (report.owner_kind === "event" ? "Мероприятие" : "Подмероприятие")}</RouteLink>
        <RouteLink to={ownerReports(report.owner_kind, report.owner_id)}>Все отчёты</RouteLink>
      </> : <RouteLink to="/reports">Все отчёты</RouteLink>}
    >
      <QueryState
        keepDataOnError={!!query.data}
        loading={query.isLoading}
        error={query.error}
        retry={() => {
          void query.refetch();
        }}
      >
        {report && (
          <div className={s.stack}>
            <Card>
              <Badge tone={report.kind === "final" ? "mint" : undefined}>
                {report.kind === "final"
                  ? "Финальный отчёт"
                  : "Регулярный отчёт"}
              </Badge>
              <p>
                {report.state === "published"
                  ? `Версия ${report.published_version} · ${displayDate(report.published_at)}`
                  : "Отчёт ещё не опубликован"}
              </p>
              {report.state === "published" && (
                <>
                  <Markdown content={report.content} />
                  <Attachments files={report.files} />
                </>
              )}
              {historyReadable && (
                <RouteLink
                  to={`/reports/history?series_id=${encodeURIComponent(report.report_series_id)}`}
                >
                  Все годы этой серии
                </RouteLink>
              )}
            </Card>
            {can(report, "edit_report") && (
              <ReportEditor key={id} report={report} />
            )}
            {can(report, "view_report_versions") && (
              <Card title="Опубликованные версии">
                <QueryState loading={versions.isLoading} error={versions.error}>
                  {versions.data?.items.map((v) => (
                    <details key={v.version} className={s.details}>
                      <summary>
                        Версия {v.version} · {displayDate(v.published_at)} ·{" "}
                        {v.published_by?.user_id
                          ? <RouteLink to={getContactRoute(v.published_by.user_id)}>{v.published_by.display_name}</RouteLink>
                          : v.published_by?.display_name ?? "Бывший участник"}
                      </summary>
                      <h3>{v.title}</h3>
                      <Markdown content={v.content} />
                      <Attachments files={v.files} />
                    </details>
                  ))}
                  {versions.data?.items.length === 0 && (
                    <Empty>Публикаций ещё нет.</Empty>
                  )}
                </QueryState>
              </Card>
            )}
          </div>
        )}
      </QueryState>
    </Page>
  );
}
export function ReportHistoryPage() {
  const [params, setParams] = useSearchParams();
  const series = useQuery({
    queryKey: ["reports", "series"],
    queryFn: eventsApi.series,
  });
  const seriesId = params.get("series_id") ?? "";
  const year = params.get("year") ?? "";
  const query = useQuery({
    queryKey: ["reports", "history", seriesId, year],
    queryFn: () =>
      reportsApi.history(seriesId, year ? Number(year) : undefined),
    enabled: !!seriesId,
  });
  const seasons = useQuery({ queryKey: ["seasons"], queryFn: seasonsApi.list });
  const seasonTitles = new Map(seasons.data?.items.map((x) => [x.season_id, x.title]));
  return (
    <Page
      title="История отчётов"
      description="Доступные опубликованные отчёты за все сохранённые годы. Права редактирования определяет каждый отчёт."
    >
      <Card>
        <ActionForm
          key={seriesId}
          fields={[
            {
              name: "series",
              label: "Серия мероприятия",
              type: "select",
              required: true,
              value: seriesId,
              options: series.data?.items.map((x) => ({
                value: x.series_id,
                label: x.title,
              })),
            },
            {
              name: "year",
              label: "Год, необязательно",
              type: "number",
              min: 2000,
              max: 2200,
              value: year,
            },
          ]}
          onSubmit={async (v) => {
            setParams({
              series_id: text(v, "series"),
              ...(text(v, "year") ? { year: text(v, "year") } : {}),
            });
          }}
          submitLabel="Показать отчёты"
        />
        <QueryState keepDataOnError={!!query.data} loading={query.isLoading} error={query.error}>
          {seriesId && <ReportLinks reports={query.data?.items ?? []} seasons={seasonTitles} owners />}
          {seriesId && query.data?.items.length === 0 && (
            <Empty>Нет доступных отчётов за этот период.</Empty>
          )}
        </QueryState>
      </Card>
    </Page>
  );
}
export function MeetingPage() {
  const { kind = "", id = "" } = useParams();
  const valid = kind === "event" || kind === "subevent";
  const client = useQueryClient();
  const apiKind = kind === "event" ? "events" : "subevents";
  const { perform, refresh } = useWorkspaceActions();
  // A removed announcement starts a new one from revision 0 with empty fields.
  const [removed, setRemoved] = useState(0);
  const owner = useQuery({
    queryKey: ["events", "meeting-owner", kind, id],
    queryFn: async () =>
      kind === "event" ? await eventsApi.get(id) : await eventsApi.subevent(id),
    enabled: valid,
  });
  const ownerReadable = !!owner.data && (!owner.error || canRetainData(owner.error));
  const mayViewMeeting = ownerReadable && can(owner.data, "view_meeting");
  const query = useQuery({
    queryKey: ["events", "meeting", kind, id],
    queryFn: () => eventsApi.meeting(apiKind, id),
    enabled: valid && mayViewMeeting,
  });
  // One request, filtered by the server per team; it starts with the owner and stops once the owner is refused.
  const teams = useQuery({
    queryKey: ["events", "meeting-teams", id],
    enabled: kind === "event" && (!owner.isFetched || ownerReadable),
    queryFn: async () => (await eventsApi.teamMeetings(id)).items,
  });
  useEffect(() => {
    if (!owner.isFetched) return;
    if (!mayViewMeeting) client.removeQueries({ queryKey: ["events", "meeting", kind, id], exact: true });
    if (!ownerReadable) client.removeQueries({ queryKey: ["events", "meeting-teams", id], exact: true });
  }, [client, owner.isFetched, ownerReadable, mayViewMeeting, kind, id]);
  // Cached announcements never override the current owner's permissions.
  const meeting = mayViewMeeting && (!query.error || canRetainData(query.error)) ? query.data : undefined;
  // Without view_meeting the page names the reason and never tells whether a meeting exists:
  // a closed season empties everybody's capabilities, a team keeps its working access then.
  // An open season's HR curator also has working access, but keeps other capabilities.
  const seasons = useQuery({ queryKey: ["seasons"], queryFn: seasonsApi.list, enabled: kind === "event" && ownerReadable && !mayViewMeeting });
  const seasonClosed = kind === "event"
    ? seasons.data?.items.find((season) => season.season_id === (owner.data as { season_id?: string } | undefined)?.season_id)?.state === "closed"
    : !!(owner.data as Subevent | undefined)?.working_access && (owner.data as Subevent).capabilities.length === 0;
  const restricted = seasonClosed
    ? "Сезон закрыт: созвоны прошлых сезонов не показываются."
    : kind === "event"
      ? "Главный созвон доступен только его участникам. Доступные вам созвоны команд показаны ниже."
      : "Созвон доступен только команде подмероприятия.";
  const ownerTitle = ownerReadable ? owner.data!.title : undefined;
  if (!valid)
    return (
      <Page title="Созвон">
        <Empty>Неверный адрес созвона.</Empty>
      </Page>
    );
  return (
    <Page
      title={`${kind === "event" ? "Созвоны мероприятия" : "Созвон команды"}${ownerTitle ? ` · ${ownerTitle}` : ""}`}
      description={
        kind === "event"
          ? "Главный созвон и доступные вам созвоны команд подмероприятий."
          : "Объявление для участников подмероприятия."
      }
      actions={ownerTitle && <RouteLink to={ownerRoute(kind, id)}><Glyph name="arrow_back" />{ownerTitle}</RouteLink>}
    >
      <div className={s.stack}>
        <QueryState
          keepDataOnError={!!query.data}
          loading={owner.isLoading || query.isLoading}
          error={owner.error || query.error}
          retry={() => {
            void owner.refetch().then((result) => {
              if (!result.error && can(result.data, "view_meeting")) void query.refetch();
            });
          }}
        >
          <Card title={kind === "event" ? "Главный созвон" : undefined}>
            {ownerReadable && !mayViewMeeting ? (
              <p className={s.muted}>{restricted}</p>
            ) : meeting ? (
              <>
                <h2>{meeting.title}</h2>
                <p>{displayDate(meeting.starts_at)}</p>
                <a
                  className={`${s.linkButton} ${s.primary}`}
                  href={meeting.join_url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Glyph name="videocam" />
                  Подключиться
                </a>
              </>
            ) : (
              <Empty>Созвон пока не назначен.</Empty>
            )}
          </Card>
        </QueryState>
        {kind === "event" && ownerReadable && (
          <Card title="Созвоны команд">
            <QueryState loading={teams.isLoading} error={teams.error} retry={() => { void teams.refetch(); }}>
              <div className={s.stack}>
                {teams.data?.map(({ subevent_id, subevent_title, meeting: announcement }) => (
                  <section key={subevent_id}>
                    <h3>{announcement.title}</h3>
                    <p className={s.muted}>{subevent_title} · {displayDate(announcement.starts_at)}</p>
                    <RouteLink to={getMeetingRoute("subevent", subevent_id)}>Открыть созвон команды</RouteLink>
                  </section>
                ))}
                {teams.data?.length === 0 && <Empty>Назначенных созвонов доступных вам команд пока нет.</Empty>}
              </div>
            </QueryState>
          </Card>
        )}
        {mayViewMeeting && query.isFetched && (!query.error || (meeting && canRetainData(query.error))) &&
          (can(meeting, "edit_meeting") ||
            (!meeting && can(owner.data, "edit_meeting"))) && (
            <Card title="Объявление созвона">
              <ActionForm
                key={`${apiKind}/${id}/${removed}`}
                revision={meeting?.revision ?? 0}
                revisionKey={meeting?.meeting_id ?? ""}
                // One announcement's own saves move its removal's baseline. A removed and newly
                // announced meeting is another record: its counter starts again (new meeting_id).
                record={meeting ? `meeting:${meeting.meeting_id}` : undefined}
                fields={[
                  {
                    name: "title",
                    label: "Название",
                    required: true,
                    value: meeting?.title ?? "",
                  },
                  {
                    name: "starts",
                    label: "Начало, МСК",
                    type: "datetime-local",
                    required: true,
                    value: meeting ? moscowInput(meeting.starts_at) : "",
                  },
                  {
                    name: "url",
                    label: "Ссылка на подключение",
                    type: "url",
                    required: true,
                    value: meeting?.join_url ?? "",
                  },
                ]}
                onSubmit={async (v, expectedRevision, expectedId) => {
                  const fields = {
                    title: text(v, "title"),
                    starts_at: toUtc(text(v, "starts")),
                    join_url: text(v, "url"),
                  };
                  const saved = await perform(() =>
                    eventsApi.saveMeeting(
                      apiKind,
                      id,
                      expectedId
                        ? { ...fields, expected_revision: expectedRevision!, expected_meeting_id: expectedId }
                        : fields,
                    ),
                  );
                  return { revision: saved.revision, revisionKey: saved.meeting_id };
                }}
                onConflict={refresh}
              />
              {meeting && can(meeting, "delete_meeting") && (
                <ActionForm
                  key={meeting.meeting_id}
                  revision={meeting.revision}
                  record={`meeting:${meeting.meeting_id}`}
                  onConflict={refresh}
                  fields={[]}
                  submitLabel="Снять объявление"
                  variant="danger"
                  confirm={{
                    label: "Да, снять",
                    text: `Снять объявление «${meeting.title}»? Участники больше не увидят время и ссылку на созвон.`,
                  }}
                  onSubmit={async (_v, expectedRevision) => {
                    // The answer itself says there is no announcement: the form starts anew from
                    // revision 0 at once, not from the removed one until the reread (PF-02).
                    await perform(async () => {
                      await eventsApi.deleteMeeting(apiKind, id, {
                        expected_revision: expectedRevision!,
                        expected_meeting_id: meeting.meeting_id,
                      });
                      client.setQueryData(["events", "meeting", kind, id], null);
                    });
                    setRemoved((n) => n + 1);
                  }}
                />
              )}
            </Card>
          )}
      </div>
    </Page>
  );
}
