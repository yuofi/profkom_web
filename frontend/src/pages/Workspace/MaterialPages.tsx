import { ReadGuide } from "../../components/Workspace/Collection";
import { pilot } from "../../utils/api/collection.api";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useId, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  Page,
  Card,
  QueryState,
  RouteLink,
  Badge,
  Empty,
  Glyph,
} from "../../components/Workspace/WorkspaceUI";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { UrlSearchInput } from "../../components/Workspace/UrlSearchInput";
import { materialsApi } from "../../utils/api/materials.api";
import { can, useSession } from "../../utils/session";
import { useWorkspaceActions } from "../../utils/hooks/useWorkspace";
import { BrandedHeader } from "../../components/Workspace/BrandedHeader";
import { SectionHomeLink } from "../../components/Workspace/SectionHomeLink";
import { GUIDES_SECTION_LABEL } from "../../components/Workspace/sections";
import {
  kkrPracticeRoles,
  TRACKER_GUIDE_MATERIAL_ID,
  requestTrackerPractice,
  KKR_GUIDE_MATERIAL_ID,
  requestKkrPractice,
  canUseSiteTour,
  PARTICIPANT_GUIDE_MATERIAL_ID,
  requestSiteTour,
} from "../../components/Workspace/siteTourLaunch";
import { UnsavedChangesScope } from "../../components/Workspace/UnsavedChanges";
import { canRetainData, normalizeApiError } from "../../utils/api/request";
import type { Material } from "../../utils/api/contract";
import { displayDate } from "../../utils/dates";
import { getMaterialCreateRoute } from "../../utils/routes";
import { MaterialAudience } from "../../components/Workspace/MaterialAudience";
import u from "./MaterialWorkspace.module.css";
import s from "../../components/Workspace/Workspace.module.css";
import cards from "./MaterialCards.module.css";
// The catalogue needs neither the Markdown renderer nor the editor: each loads where it is shown.
const MaterialContent = lazy(() =>
  import("../../components/Workspace/MaterialContent").then((module) => ({
    default: module.MaterialContent,
  })),
);
const MaterialEditor = lazy(() =>
  import("./MaterialEditor").then((module) => ({ default: module.MaterialEditor })),
);
const loading = (
  <p className={s.muted} role="status">
    Загружаем…
  </p>
);
// The sections of the catalogue in their order; a kind the list does not know reads as a document, as its badge does.
const SECTIONS = [
  { kind: "kmb", label: "КМБ" },
  { kind: "general", label: "Общие документы" },
  { kind: "guide", label: "Гайды блоков" },
];
const sectionOf = (m: Material) =>
  m.catalog_section ?? (SECTIONS.some((section) => section.kind === m.kind) ? m.kind : "general");
