// @vitest-environment jsdom
import { act } from "react";
import { Route, Routes } from "react-router-dom";
import { HelmetProvider } from "react-helmet-async";
import { afterEach, expect, it } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { tasksApi } from "../../utils/api/tasks.api";
import { submitTaskResult } from "../../test/taskResults";
import { reportsApi } from "../../utils/api/reports.api";
import { materialsApi } from "../../utils/api/materials.api";
import { membershipApi } from "../../utils/api/membership.api";
import { emptyCriteria, richText } from "../../utils/api/contract";
import { UserContext } from "../../utils/me";
import {
  change,
  evaluate,
  field,
  mountWorkspace,
  settle,
  submit,
  waitForPage,
} from "../../test/workspace";
import { TaskPage } from "./TaskPages";
import { ReportPage } from "./ReportPages";
import { MaterialCreatePage, MaterialPage, MaterialsPage } from "./MaterialPages";
import { BlockPage, BlockRequestsPage } from "./MembershipPages";
import { LegacyMaterialRedirect } from "./LegacyMaterialRedirect";
import { openMaterialEditor } from "../../test/materialEditor";
import { PgasPage } from "../Pgas/PgasPage";
let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let other: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let mock: ReturnType<typeof installMockTransport>;
afterEach(async () => {
  await page?.cleanup();
  await other?.cleanup();
  page = undefined;
  other = undefined;
  mock?.restore();
});
function form(container: ParentNode, label: string) {
  const button = Array.from(container.querySelectorAll("button")).find(
    (b) => b.type === "submit" && b.textContent === label,
  );
  if (!button?.form) throw Error(`Missing form: ${label}`);
  return button.form;
}
async function click(container: ParentNode, label: string) {
  const button = Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent === label,
  );
  if (!button) throw Error(`Missing button ${label}`);
  await act(async () => button.click());
  await settle();
}

it("keeps public submission/status separate from explicit private acceptance and preserves individual hours", async () => {
  mock = installMockTransport("leader", { delay: 0 });
  const task = await tasksApi.create({ season_id: "season-1", scope: { kind: "subevent", id: mock.state.subevents[0].subevent_id }, title: "Задача приёмки", description: richText("Описание"), deadline_at: "2026-10-25T12:00:00Z", criteria: emptyCriteria(), assignees: [{ user_id: mock.state.session.user_id, hours: 2 }, { user_id: 101, hours: 3 }] });
  const before = await Promise.all(task.assignments.map(item => tasksApi.assessment(item.assignment_id)));
  // Results sent before the change stay (owner 2026-11-08, В6): the site itself sends no new ones.
  const first = await submitTaskResult(task.task_id, { expected_revision: task.revision, text: richText("Первая сдача"), links: [], file_ids: [] });
  await submitTaskResult(task.task_id, { expected_revision: first.revision, text: richText("Исправленная сдача"), links: [], file_ids: [] });
  page = await mountWorkspace(<Routes><Route path="/tasks/:id" element={<TaskPage />} /></Routes>, { role: "leader", path: `/tasks/${task.task_id}` });await waitForPage(page);
  expect([...page.container.querySelectorAll("button")].some(button => ["Взять в работу", "Сдать результат"].includes(button.textContent ?? ""))).toBe(false);
  const publicStatus = async (label: string) => { await act(async () => page!.container.querySelector<HTMLButtonElement>('button[aria-label^="Статус задачи:"]')!.click());await settle();await click(page!.container.querySelector('[role="menu"]')!, label);await waitForPage(page!); };
  await publicStatus("В работе");let saved = await tasksApi.get(task.task_id);expect(saved.status).toBe("in_progress");expect(saved.submissions?.map(item => item.text.body)).toEqual(["Первая сдача", "Исправленная сдача"]);
  await publicStatus("Закрыта");saved = await tasksApi.get(task.task_id);expect(saved.status).toBe("closed");expect(saved.submissions?.map(item => item.text.body)).toEqual(["Первая сдача", "Исправленная сдача"]);
  const publicOnly = await Promise.all(saved.assignments.map(item => tasksApi.assessment(item.assignment_id)));
  expect(publicOnly.map(item => [item.hours, item.evaluation, item.effective_completed_at, item.workflow_status, item.workflow_revision])).toEqual(before.map(item => [item.hours, item.evaluation, item.effective_completed_at, item.workflow_status, item.workflow_revision]));
  await evaluate(page.container, "1");
  const accounting = page.container.querySelector('form:has([role="radiogroup"][aria-label^="Оценка:"])')!;
  await submit(accounting as HTMLFormElement);await waitForPage(page);
  const inputs = await Promise.all(saved.assignments.map(item => tasksApi.assessment(item.assignment_id)));
  expect(inputs.map(item => item.hours)).toEqual([2, 3]);expect(inputs.map(item => item.evaluation)).toEqual([1, 1]);
  // Only the first submission changes the status. Resubmitting while completed
  // and closing from in_progress do not move that transition to the deadline.
  const completed = saved.submissions![0].submitted_at;
  expect(Date.parse(completed)).toBeLessThan(Date.parse(saved.deadline_at!));
  expect(inputs.map(item => item.effective_completed_at)).toEqual([completed, completed]);expect((await tasksApi.get(task.task_id)).status).toBe("closed");
});

