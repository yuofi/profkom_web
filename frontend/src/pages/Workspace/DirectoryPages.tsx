import { EntityPicker } from "../../components/Workspace/EntityPicker";
import { Link } from "react-router-dom";
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { ContactExport } from "./ContactExport";
import { genderOptions } from "../../utils/contactFields";
import { useQuery } from "@tanstack/react-query";
import {
  Page,
  Card,
  QueryState,
  RouteLink,
  Empty,
  Glyph,
} from "../../components/Workspace/WorkspaceUI";
import { UnsavedChangesScope } from "../../components/Workspace/UnsavedChanges";
import { ContactDialog } from "../../components/Workspace/ContactDialog";
import d from "./DirectoryCards.module.css";
import { ActionForm, type Field } from "../../components/Workspace/ActionForm";
import { text, number } from "../../components/Workspace/formValues";
import { Avatar } from "../../components/Avatar/Avatar";
import { directoryApi } from "../../utils/api/directory.api";
import { membershipApi } from "../../utils/api/membership.api";
import { sessionApi } from "../../utils/api/session.api";
import { normalizeApiError, canRetainData } from "../../utils/api/request";
import type { ArchivedAccount, FormerContact, ParticipantCategory } from "../../utils/api/contract";
import { can, useSession } from "../../utils/session";
import { useWorkspaceActions } from "../../utils/hooks/useWorkspace";
import { displayDate } from "../../utils/dates";
import { ContactLinks } from "./ContactLinks";
import { getBlockRoute, getContactRoute } from "../../utils/routes";
import { ParticipantCategoryPanel } from "./ParticipantCategoryPanel";
import { useNarrowScreen } from "./useNarrowScreen";
import { useDirectorySearch } from "./useDirectorySearch";
import s from "../../components/Workspace/Workspace.module.css";
const contactNameOrder = new Intl.Collator("ru", { sensitivity: "base" });
const searchable = (value: string) => value.toLocaleLowerCase("ru").replaceAll("ё", "е");
/** Every word of the query, in any order, case and ё aside (PE-23). */
const matchesSearch = (parts: (string | number | null | undefined)[], query: string) => {
  const haystack = searchable(
    parts.filter((part) => part !== null && part !== undefined).join(" "),
  );
  return searchable(query)
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word.replace(/^@(?=\w)/, "")));
};
function Category({
  category,
  pending,
  chair,
  deputy,
  master,
  leadershipKnown,
  blocksKnown,
  rolesPending,
}: {
  category?: ParticipantCategory;
  pending: boolean;
  chair: boolean;
  deputy: boolean;
  master: boolean;
  leadershipKnown: boolean;
  blocksKnown: boolean;
  rolesPending: boolean;
}) {
  // A category is not necessarily the highest role while a higher rank is unknown.
  if (!leadershipKnown || (!chair && !deputy && !blocksKnown))
    return <span>{rolesPending ? "Роль загружается…" : "Роль недоступна"}</span>;
  const role = chair ? "chair" : deputy ? "deputy" : master ? "master" : category?.category;
  const labels = {
    chair: "Председатель",
    deputy: "Зам председателя",
    master: "Мастер",
    activist: "Активист",
    junior: "Джун",
  };
  return role ? (
    <span className={`${s.badge} ${d.roleBadge}`} data-contact-role={role}>
      {labels[role]}
    </span>
  ) : (
    <span>{pending ? "Категория загружается…" : "Категория недоступна"}</span>
  );
}
export function DirectoryPage() {
  const { session } = useSession();
  const { refresh } = useWorkspaceActions();
  const query = useQuery({
    queryKey: ["contacts"],
    queryFn: directoryApi.contacts,
  });
  const blockDirectory = useQuery({ queryKey: ["workspaceBlocks"], queryFn: membershipApi.blocks });
  const blockCards =
    (!blockDirectory.error || canRetainData(blockDirectory.error)
      ? blockDirectory.data
      : undefined) ?? [];
  const leadership = useQuery({ queryKey: ["leadership"], queryFn: sessionApi.leadership });
  const leaders =
    !leadership.error || canRetainData(leadership.error) ? leadership.data : undefined;
  const {
    active: filtering,
    query: matches,
    search,
    setSearch,
    funding,
    setFunding,
    gender,
    setGender,
  } = useDirectorySearch(query.isSuccess);
  const [block, setBlock] = useState("");
  const [category, setCategory] = useState("");
  const [course, setCourse] = useState("");
  const [selected, setSelected] = useState<{ id: number; mode: "manage" } | null>(null);
  // A phone shows each contact as a list row with a smaller avatar (D-08).
  const narrow = useNarrowScreen();
  const [filtersOpen, setFiltersOpen] = useState(
    () =>
      typeof window.matchMedia !== "function" || window.matchMedia("(min-width: 769px)").matches,
  );
  // The desktop hides the summary that toggles the filters: widening the window opens them (PE-09).
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(min-width: 769px)");
    const sync = (event: MediaQueryListEvent) => {
      if (event.matches) setFiltersOpen(true);
    };
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  const active = query.data?.filter((p) => p.in_profcom) ?? [];
  const participantIds = [...new Set(active.map((p) => p.user_id))].sort((a, b) => a - b);
  const categories = useQuery({
    queryKey: ["participantCategory", "batch", participantIds],
    queryFn: () => membershipApi.categories(participantIds),
    enabled: participantIds.length > 0,
  });
  const categoryData =
    categories.error && !canRetainData(categories.error) ? undefined : categories.data;
  const categoryByUser = new Map(categoryData?.map((item) => [item.user_id, item] as const) ?? []);
  const categoriesPending = participantIds.length > 0 && categories.isPending;
  const categoryFailed =
    categories.isError || (!!categoryData && participantIds.some((id) => !categoryByUser.has(id)));
  const blocks = Array.from(
    new Set([
      ...blockCards.map((item) => item.name),
      ...(query.data?.flatMap((p) =>
        p.blocks
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
      ) ?? []),
    ]),
  );
  // The course is the first digit of the group (owner, 2026-10-25): 301 is the third.
  const courseOf = (p: { group_number?: string | number | null }) =>
    /^\d/.test(String(p.group_number ?? "").trim()) ? String(p.group_number).trim()[0] : "";
  const courses = Array.from(new Set(active.map(courseOf).filter(Boolean))).sort();
  const filtered = (filtering ? matches.data : query.data)
    ?.filter(
      (p) =>
        p.in_profcom &&
        (!course || courseOf(p) === course) &&
        (!category || categoryByUser.get(p.user_id)?.category === category) &&
        (!block ||
          p.blocks
            .split(",")
            .map((x) => x.trim())
            .includes(block) ||
          blockCards.some(
            (item) => item.name === block && item.master?.user.user_id === p.user_id,
          )),
    )
    .sort(
      (a, b) =>
        contactNameOrder.compare(a.surname.trim(), b.surname.trim()) ||
        contactNameOrder.compare(a.name.trim(), b.name.trim()) ||
        contactNameOrder.compare(a.patronymic?.trim() ?? "", b.patronymic?.trim() ?? "") ||
        a.user_id - b.user_id,
    );
  const selectedPerson = query.data?.find((p) => p.user_id === selected?.id);
  // Archiving is decided per target by the server (PE-01): never the chair, and a chair
  // deputy only by the chair; the category read carries that capability.
  const mayArchive = (userId: number) => can(categoryByUser.get(userId), "archive_account");
  const mayManage = (userId: number) =>
    can(session, "edit_participant_category") || mayArchive(userId);
  return (
    <Page
      title="Контактная информация"
      actions={
        <div className={s.row}>
          {can(session, "restore_account") && (
            <RouteLink to="/admin/accounts">Архив аккаунтов</RouteLink>
          )}
          <RouteLink to="/contacts/former">Бывшие участники</RouteLink>
        </div>
      }
    >
      <div className={s.stack}>
        <div className={s.filters} data-site-tour-anchor="contact-search">
          <label className={`${s.field} ${s.search}`}>
            Поиск
            <input
              type="search"
              autoComplete="off"
              spellCheck={false}
              maxLength={320}
              placeholder="Имя, группа, почта, телефон или ник"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
        </div>
        <details
          data-site-tour-anchor="contact-filters"
          className={`${s.details} ${s.filterDetails}`}
          open={filtersOpen}
          onToggle={(e) => setFiltersOpen(e.currentTarget.open)}
        >
          <summary>
            Фильтры
            {[block, category, funding, course, gender].filter(Boolean).length > 0 &&
              ` · ${[block, category, funding, course, gender].filter(Boolean).length}`}
          </summary>
          <div className={s.filters}>
            <EntityPicker
              label="Блок"
              value={block}
              onChange={setBlock}
              placeholder="Все блоки"
              options={[
                { value: "", label: "Все блоки" },
                ...blocks.map((name) => ({ value: name, label: name, block: { name } })),
              ]}
            />
            <label className={s.field}>
              Категория
              <select value={category} onChange={(e) => setCategory(e.target.value)}>
                <option value="">Все категории</option>
                <option value="junior">Джуны</option>
                <option value="activist">Активисты</option>
              </select>
            </label>
            <label className={s.field}>
              Форма обучения
              <select value={funding} onChange={(e) => setFunding(e.target.value)}>
                <option value="">Все формы</option>
                <option value="budget">Бюджет</option>
                <option value="contract">Контракт</option>
              </select>
            </label>
            <label className={s.field}>
              Пол
              <select value={gender} onChange={(e) => setGender(e.target.value as typeof gender)}>
                <option value="">Все</option>
                {genderOptions.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <label className={s.field}>
              Курс
              <select value={course} onChange={(e) => setCourse(e.target.value)}>
                <option value="">Все курсы</option>
                {courses.map((c) => (
                  <option key={c} value={c}>
                    {c} курс
                  </option>
                ))}
              </select>
            </label>
          </div>
        </details>
        {category && categoriesPending && <p role="status">Загружаем категории участников…</p>}
        {categoryFailed && (
          <p role="alert">
            Часть категорий недоступна. Результат фильтра может быть неполным.{" "}
            <button className={s.button} onClick={() => void categories.refetch()}>
              Повторить загрузку категорий
            </button>
          </p>
        )}
        {filtered &&
          !query.error &&
          !(filtering && (matches.isFetching || matches.error)) &&
          !(category && (categoriesPending || categoryFailed)) &&
          !(block && (blockDirectory.isPending || blockDirectory.error)) && (
            <ContactExport
              key={filtered.map((person) => person.user_id).join(",")}
              people={filtered}
            />
          )}
        <QueryState
          loading={query.isLoading || (filtering && matches.isLoading)}
          error={query.error || (filtering && matches.error)}
          retry={() => {
            if (query.error || !filtering) void query.refetch();
            else void matches.refetch();
          }}
        >
          {leadership.isError && (
            <div role="alert" className={s.muted}>
              Роли руководства не удалось обновить.{" "}
              <button
                type="button"
                className={s.button}
                onClick={() => {
                  void leadership.refetch();
                }}
              >
                Повторить загрузку ролей
              </button>
            </div>
          )}
          {blockDirectory.isError && (
            <div role="alert" className={s.muted}>
              Блоки и должности мастеров не удалось обновить.{" "}
              <button
                type="button"
                className={s.button}
                onClick={() => {
                  void blockDirectory.refetch();
                }}
              >
                Повторить загрузку блоков
              </button>
            </div>
          )}
          {filtered && filtered.length > 0 && (
            <p className={s.results} role="status">
              Показано контактов: {filtered.length} из {active.length}
            </p>
          )}
          <div className={`${s.contactGrid} ${d.grid}`}>
            {filtered?.map((p) => (
              <Card key={p.user_id} className={d.card}>
                <div className={d.header}>
                  {/* Part of the card's stretched profile link: no own zoom, no extra tab stop (smoke FS-2). */}
                  <Avatar
                    src={p.photo_url}
                    size={narrow ? 40 : 48}
                    loading="lazy"
                    mode="disable"
                    alt=""
                  />
                  <div className={d.identity}>
                    <h2>
                      <Link className={d.profileLink} to={`/contacts/${p.user_id}`}>
                        {p.surname} {p.name} {p.patronymic}
                      </Link>
                    </h2>
                    <p className={d.summary}>{p.group_number || "Группа не указана"}</p>
                    {(leaders?.chair?.user_id === p.user_id ||
                      leaders?.deputies.some((person) => person.user_id === p.user_id)) && (
                      <p className={d.leadership}>
                        <svg
                          className={d.leadershipIcon}
                          width="16"
                          height="16"
                          viewBox="0 0 24 24"
                          fill={leaders?.chair?.user_id === p.user_id ? "currentColor" : "none"}
                          stroke="currentColor"
                          strokeWidth="1.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="m3 6 5 4 4-6 4 6 5-4-2 12H5L3 6Z" />
                          <path d="M5 21h14" />
                        </svg>
                        <span>
                          {leaders?.chair?.user_id === p.user_id
                            ? "Председатель"
                            : "Заместитель председателя"}
                        </span>
                      </p>
                    )}
                    <div className={d.blocks}>
                      {[
                        ...new Set([
                          ...p.blocks
                            .split(",")
                            .map((name) => name.trim())
                            .filter(Boolean),
                          ...blockCards
                            .filter((block) => block.master?.user.user_id === p.user_id)
                            .map((block) => block.name),
                        ]),
                      ].map((name, index) => {
                        const item = blockCards.find((block) => block.name === name);
                        const master = item?.master?.user.user_id === p.user_id;
                        return (
                          <span key={item?.block_id ?? name}>
                            {index > 0 && ", "}
                            <span
                              className={master ? d.masterBlock : undefined}
                              data-block-master={master || undefined}
                            >
                              {item ? (
                                <Link
                                  className={d.blockLink}
                                  to={getBlockRoute(item.block_id)}
                                  title={name}
                                  aria-description={master ? "Руководит блоком" : undefined}
                                >
                                  {master && (
                                    <svg
                                      className={d.masterIcon}
                                      width="14"
                                      height="14"
                                      viewBox="0 0 24 24"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="1.8"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      aria-hidden="true"
                                    >
                                      <path d="m3 6 5 4 4-6 4 6 5-4-2 12H5L3 6Z" />
                                      <path d="M5 21h14" />
                                    </svg>
                                  )}
                                  {name}
                                </Link>
                              ) : (
                                <span className={s.muted}>{name}</span>
                              )}
                            </span>
                          </span>
                        );
                      })}
                    </div>
                  </div>
                  {/* The whole card opens the profile, so it has no «Подробнее» row: the account management
                   * is a small button in the lower right corner, above the stretched link like the block links (D-08). */}
                  <div className={d.side}>
                    <div className={d.category}>
                      <Category
                        category={categoryByUser.get(p.user_id)}
                        pending={categoriesPending}
                        chair={leaders?.chair?.user_id === p.user_id}
                        deputy={!!leaders?.deputies.some((person) => person.user_id === p.user_id)}
                        master={blockCards.some(
                          (block) => block.master?.user.user_id === p.user_id,
                        )}
                        leadershipKnown={!!leaders}
                        blocksKnown={
                          !!blockDirectory.data &&
                          (!blockDirectory.error || canRetainData(blockDirectory.error))
                        }
                        rolesPending={leadership.isPending || blockDirectory.isPending}
                      />
                    </div>
                    {mayManage(p.user_id) && (
                      <button
                        className={d.manage}
                        type="button"
                        onClick={() => setSelected({ id: p.user_id, mode: "manage" })}
                      >
                        Управление аккаунтом
                      </button>
                    )}
                  </div>
                </div>
              </Card>
            ))}
          </div>
          {selectedPerson && selected && (
            <UnsavedChangesScope>
              <ContactDialog
                key={selected.id}
                title="Управление аккаунтом"
                onClose={() => setSelected(null)}
              >
                {mayManage(selectedPerson.user_id) ? (
                  <>
                    <p>
                      {selectedPerson.surname} {selectedPerson.name} {selectedPerson.patronymic}
                    </p>
                    {can(session, "edit_participant_category") && (
                      <section className={d.manageSection} aria-labelledby="manage-category">
                        <h3 id="manage-category">Категория участника</h3>
                        <ParticipantCategoryPanel userId={selectedPerson.user_id} />
                      </section>
                    )}
                    {can(session, "archive_account") && (
                      <section
                        className={`${d.manageSection} ${d.dangerZone}`}
                        aria-labelledby="manage-archive"
                      >
                        <h3 id="manage-archive">Архивация аккаунта</h3>
                        {mayArchive(selectedPerson.user_id) ? (
                          <details className={s.details}>
                            <summary>Архивировать аккаунт…</summary>
                            <p className={s.muted}>
                              Архивирование отключает вход и снимает назначения. Восстановить
                              аккаунт можно в архиве аккаунтов.
                            </p>
                            <ActionForm
                              fields={[
                                {
                                  name: "reason",
                                  label: "Причина архивирования аккаунта",
                                  required: true,
                                  type: "textarea",
                                },
                              ]}
                              submitLabel="Архивировать аккаунт"
                              variant="danger"
                              onSubmit={async (v) => {
                                await directoryApi.archive(
                                  selectedPerson.user_id,
                                  text(v, "reason"),
                                );
                                // Close first: the reread must not ask for the archived person's category (PE-14).
                                flushSync(() => setSelected(null));
                                await refresh();
                              }}
                            />
                          </details>
                        ) : categoryByUser.has(selectedPerson.user_id) ? (
                          <p className={s.muted}>
                            Председателя архивируют только после передачи поста, заместителей
                            председателя — только председатель.
                          </p>
                        ) : (
                          <p className={s.muted}>
                            {categoriesPending
                              ? "Проверяем, можно ли архивировать этот аккаунт…"
                              : "Не удалось проверить, можно ли архивировать этот аккаунт. Обновите страницу."}
                          </p>
                        )}
                      </section>
                    )}
                  </>
                ) : (
                  <p>Управление аккаунтом недоступно.</p>
                )}
              </ContactDialog>
            </UnsavedChangesScope>
          )}
          {filtered?.length === 0 && !(category && (categoriesPending || categoryFailed)) && (
            <Empty>Подходящих контактов нет.</Empty>
          )}
        </QueryState>
      </div>
    </Page>
  );
}
function FormerForm({ contact }: { contact?: FormerContact }) {
  const linked = contact?.profile_user_id != null;
  const { perform, refresh } = useWorkspaceActions();
  return (
    <div className={d.formerForm}>
      <ActionForm
        revision={contact?.revision}
        record={contact ? `former:${contact.contact_id}` : undefined}
        onConflict={refresh}
        // A new card starts empty again, so a second click cannot repeat it (PE-06).
        resetOnSuccess={!contact}
        successMessage={contact ? undefined : "Карточка добавлена. Можно заполнить следующую."}
        fields={[
          ...Object.entries({
            surname: "Фамилия",
            name: "Имя",
            patronymic: "Отчество",
            ...(linked ? {} : { phone: "Телефон", email: "Почта" }),
            tg: "Telegram",
            vk: "VK",
          }).map(([name, label]): Field => ({
            name,
            label,
            type: name === "email" ? "email" : undefined,
            required: ["surname", "name"].includes(name),
            value: (contact?.[name as keyof FormerContact] as string) ?? "",
          })),
          ...(linked
            ? []
            : [
                {
                  name: "periods",
                  label: "Периоды участия: каждый с новой строки, например 2020–2022",
                  type: "textarea",
                  required: true,
                  value:
                    contact?.participation_periods
                      ?.map((p) => `${p.from_year}–${p.to_year}`)
                      .join("\n") ?? "",
                } satisfies Field,
              ]),
        ]}
        onSubmit={async (v, expectedRevision) => {
          const periods = linked
            ? []
            : text(v, "periods")
                .split("\n")
                .filter(Boolean)
                .map((line) => {
                  const match = line.trim().match(/^(\d{4})\s*[-–—]\s*(\d{4})$/);
                  if (!match || Number(match[1]) > Number(match[2]))
                    throw Error("Проверьте периоды участия");
                  return { from_year: Number(match[1]), to_year: Number(match[2]) };
                });
          return perform(() =>
            directoryApi.saveFormer(
              {
                surname: text(v, "surname"),
                name: text(v, "name"),
                patronymic: text(v, "patronymic"),
                ...(linked
                  ? {}
                  : {
                      phone: text(v, "phone"),
                      email: text(v, "email"),
                      participation_periods: periods,
                    }),
                tg: text(v, "tg"),
                vk: text(v, "vk"),
                ...(contact ? { expected_revision: expectedRevision! } : {}),
              },
              contact?.contact_id,
            ),
          );
        }}
      />
    </div>
  );
}
export function FormerContactsPage() {
  const { session } = useSession();
  const query = useQuery({
    queryKey: ["formerContacts"],
    queryFn: directoryApi.former,
  });
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const shown = query.data?.items.filter((p) =>
    matchesSearch([p.surname, p.name, p.patronymic], search),
  );
  return (
    <Page
      title="Бывшие участники"
      description="Профили и контактные карточки бывших участников Профкома."
      actions={
        <div className={s.row}>
          <RouteLink to="/contacts">Действующие контакты</RouteLink>
          {can(session, "edit_former_contacts") && (
            <button
              type="button"
              className={`${s.button} ${s.primary}`}
              onClick={() => setAdding(true)}
            >
              <Glyph name="add" />
              Добавить бывшего участника
            </button>
          )}
        </div>
      }
    >
      <div className={s.stack}>
        <div className={s.filters}>
          <label className={`${s.field} ${s.search}`}>
            Поиск
            <input
              type="search"
              placeholder="Фамилия или имя"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
        </div>
        <QueryState loading={query.isLoading} error={query.error}>
          {shown?.map((p) => (
            <Card key={p.contact_id} title={`${p.surname} ${p.name} ${p.patronymic ?? ""}`}>
              {p.profile_user_id != null ? (
                <Link to={getContactRoute(p.profile_user_id)}>Открыть профиль</Link>
              ) : p.participation_periods?.length ? (
                <p>
                  {p.participation_periods
                    .map((period) => `${period.from_year}–${period.to_year}`)
                    .join(", ")}
                </p>
              ) : (
                <p className={s.muted}>Периоды не указаны</p>
              )}
              <ContactLinks
                tg={p.tg}
                vk={p.vk}
                email={p.profile_user_id ? undefined : p.email}
                phone={p.profile_user_id ? undefined : p.phone}
              />
              {can(session, "edit_former_contacts") && (
                <details className={s.details}>
                  <summary>Редактировать карточку</summary>
                  <FormerForm contact={p} />
                </details>
              )}
            </Card>
          ))}
          {shown?.length === 0 && (
            <Empty>
              {search.trim()
                ? "Ничего не найдено. Измените запрос."
                : "Карточек бывших участников пока нет."}
            </Empty>
          )}
        </QueryState>
        {/* Adding is a header action with its own dialog, not a form always open below (PE-35). */}
        {adding && can(session, "edit_former_contacts") && (
          <UnsavedChangesScope>
            <ContactDialog title="Добавить бывшего участника" onClose={() => setAdding(false)}>
              <FormerForm />
            </ContactDialog>
          </UnsavedChangesScope>
        )}
      </div>
    </Page>
  );
}
function RestoreForm({ account }: { account: ArchivedAccount }) {
  const { perform } = useWorkspaceActions();
  const [conflicts, setConflicts] = useState(account.master_conflicts ?? []);
  const [assignments, setAssignments] = useState<
    { role_assignment_id: string; legacy_scope_id: string | null }[]
  >([]);
  const blocks = useQuery({
    queryKey: ["workspaceBlocks"],
    queryFn: membershipApi.blocks,
    enabled: assignments.length > 0 || conflicts.some((conflict) => !conflict.block_name),
  });
  const blockOptions =
    (!blocks.error || canRetainData(blocks.error) ? blocks.data : undefined)?.map((block) => ({
      value: block.block_id,
      label: block.name,
      block,
    })) ?? [];
  return (
    <>
      {assignments.length > 0 && (
        <div role="status">
          <p>
            У прежних назначений нет подтверждённой связи с действующим блоком. Для каждого
            назначения выберите блок вручную; совпадение названий не определяет соответствие.
          </p>
          <QueryState
            loading={blocks.isLoading}
            error={blocks.error}
            retry={() => void blocks.refetch()}
          >
            {null}
          </QueryState>
        </div>
      )}
      <ActionForm
        fields={[
          ...assignments.map((assignment, index): Field => ({
            name: `mapping-${assignment.role_assignment_id}`,
            label: `Действующий блок для назначения ${index + 1}: ${assignment.legacy_scope_id || "прежний блок не указан"}`,
            type: "select",
            entity: "block",
            required: true,
            loading: blocks.isLoading,
            options: blockOptions,
          })),
          ...conflicts.map((c): Field => ({
            name: `master-${c.block_id}`,
            label: `Кто остаётся мастером блока ${c.block_name ?? blockOptions.find((block) => block.value === c.block_id)?.label ?? "(блок недоступен)"}`,
            type: "select" as const,
            required: true,
            options: [
              {
                value: String(c.current_master.user_id),
                label: c.current_master.display_name,
                user: c.current_master,
              },
              {
                value: String(account.user_id),
                label: account.display_name,
                user: {
                  user_id: account.user_id,
                  display_name: account.display_name,
                  avatar_url: null,
                },
              },
            ],
          })),
        ]}
        submitLabel="Восстановить аккаунт"
        allowExitSave={false}
        onSubmit={async (v) => {
          try {
            await perform(() =>
              directoryApi.restore(
                account.user_id,
                conflicts.map((c) => ({
                  block_id: c.block_id,
                  keep_user_id: number(v, `master-${c.block_id}`),
                })),
                assignments.map((assignment) => ({
                  role_assignment_id: assignment.role_assignment_id,
                  block_id: text(v, `mapping-${assignment.role_assignment_id}`),
                })),
              ),
            );
          } catch (e) {
            const error = normalizeApiError(e);
            if (
              error.code === "archive_scope_mapping_required" &&
              Array.isArray(error.fields.assignments)
            ) {
              const required = error.fields.assignments.filter(
                (entry): entry is { role_assignment_id: string; legacy_scope_id: string | null } =>
                  !!entry &&
                  typeof entry === "object" &&
                  typeof entry.role_assignment_id === "string" &&
                  (typeof entry.legacy_scope_id === "string" || entry.legacy_scope_id === null),
              );
              setAssignments((current) => [
                ...new Map(
                  [...current, ...required].map((entry) => [entry.role_assignment_id, entry]),
                ).values(),
              ]);
            }
            if (error.code === "master_conflicts" && Array.isArray(error.fields.master_conflicts))
              setConflicts(error.fields.master_conflicts);
            throw e;
          }
        }}
      />
    </>
  );
}
export function AccountArchivePage() {
  const { session } = useSession();
  const query = useQuery({
    queryKey: ["archivedAccounts"],
    queryFn: directoryApi.archived,
    enabled: can(session, "restore_account"),
  });
  if (!can(session, "restore_account"))
    return (
      <Page title="Архив аккаунтов">
        <Empty>Архив аккаунтов доступен председателю.</Empty>
      </Page>
    );
  return (
    <Page
      title="Архив аккаунтов"
      description="Архивирование отключает вход и назначения. При восстановлении нужно разрешить конфликты мастеров."
    >
      <QueryState loading={query.isLoading} error={query.error}>
        <div className={s.stack}>
          {!can(session, "restore_account") && (
            <Empty>Архив аккаунтов доступен председателю.</Empty>
          )}
          {query.data?.items.map((a) => (
            <Card key={a.user_id} title={a.display_name}>
              <p>В архиве с {displayDate(a.archived_at)}</p>
              {can(a, "restore_account") ? (
                <RestoreForm account={a} />
              ) : (
                <p className={s.muted}>
                  Заместителя председателя восстанавливает только председатель.
                </p>
              )}
            </Card>
          ))}
          {query.data?.items.length === 0 && <Empty>Архив пуст.</Empty>}
        </div>
      </QueryState>
    </Page>
  );
}