export function MaterialsPage() {
  const { session } = useSession();
  const [params, setParams] = useSearchParams();
  const kind = ["kmb", "guide", "general"].includes(params.get("kind") ?? "")
    ? params.get("kind")!
    : "";
  // Filters live in the URL, so Back and a shared link keep them (GL-29).
  const setParam = (key: string, value: string) =>
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  const search = params.get("q") ?? "",
    setSearch = (value: string) => setParam("q", value),
    setKind = (value: string) => setParam("kind", value);
  const query = useQuery({
    queryKey: ["materials"],
    queryFn: materialsApi.list,
  });
  const headingId = useId();
  const visibleItems = (query.data?.items ?? []).filter(
    (m) =>
      (!kind || (m.catalog_section ?? m.kind) === kind) &&
      `${m.title} ${m.description}`
        .toLocaleLowerCase("ru")
        .includes(search.trim().toLocaleLowerCase("ru")),
  );
  const clearFilters = () =>
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete("q");
        next.delete("kind");
        return next;
      },
      { replace: true },
    );
  // КМБ and documents first, then published guides; guides still in preparation fold away.
  const byTitle = (a: Material, b: Material) => a.title.localeCompare(b.title, "ru");
  const ready = visibleItems.filter((m) => !m.placeholder).sort(byTitle);
  const preparing = visibleItems.filter((m) => m.placeholder).sort(byTitle);
  // «Все гайды» shows each nonempty section under its title and count; a chosen section
  // is the filter's own, so it needs no title (D-09).
  const groups = SECTIONS.map((section) => ({
    ...section,
    items: ready.filter((m) => sectionOf(m) === section.kind),
  })).filter((group) => group.items.length > 0);
  return (
    <Page
      title={GUIDES_SECTION_LABEL}
      description="КМБ, гайды и полезные документы для работы."
      actions={
        can(session, "create_material") && (
          <RouteLink to={getMaterialCreateRoute()}>
            <Glyph name="add" />
            Создать материал
          </RouteLink>
        )
      }
    >
      <div className={s.stack}>
        <div className={s.filters} data-site-tour-anchor="guide-filters">
          <label className={s.field}>
            Поиск
            <UrlSearchInput value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
          <label className={s.field}>
            Раздел
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">Все гайды</option>
              <option value="kmb">КМБ</option>
              <option value="guide">Гайды блоков</option>
              <option value="general">Общие документы</option>
            </select>
          </label>
        </div>
        <QueryState
          keepDataOnError={!!query.data}
          loading={query.isLoading}
          error={query.error}
          retry={() => {
            void query.refetch();
          }}
        >
          {kind
            ? ready.length > 0 && <MaterialCards items={ready} />
            : groups.map((group) => (
                <MaterialSection
                  key={group.kind}
                  id={`${headingId}-${group.kind}`}
                  label={group.label}
                  items={group.items}
                />
              ))}
          {preparing.length > 0 && (
            <details
              className={s.details}
              open={!ready.length || kind === "guide" || !!search.trim()}
            >
              <summary>Гайды блоков в подготовке · {preparing.length}</summary>
              <MaterialCards items={preparing} />
            </details>
          )}
          {!!query.data?.items.length && !visibleItems.length && (
            <Empty>
              {"Ничего не найдено. Измените условия поиска или "}
              <button className={s.button} onClick={clearFilters}>
                Сбросить фильтры
              </button>
              .
            </Empty>
          )}
          {query.data?.items.length === 0 && (
            <Empty>
              Гайды готовятся. Начните с КМБ или уточните у мастера блока, какие документы нужны для
              первой задачи.
            </Empty>
          )}
        </QueryState>
        {can(session, "restore_material") && <DeletedMaterials />}
      </div>
    </Page>
  );
}
/** A section of «Все гайды»: its title with the count, then its cards titled one level below. */
function MaterialSection({ id, label, items }: { id: string; label: string; items: Material[] }) {
  return (
    <>
      <h2 id={id} className={cards.groupTitle}>
        {label} <span className={s.muted}>· {items.length}</span>
      </h2>
      <MaterialCards items={items} labelledBy={id} heading="h3" />
    </>
  );
}
function MaterialCards({
  items,
  labelledBy,
  heading: Heading = "h2",
}: {
  items: Material[];
  labelledBy?: string;
  heading?: "h2" | "h3";
}) {
  return (
    <div
      className={cards.grid}
      role={labelledBy ? "group" : undefined}
      aria-labelledby={labelledBy}
    >
      {items.map((m) => (
        <MaterialCard key={m.material_id} material={m} heading={Heading} />
      ))}
    </div>
  );
}
/** The whole card opens the material: its title is the link, stretched over the card (D-09). */
function MaterialCard({
  material: m,
  heading: Heading,
}: {
  material: Material;
  heading: "h2" | "h3";
}) {
  const metaId = useId();
  return (
    <Card className={cards.card}>
      <Heading className={cards.title}>
        <Link
          className={cards.link}
          to={`/materials/${encodeURIComponent(m.material_id)}`}
          aria-describedby={metaId}
        >
          {m.title}
        </Link>
      </Heading>
      {/* The badges and one line of the description; the full text is on the material's page. */}
      <div className={cards.meta} id={metaId}>
        <div className={s.badges}>
          <Badge tone={m.kind === "kmb" ? "yellow" : m.kind === "guide" ? "lilac" : "sky"}>
            {m.kind === "kmb" ? "КМБ" : m.kind === "guide" ? "Гайд" : "Документ"}
          </Badge>
          {m.audience === "block" && <Badge tone="peach">Для участников блока</Badge>}
          {m.audience === "leadership" && (
            <Badge tone="peach">{m.material_id === KKR_GUIDE_MATERIAL_ID
              ? "Для тех, кто заполняет ККР" : "Для руководителей и заместителей"}</Badge>
          )}
        </div>
        {m.description && <p className={cards.description}>{m.description}</p>}
      </div>
    </Card>
  );
}
function DeletedMaterials() {
  const { perform, refresh } = useWorkspaceActions();
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ["materials", "deleted"],
    queryFn: materialsApi.deleted,
    enabled: open,
  });
  return (
    <details className={s.details} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Удалённые материалы</summary>
      <QueryState keepDataOnError={!!query.data} loading={query.isLoading} error={query.error}>
        {query.data?.items.length === 0 && <Empty>Удалённых материалов нет.</Empty>}
        {query.data?.items.map((m) => (
          <Card key={m.material_id} title={m.title}>
            <p className={s.muted}>
              {m.deleted_at
                ? `Удалён ${new Date(m.deleted_at).toLocaleDateString("ru-RU")}. Через год материал можно удалить окончательно. Восстановление доступно до очистки корзины.`
                : "Дата удаления неизвестна. Автоматическое удаление не назначено."}
            </p>
            <ActionForm
              revision={m.revision}
              fields={[]}
              submitLabel="Восстановить"
              onSubmit={async (_v, expectedRevision) =>
                perform(() =>
                  materialsApi.restore(m.material_id, { expected_revision: expectedRevision! }),
                )
              }
              onConflict={refresh}
            />
          </Card>
        ))}
      </QueryState>
    </details>
  );
}
export function MaterialCreatePage() {
  const { session } = useSession();
  return can(session, "create_material") ? (
    <section className={`${s.page} ${u.page}`}>
      <UnsavedChangesScope>
        <Suspense fallback={loading}>
          <MaterialEditor />
        </Suspense>
      </UnsavedChangesScope>
    </section>
  ) : (
    <Page title="Новый материал">
      <Empty>Создание материалов недоступно.</Empty>
      <RouteLink to="/materials">Все гайды</RouteLink>
    </Page>
  );
}
export function MaterialPage() {
  const { id = "" } = useParams();
  const { session } = useSession();
  // The editor is a URL state (?edit=1): it survives a reload and Back, and opens only for
  // a manager of this material (GL-17).
  const [params, setParams] = useSearchParams(),
    editing = params.get("edit") === "1";
  const setEditing = (value: boolean) =>
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (value) next.set("edit", "1");
        else next.delete("edit");
        return next;
      },
      { replace: !value },
    );
  const query = useQuery({ queryKey: ["materials", id], queryFn: () => materialsApi.get(id) });
  // A denied refetch must hide both the cached title and the private draft.
  const m = !query.error || canRetainData(query.error) ? query.data : undefined;
  const manageable =
    !!m &&
    (can(m, "edit_material") ||
      can(m, "publish_material") ||
      can(m, "edit_audience") ||
      can(m, "delete_material") ||
      (m.owner_block_id === null && can(session, "manage_material_editors")));
  const missing = !!query.error && !m && [403, 404].includes(normalizeApiError(query.error).status);
  const journal = m?.published_content?.format === "journal-v1";
  const launch =
    m?.published_content &&
    (m.material_id === TRACKER_GUIDE_MATERIAL_ID
      ? requestTrackerPractice
      : m.material_id === KKR_GUIDE_MATERIAL_ID && kkrPracticeRoles(session).length > 0
        ? requestKkrPractice
        : m.material_id === PARTICIPANT_GUIDE_MATERIAL_ID && canUseSiteTour(session)
          ? requestSiteTour
          : undefined);
  const tourButton = launch && (
    <button type="button" className={`${s.button} ${s.primary}`} onClick={launch}>
      <Glyph name="school" />
      Запустить интерактивный гайд
    </button>
  );
  const Reading = journal ? "div" : Card;
  // A refusal or a lost right ends the edit mode; a later recovery opens read-only.
  const drop = editing && ((!!query.error && !canRetainData(query.error)) || (!!m && !manageable));
  useEffect(() => {
    if (drop) setEditing(false);
  });
  // A temporary refetch failure is shown above the editor, which keeps the draft.
  if (m && editing && manageable)
    return (
      <section className={`${s.page} ${u.page}`}>
        <QueryState
          loading={false}
          error={query.error}
          keepDataOnError
          retry={() => {
            void query.refetch();
          }}
        >
          <UnsavedChangesScope>
            <Suspense fallback={loading}>
              <MaterialEditor key={m.material_id} material={m} onClose={() => setEditing(false)} />
            </Suspense>
          </UnsavedChangesScope>
        </QueryState>
      </section>
    );
  return (
    <section className={`${s.page} ${u.page}`}>
      {/* The header and the way back stay when the material cannot be read (GL-28). */}
      {journal ? (
        <div className={u.header}>
          <div className={u.titleRow}>
            <SectionHomeLink to="/materials" label={GUIDES_SECTION_LABEL} />
            {manageable && (
              <button
                type="button"
                className={u.pencil}
                aria-label="Редактировать материал"
                title="Редактировать материал"
                onClick={() => setEditing(true)}
              >
                <Glyph name="edit" />
              </button>
            )}
          </div>
          {manageable && m && (
            <p className={s.description}>
              {m.published_at ? `Опубликовано ${displayDate(m.published_at)}` : "Опубликовано"}
              {m.draft_content ? " · есть неопубликованный черновик" : ""}
            </p>
          )}
        </div>
      ) : (
        <BrandedHeader className={u.header}>
          <div>
            <SectionHomeLink to="/materials" label={GUIDES_SECTION_LABEL} />
            <div className={u.titleRow}>
              <h1 className={s.title}>
                {m?.title ?? (missing ? "Материал недоступен" : "Материал")}
              </h1>
              {manageable && (
                <button
                  type="button"
                  className={u.pencil}
                  aria-label="Редактировать материал"
                  title="Редактировать материал"
                  onClick={() => setEditing(true)}
                >
                  <Glyph name="edit" />
                </button>
              )}
            </div>
            {m?.description && <p className={s.description}>{m.description}</p>}
            {manageable && m && (
              <p className={s.description}>
                {m.published_content
                  ? m.published_at
                    ? `Опубликовано ${displayDate(m.published_at)}`
                    : "Опубликовано"
                  : "Не опубликовано"}
                {m.draft_content ? " · есть неопубликованный черновик" : ""}
              </p>
            )}
          </div>
        </BrandedHeader>
      )}
      {missing ? (
        <div role="alert">
          <Empty>Материал не найден или доступ к нему закрыт.</Empty>
        </div>
      ) : (
        <QueryState
          loading={query.isLoading}
          error={query.error}
          keepDataOnError={!!m}
          retry={() => {
            void query.refetch();
          }}
        >
          {m && (
            <>
              {!journal && tourButton}
              <Reading className={u.reading}>
                {m.placeholder && m.community_url && (
                  <a
                    className={s.linkButton}
                    href={m.community_url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Сообщество блока
                  </a>
                )}
                {m.published_content ? (
                  <Suspense fallback={loading}>
                    <MaterialContent
                      headerAction={tourButton}
                      content={m.published_content}
                      materialId={m.material_id}
                      title={m.title}
                      description={m.description}
                    />
                  </Suspense>
                ) : (
                  <Empty>Материал ещё готовится. Опубликованный текст появится здесь.</Empty>
                )}
                {m.original_link && (
                  <a
                    className={s.linkButton}
                    href={m.original_link}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Открыть оригинал
                  </a>
                )}
              </Reading>
              {pilot &&
                session &&
                !session.service_account &&
                m.published_content &&
                [
                  PARTICIPANT_GUIDE_MATERIAL_ID,
                  KKR_GUIDE_MATERIAL_ID,
                  TRACKER_GUIDE_MATERIAL_ID,
                ].includes(m.material_id) && (
                  <ReadGuide key={m.material_id} id={session.user_id} material={m.material_id} />
                )}
              {m.audience && (
                <div className={u.audience}>
                  <MaterialAudience material={m} />
                </div>
              )}
            </>
          )}
        </QueryState>
      )}
      {!query.isLoading && (
        <Link className={s.linkButton} to="/materials">
          Все гайды
        </Link>
      )}
    </section>
  );
}