it("keeps two editor drafts through a conflict and version refresh, publishes explicitly, then removes revoked editing", async () => {
  mock = installMockTransport("leader", { delay: 0 });
  const report = mock.state.reports[0];
  const previous = report.content.body;
  const element = (
    <Routes>
      <Route path="/reports/:id" element={<ReportPage />} />
    </Routes>
  );
  page = await mountWorkspace(element, {
    role: "leader",
    path: `/reports/${report.report_id}`,
  });
  other = await mountWorkspace(element, {
    role: "leader",
    path: `/reports/${report.report_id}`,
  });
  await settle();
  await change(field(page.container, "body"), "Черновик редактора А");
  await change(field(other.container, "body"), "Черновик редактора Б");
  await submit(form(page.container, "Сохранить черновик"));
  expect((await reportsApi.get(report.report_id)).content.body).toBe(previous);
  await submit(form(other.container, "Сохранить черновик"));
  expect(other.container.querySelector('[role="alert"]')).not.toBeNull();
  await click(other.container, "Обновить данные");
  expect(field(other.container, "body").value).toBe("Черновик редактора Б");
  await click(form(other.container, "Сохранить черновик"), "Сохранить мой ввод с обновлённой версией");
  await submit(form(other.container, "Сохранить черновик"));
  await click(form(other.container, "Опубликовать сохранённый отчёт"), "Сохранить мой ввод с обновлённой версией");
  await submit(form(other.container, "Опубликовать сохранённый отчёт"));
  expect((await reportsApi.get(report.report_id)).content.body).toBe(
    "Черновик редактора Б",
  );
  const versions = (await reportsApi.versions(report.report_id)).items;
  expect(versions.map((v) => v.content.body)).toEqual([
    previous,
    "Черновик редактора Б",
  ]);
  report.capabilities = [];
  await act(async () => {
    await page!.client.refetchQueries({ queryKey: ["reports"] });
    await other!.client.refetchQueries({ queryKey: ["reports"] });
  });
  await settle();
  expect(page.container.querySelector('[name="body"]')).toBeNull();
  expect(other.container.querySelector('[name="body"]')).toBeNull();
  expect(await reportsApi.get(report.report_id)).not.toHaveProperty(
    "draft_content",
  );
});

