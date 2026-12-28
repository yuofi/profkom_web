// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, Outlet, RouterProvider, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MaterialCreatePage, MaterialPage, MaterialsPage } from "./MaterialPages";
import { UnsavedChangesProvider } from "../../components/Workspace/UnsavedChanges";
import { forgetOwnChanges } from "../../components/Workspace/ownRevisions";
import { installMockTransport } from "../../mocks/transport";
import { createFixtures } from "../../mocks/fixtures";
import { SessionContext } from "../../utils/session";
import { materialsApi } from "../../utils/api/materials.api";
import { ApiError } from "../../utils/api/request";
import { richText } from "../../utils/api/contract";
import { workspaceQueryCache } from "../../utils/api/invalidation";
import { change, field, mountWorkspace, settle, submit, waitForPage } from "../../test/workspace";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let dataPage: Awaited<ReturnType<typeof mountGuarded>> | undefined;
let mock: ReturnType<typeof installMockTransport> | undefined;
beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } });
});
afterEach(async () => { await page?.cleanup();page = undefined;await dataPage?.cleanup();dataPage = undefined;mock?.restore();mock = undefined;vi.restoreAllMocks(); });
const form = (root: ParentNode, label: string) => Array.from(root.querySelectorAll<HTMLFormElement>("form")).find(item => item.querySelector('button[type="submit"]')?.textContent === label)!;
const button = (root: ParentNode, label: string) => Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(item => item.textContent === label || item.getAttribute("aria-label") === label)!;
/** The material reader and editor are lazy modules: a step is done once their fallback is gone. */
const lazyLoaded = (root: ParentNode) => ![...root.querySelectorAll('[role="status"]')].some(node => node.textContent === "Загружаем…");
async function click(element: HTMLElement) {
  expect(element).toBeDefined();await act(async () => element.click());await settle();
  const current = page ?? dataPage;if (current) await waitForPage(current, () => lazyLoaded(current.container));
}
async function open() {
  page = await mountWorkspace(<Routes><Route path="/materials" element={<MaterialsPage />} /><Route path="/materials/new" element={<MaterialCreatePage />} /><Route path="/materials/:id" element={<MaterialPage />} /></Routes>, { path: "/materials/material-1" });
  await waitForPage(page, () => lazyLoaded(page!.container));return page;
}
async function mountGuarded(path = "/materials/material-1") {
  const container = document.createElement("div");document.body.append(container);
  const root = createRoot(container), client = new QueryClient({ queryCache: workspaceQueryCache(), defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  const router = createMemoryRouter([{ element: <UnsavedChangesProvider><Outlet /></UnsavedChangesProvider>, children: [
    { path: "/materials", element: <MaterialsPage /> }, { path: "/materials/new", element: <MaterialCreatePage /> }, { path: "/materials/:id", element: <MaterialPage /> },
  ] }], { initialEntries: [path] });
  await act(async () => root.render(<QueryClientProvider client={client}><SessionContext.Provider value={{ session: createFixtures("chair").session, loading: false, error: null, refresh: () => {} }}><RouterProvider router={router} /></SessionContext.Provider></QueryClientProvider>));
  const result = { container, client, router, cleanup: async () => { await act(async () => root.unmount());router.dispose();client.clear();forgetOwnChanges(client);container.remove(); } };
  await waitForPage(result, () => lazyLoaded(container));return result;
}

it("sets a guide audience to current leaders without publishing its draft", async () => {
  mock = installMockTransport("chair", { delay: 0 });const m = mock.state.materials[0];
  m.kind = "guide";m.audience = "block";m.capabilities.push("edit_audience");
  const previous = JSON.stringify(m.published_content);
  const command = vi.spyOn(materialsApi, "audience");
  await open();await click(button(page!.container, "Редактировать материал"));
  await click(button(page!.container, "Только свой блок"));
  await click(button(document.body, "Руководители и заместители"));
  expect(command).toHaveBeenCalledWith(m.material_id, "leadership", expect.objectContaining({ expected_revision: expect.any(Number) }));
  expect(m.audience).toBe("leadership");
  expect(JSON.stringify(m.published_content)).toBe(previous);
});

it("opens published content read-only and only the pencil reveals the stored editing source", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const m = mock.state.materials[0];m.published_content = richText("ОПУБЛИКОВАННЫЙ ТЕКСТ");m.draft_content = richText("СЫРОЙ ЧЕРНОВИК [файл](file:local-source)");
  m.title = "Опубликованное название";
  m.original_link = "https://example.test/old";
  m.draft_metadata = { title: "Заголовок черновика", description: "Новая аннотация", original_link: null };
  await open();
  expect(page!.container.querySelector("form")).toBeNull();
  expect(page!.container.textContent).toContain("ОПУБЛИКОВАННЫЙ ТЕКСТ");
  expect(page!.container.textContent).not.toContain("СЫРОЙ ЧЕРНОВИК");
  expect(page!.container.textContent).toContain(m.title);
  expect(page!.container.textContent).not.toContain(m.draft_metadata.title);
  expect(page!.container.querySelector('a[href="https://example.test/old"]')).not.toBeNull();
  await click(button(page!.container, "Редактировать материал"));
  expect(field(page!.container, "title").value).toBe(m.draft_metadata.title);
  expect(field(page!.container, "description").value).toBe(m.draft_metadata.description);
  expect(field(page!.container, "original").value).toBe("");
  expect(field(page!.container, "body").value).toBe(m.draft_content.body);
  expect(page!.container.textContent).not.toContain("Справка по Markdown");
  const publication = form(page!.container, "Опубликовать сохранённый черновик");
  await change(field(page!.container, "body"), "НЕСОХРАНЁННЫЙ ВВОД");
  await submit(publication);
  expect(m.published_content?.body).toBe("СЫРОЙ ЧЕРНОВИК [файл](file:local-source)");
  expect(m.title).toBe("Заголовок черновика");
  expect(m.original_link).toBeNull();
  expect(field(page!.container, "body").value).toBe("НЕСОХРАНЁННЫЙ ВВОД");
});

it("keeps the guide format in a draft save without enabling HTML in other materials", async () => {
  mock = installMockTransport("chair", { delay: 0 });const m = mock.state.materials[0];
  m.kind = "guide";m.capabilities.push("edit_html_material");
  m.draft_content = { format: "markdown-embeds-v1", body: "Текст расширенного гайда", render: { schema_version: 1, policy_version: 1, source_hash: "0".repeat(64), blocks: [], diagnostics: [], file_ids: [] } };
  await open();await click(button(page!.container, "Редактировать материал"));
  await waitForPage(page!, () => !!page!.container.querySelector('[name="body"]'));
  const update = vi.spyOn(materialsApi, "update");
  await change(field(page!.container, "body"), "Сохранённый новый текст");
  await submit(form(page!.container, "Сохранить черновик"));await waitForPage(page!);
  expect(update.mock.calls[0][1].content).toEqual({ format: "markdown-embeds-v1", body: "Сохранённый новый текст" });
});

it("blocks publication of an invalid formatted draft, while keeping its source editable", async () => {
  mock = installMockTransport("chair", { delay: 0 });const m = mock.state.materials[0];
  m.kind = "guide";m.capabilities.push("edit_html_material");
  m.draft_content = { format: "markdown-embeds-v1", body: '```profkom-html\n<script>example</script>\n```', render: { schema_version: 1, policy_version: 1, source_hash: "0".repeat(64), blocks: [], diagnostics: [{ block_id: null, code: "invalid_id", line: 1, message: "Укажите идентификатор вставки." }], file_ids: [] } };
  await open();await click(button(page!.container, "Редактировать материал"));
  await waitForPage(page!, () => !!page!.container.querySelector('[name="body"]'));
  expect(field(page!.container, "body").value).toContain("<script>example</script>");
  expect(button(page!.container, "Опубликовать сохранённый черновик").disabled).toBe(true);
  expect(button(page!.container, "Сохранить черновик").disabled).toBe(false);
  expect(page!.container.textContent).toContain("Укажите идентификатор вставки");
  expect(page!.container.querySelector("script")).toBeNull();
});

it("creates a source draft on a separate page and never publishes it implicitly", async () => {
  mock = installMockTransport("chair", { delay: 0 });dataPage = await mountGuarded("/materials");
  expect(dataPage.container.querySelector('[name="title"]')).toBeNull();
  await click(dataPage.container.querySelector<HTMLAnchorElement>('a[href="/materials/new"]')!);
  await waitForPage(dataPage);
  expect(dataPage.router.state.location.pathname).toBe("/materials/new");
  expect(field(dataPage.container, "body").value).toBe("");
  await change(field(dataPage.container, "title"), "Новый исходник");
  await change(field(dataPage.container, "description"), "Памятка команды");
  await change(field(dataPage.container, "kind"), "general");
  await change(field(dataPage.container, "body"), "# Черновик\n\n- [ ] Проверить");
  const publish = vi.spyOn(materialsApi, "publish");
  await submit(form(dataPage.container, "Создать черновик"));await waitForPage(dataPage);
  const created = mock.state.materials.find(item => item.title === "Новый исходник")!;
  expect(created.draft_content?.body).toBe("# Черновик\n\n- [ ] Проверить");
  expect(created.published_content).toBeNull();expect(publish).not.toHaveBeenCalled();
  // The new draft opens in its editor, in the URL, with its publication at hand (GL-17).
  expect(dataPage.router.state.location.pathname).toBe(`/materials/${created.material_id}`);
  expect(dataPage.router.state.location.search).toBe("?edit=1");
  expect(form(dataPage.container, "Опубликовать сохранённый черновик")).toBeDefined();
  expect(dataPage.container.textContent).toContain("Ещё не опубликовано.");
  expect(dataPage.container.querySelector("dialog")).toBeNull();
  await click(button(dataPage.container, "Готово"));await waitForPage(dataPage);
  expect(dataPage.router.state.location.search).toBe("");expect(dataPage.container.querySelector("form")).toBeNull();
  // The created draft replaced the blank form in the history: Back leads to the list.
  await act(async () => { await dataPage!.router.navigate(-1); });await waitForPage(dataPage);
  expect(dataPage.router.state.location.pathname).toBe("/materials");
});

it.each(["edit_material", "publish_material", "edit_audience", "delete_material", "manage_material_editors"])("keeps the editor entry for the independent capability %s", async capability => {
  mock = installMockTransport("chair", { delay: 0 });
  const m = mock.state.materials[0];m.capabilities = capability === "manage_material_editors" ? [] : [capability];
  m.owner_block_id = capability === "manage_material_editors" ? null : "block-it";
  await open();expect(page!.container.querySelector("form")).toBeNull();
  await click(button(page!.container, "Редактировать материал"));
  expect(page!.container.querySelector('[name="body"]') !== null).toBe(capability === "edit_material");
  if (capability === "publish_material") expect(form(page!.container, "Опубликовать сохранённый черновик")).toBeDefined();
  if (capability === "edit_audience") expect(button(page!.container, "Только свой блок")).toBeDefined();
  if (capability === "delete_material") expect(form(page!.container, "Удалить материал")).toBeDefined();
  if (capability === "manage_material_editors") expect(form(page!.container, "Установить состав редакторов")).toBeDefined();
});

it("hides cached names and private source after a denied refetch and returns to read-only on recovery", async () => {
  mock = installMockTransport("chair", { delay: 0 });await open();
  const m = mock.state.materials[0];await click(button(page!.container, "Редактировать материал"));
  await change(field(page!.container, "body"), "ЛОКАЛЬНЫЙ СЕКРЕТНЫЙ ЧЕРНОВИК");
  const get = vi.spyOn(materialsApi, "get").mockRejectedValue(new ApiError("Доступ закрыт", 403));
  await act(async () => { await page!.client.invalidateQueries({ queryKey: ["materials", m.material_id] }); });await waitForPage(page!);
  expect(page!.container.querySelector("form")).toBeNull();expect(page!.container.textContent).not.toContain(m.title);
  expect(page!.container.textContent).not.toContain("ЛОКАЛЬНЫЙ СЕКРЕТНЫЙ ЧЕРНОВИК");
  get.mockRestore();await act(async () => { await page!.client.invalidateQueries({ queryKey: ["materials", m.material_id] }); });await waitForPage(page!);
  expect(page!.container.querySelector("form")).toBeNull();expect(button(page!.container, "Редактировать материал")).toBeDefined();
});

it.each(["discard", "save"])("guards leaving edit mode and can %s without publishing", async choice => {
  mock = installMockTransport("chair", { delay: 0 });dataPage = await mountGuarded();
  await click(button(dataPage.container, "Редактировать материал"));
  const before = mock.state.materials[0].description;
  await change(field(dataPage.container, "description"), "Новая метаинформация");
  const update = vi.spyOn(materialsApi, "update"), publish = vi.spyOn(materialsApi, "publish");
  await click(button(dataPage.container, "Готово"));expect(dataPage.container.querySelector("dialog[open]")).not.toBeNull();
  await click(button(dataPage.container, "Остаться"));expect(field(dataPage.container, "description").value).toBe("Новая метаинформация");
  await click(button(dataPage.container, "Готово"));await click(button(dataPage.container, choice === "save" ? "Сохранить и перейти" : "Уйти без сохранения"));await waitForPage(dataPage);
  expect(dataPage.container.querySelector("form")).toBeNull();expect(publish).not.toHaveBeenCalled();
  expect(mock.state.materials[0].description).toBe(before);
  expect(mock.state.materials[0].draft_metadata?.description).toBe(choice === "save" ? "Новая метаинформация" : undefined);
  expect(update).toHaveBeenCalledTimes(choice === "save" ? 1 : 0);
});

it("does not delete an unsaved draft before the scoped exit choice", async () => {
  mock = installMockTransport("chair", { delay: 0 });dataPage = await mountGuarded();
  await click(button(dataPage.container, "Редактировать материал"));await change(field(dataPage.container, "body"), "Ещё не сохранено");
  const remove = vi.spyOn(materialsApi, "remove");
  await submit(form(dataPage.container, "Удалить материал"));expect(remove).not.toHaveBeenCalled();
  expect(dataPage.container.querySelector("dialog[open]")).not.toBeNull();
  await click(button(dataPage.container, "Остаться"));expect(remove).not.toHaveBeenCalled();
  await submit(form(dataPage.container, "Удалить материал"));await click(button(dataPage.container, "Уйти без сохранения"));await waitForPage(dataPage);
  expect(remove).toHaveBeenCalledTimes(1);expect(dataPage.router.state.location.pathname).toBe("/materials");
});

it("deletes a clean material without an unrelated unsaved confirmation", async () => {
  mock = installMockTransport("chair", { delay: 0 });dataPage = await mountGuarded();
  await click(button(dataPage.container, "Редактировать материал"));
  const remove = vi.spyOn(materialsApi, "remove");
  await submit(form(dataPage.container, "Удалить материал"));await waitForPage(dataPage);
  expect(remove).toHaveBeenCalledTimes(1);expect(dataPage.router.state.location.pathname).toBe("/materials");
  expect(dataPage.container.querySelector("dialog")).toBeNull();
});

it("deletes with the read revision and rereads the material after a concurrent change", async () => {
  mock = installMockTransport("chair", { delay: 0 });dataPage = await mountGuarded();
  const m = mock.state.materials[0], read = m.revision;
  await click(button(dataPage.container, "Редактировать материал"));
  const remove = vi.spyOn(materialsApi, "remove");m.revision += 1;
  await submit(form(dataPage.container, "Удалить материал"));await waitForPage(dataPage);
  expect(remove).toHaveBeenCalledWith(m.material_id, { expected_revision: read });
  expect(mock.state.materials).toContain(m);expect(dataPage.router.state.location.pathname).toBe("/materials/material-1");
  expect(dataPage.container.textContent).toContain("Запись изменилась");
  await submit(form(dataPage.container, "Удалить материал"));await waitForPage(dataPage);
  expect(remove).toHaveBeenLastCalledWith(m.material_id, { expected_revision: read + 1 });
  expect(dataPage.router.state.location.pathname).toBe("/materials");
});

it("the catalogue reads deleted materials only when the chair opens that section", async () => {
  mock = installMockTransport("chair", { delay: 0 });const deleted = vi.spyOn(materialsApi, "deleted");
  page = await mountWorkspace(<Routes><Route path="/materials" element={<MaterialsPage />} /></Routes>, { path: "/materials" });await waitForPage(page);
  const section = [...page.container.querySelectorAll("details")].find(item => item.querySelector("summary")?.textContent === "Удалённые материалы")!;
  expect(section).toBeDefined();expect(deleted).not.toHaveBeenCalled();
  await act(async () => { section.open = true;section.dispatchEvent(new Event("toggle")); });await waitForPage(page);
  expect(deleted).toHaveBeenCalledTimes(1);expect(section.textContent).not.toContain("Загружаем");
});