it("saves date corrections together with the atomic shared accounting inputs", async () => {
  mock=installMockTransport("chair",{delay:0});const task=mock.state.tasks[0];task.status="closed";task.closed_at="2026-10-30T00:00:00Z";
  page=await mountWorkspace(<Routes><Route path="/tasks/:id" element={<TaskPage/>}/></Routes>,{role:"chair",path:`/tasks/${task.task_id}?assignment_id=${task.assignments[0].assignment_id}`});
  await waitForPage(page,()=>!!page!.container.querySelector('dialog'));
  const details=[...page.container.querySelectorAll('details')].find(item=>item.querySelector('summary')?.textContent==='Изменить даты задачи')!;
  await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
  await waitForPage(page, () => !!details.querySelector('input[name="starts_at"]'));
  const editor = field(details, "starts_at").closest("form")!;
  await change(field(editor, "starts_at"), "2026-10-25T10:00");
  await change(field(editor, "deadline_at"), "2026-10-26T18:00");
  await change(editor.querySelector<HTMLTextAreaElement>('[name="completion_reason"]')!, "Уточнение дат");
  for (const hours of editor.querySelectorAll<HTMLInputElement>('input[aria-label^="Часы:"]')) await change(hours, "2");
  for (const group of editor.querySelectorAll('[role="radiogroup"]')) {
    await act(async () => group.querySelector<HTMLElement>('input[type="radio"][value="1"]')!.click());
  }
  await submit(editor);
  await waitForPage(page);
  expect(await tasksApi.inputs(task.task_id)).toMatchObject({
    starts_at: "2026-10-25T07:00:00.000Z",
    deadline_at: "2026-10-26T15:00:00.000Z",
  });
  expect((await tasksApi.get(task.task_id)).starts_at).toBe("2026-10-25T07:00:00.000Z");
});

it("creates, edits, publishes and deletes a material through available routes", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  page = await mountWorkspace(
    <Routes>
      <Route path="/materials" element={<MaterialsPage />} />
      <Route path="/materials/new" element={<MaterialCreatePage />} />
      <Route path="/materials/:id" element={<MaterialPage />} />
    </Routes>,
    { path: "/materials" },
  );
  await settle();
  expect(page.container.querySelector("form")).toBeNull();
  await act(async () => page!.container.querySelector<HTMLAnchorElement>('a[href="/materials/new"]')!.click());await waitForPage(page, () => !!page!.container.querySelector('[name="title"]'));
  const create = form(page.container, "Создать черновик");
  for (const [name, value] of Object.entries({
    title: "Материал приёмки",
    description: "Описание",
    kind: "general",
  }))
    await change(field(page.container, name), value);
  await submit(create);
  await settle();
  const material = mock.state.materials.find(
    (m) => m.title === "Материал приёмки",
  )!;
  // The new draft opens straight in its editor (GL-17); the editor is a lazy module.
  await waitForPage(page, () => !!page!.container.querySelector('textarea[name="body"]'));
  expect(form(page.container, "Сохранить черновик")).toBeDefined();
  const body = page.container.querySelector<HTMLTextAreaElement>('textarea[name="body"]')!;
  await change(body, "**Текст материала**");
  await submit(form(page.container, "Сохранить черновик"));
  expect(
    (await materialsApi.get(material.material_id)).published_content,
  ).toBeNull();
  await submit(form(page.container, "Опубликовать сохранённый черновик"));
  expect(
    (await materialsApi.get(material.material_id)).published_content?.body,
  ).toBe("**Текст материала**");
  await submit(form(page.container, "Удалить материал"));
  await settle();
  expect(
    (await materialsApi.list()).items.some(
      (m) => m.material_id === material.material_id,
    ),
  ).toBe(false);
  expect(page.container.querySelector("h1")?.textContent).toBe("Гайды");
  // Deletion is reversible: the chair restores it from the deleted list (decision 18).
  await settle();
  const deleted = Array.from(page.container.querySelectorAll("details")).find(
    (d) => d.querySelector("summary")?.textContent === "Удалённые материалы",
  )!;
  // The deleted list is read when the chair opens it.
  await act(async () => { deleted.open = true;deleted.dispatchEvent(new Event("toggle")); });await waitForPage(page, () => !!deleted.textContent?.includes("Материал приёмки"));
  expect(deleted.textContent).toContain("Материал приёмки");
  await submit(form(deleted, "Восстановить"));
  await settle();
  expect(
    (await materialsApi.get(material.material_id)).published_content?.body,
  ).toBe("**Текст материала**");
  expect(page.container.textContent).toContain("Удалённых материалов нет.");
});

it("a bookmarked guide enters the current read-only material and preserves Markdown extensions in a draft", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const material = mock.state.materials[0];material.published_content = richText("Исходный текст");
  page = await mountWorkspace(<Routes><Route path="/docs/:id/edit" element={<LegacyMaterialRedirect />} /><Route path="/materials/:id" element={<MaterialPage />} /></Routes>, { path: "/docs/1/edit" });
  await settle();await settle();expect(page.container.querySelector("textarea")).toBeNull();
  await openMaterialEditor(page);
  const body = "**Текст**\n\n```gallery\nhttps://example.com/image.png\n```\n\n```chip\nИмя: Анна\n```\n";
  await change(page.container.querySelector('textarea[name="body"]')!, body);
  await submit(form(page.container, "Сохранить черновик"));await settle();
  const saved = await materialsApi.get(material.material_id);
  expect(saved.source_content?.body).toBe(body);expect(saved.published_content?.body).toBe("Исходный текст");
  expect(mock.adapter.history.post.every(request => !request.url?.startsWith("/guides"))).toBe(true);
});

it("finishes an HR request in one UI approval without adding a second stage", async () => {
  mock = installMockTransport("hr", { delay: 0 });
  const request = await membershipApi.join("block-hr");
  page = await mountWorkspace(<BlockRequestsPage />, { role: "hr" });
  await settle();
  const card = Array.from(page.container.querySelectorAll("section")).find(
    (s) => s.textContent?.includes("→ HR"),
  )!;
  await submit(form(card, "Одобрить этап HR"));
  expect(
    mock.state.requests.find((r) => r.request_id === request.request_id)?.state,
  ).toBe("approved");
  expect(page.container.textContent).not.toContain("Одобрить вступление");
});

it("pauses and resumes the join action from the HR intake control", async () => {
  mock = installMockTransport("hr", { delay: 0 });
  page = await mountWorkspace(<BlockRequestsPage />, { role: "hr" });
  other = await mountWorkspace(<Routes><Route path="/blocks/:id" element={<BlockPage />} /></Routes>, {
    role: "hr", path: "/blocks/block-info", client: page.client,
  });
  await waitForPage(page);
  const joinAction = () => form(other!.container, "Подать заявку в блок");
  expect(joinAction()).toBeInstanceOf(HTMLFormElement);

  await click(page.container, "Приостановить приём заявок");
  await waitForPage(page);
  expect(page.container.textContent).toContain("На паузе");
  expect(other.container.textContent).toContain("Приём заявок в блоки временно закрыт");
  expect(other.container.textContent).not.toContain("Подать заявку в блок");

  await click(page.container, "Возобновить приём заявок");
  await waitForPage(page);
  expect(joinAction()).toBeInstanceOf(HTMLFormElement);
  expect((await membershipApi.intake()).paused).toBe(false);
});

it("retains the PGAS archive and its own management permission", async () => {
  mock = installMockTransport("organizer", { delay: 0 });
  page = await mountWorkspace(
    <HelmetProvider>
      <UserContext.Provider value={mock.state.profile}>
        <PgasPage />
      </UserContext.Provider>
    </HelmetProvider>,
    { role: "organizer", path: "/pgas?archive" },
  );
  await settle();
  expect(page.container.textContent).toContain("ПГАС");
  expect(page.container.textContent).not.toContain("Загрузить файл");
  expect(mock.adapter.history.get.some((r) => r.url === "/pgas")).toBe(true);
});
