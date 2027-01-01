// @vitest-environment jsdom
import { act } from "react";
import { afterEach, it, expect, vi } from "vitest";
import { mountWorkspace, waitForPage } from "../../test/workspace";
import { createFixtures } from "../../mocks/fixtures";
import { pilotApi } from "../../utils/api/pgasPilot.api";
import { api } from "../../utils/api";
import { targetRoute } from "../../utils/routes";
import { Pilot } from "./Pilot";
import { PilotEditor } from "./PilotEditor";
import type { PilotDoc } from "../../utils/api/types";
import { PgasPage } from "./PgasPage";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
afterEach(async () => {
  await page?.cleanup();
  page = undefined;
  vi.restoreAllMocks();
});
const registry = () =>
  vi.spyOn(pilotApi, "registry").mockResolvedValue({
    seasons: [{ id: "one", title: "Осень" }],
    documents: [],
    settings: { revision: 0, signers: [] },
    options: [{ key: "term", section: "Блоки", title: "БДНС", name: "БДНС", kind: "project1" }],
  });
it("only starts a live collection for the selected scope from the administrator page", async () => {
  registry();
  const start = vi.spyOn(pilotApi, "start").mockResolvedValue({ batch: "test" });
  page = await mountWorkspace(<PgasPage />, {
    path: "/pgas",
    session: { ...createFixtures("organizer").session, pgas_admin: true },
  });
  await waitForPage(page);
  const find = (text: string) =>
    [...page!.container.querySelectorAll("button")].find((x) => x.textContent?.includes(text))!;
  await act(async () => find("Начать сбор").click());
  expect(page.container.textContent).toContain("Согласование без ограничения по времени");
  await act(async () => page!.container.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
  await act(async () => find("Проверить состав").click());
  expect(start).not.toHaveBeenCalled();
  expect(page.container.textContent).toContain("получат их мастера");
  await act(async () => find("Начать сбор и отправить").click());
  await waitForPage(page);
  expect(start).toHaveBeenCalledWith("one", ["term"]);
});
it("shows only assigned reviews and signed files without loading the admin registry", async () => {
  const admin = registry();
  const entry = { title: "Новый год", section: "Новый год", kind: "combined" as const,
    started: "2026-12-27", season: "Зима" };
  vi.spyOn(pilotApi, "personal").mockResolvedValue({
    documents: [{ ...entry, id: "published", file: "signed.pdf" }],
    reviews: [{ ...entry, id: "pending", scope: "new-year", status: "review", due: "2026-12-29" }],
  });
  page = await mountWorkspace(<PgasPage />, { role: "organizer", path: "/pgas" });
  await waitForPage(page);
  expect(admin).not.toHaveBeenCalled();
  expect(page.container.querySelector('a[href="/pgas/review/pending"]')?.textContent).toContain("Новый год");
  expect(page.container.textContent).toContain("Проверить список");
  expect(page.container.textContent).not.toContain("Проверить до");
  expect(page.container.textContent).toContain("signed.pdf");
  expect(page.container.textContent).not.toContain("Начать сбор");
});
it("keeps review notices separate from the shared archive", () => {
  expect(targetRoute({ kind: "pgas_review", id: "review-id" })).toBe("/pgas/review/review-id");
  expect(targetRoute({ kind: "pgas_pilot", id: "doc-id" })).toBe("/pgas/collection/doc-id");
  expect(targetRoute({ kind: "pgas", id: "1" })).toBe("/pgas");
});

it("keeps all versions from the discard confirmation until the administrator reopens it", async () => {
  const item = {
    key: "team", kind: "sub" as const, section: "Команды", name: "IT", title: "ИТ",
    batch: "new", id: "it", revision: 6, status: "approved" as const, season: "Осень",
    started: "2026-10-10T12:00:00Z", due: null, file: null, count: 10, changes: 0,
  };
  const data = (revision: number) => ({
    seasons: [], options: [], settings: { revision: 0, signers: [] },
    documents: [item, { ...item, id: "hidden", status: "signing" as const, revision },
      { ...item, batch: "another", id: "other" }],
  });
  const get = registry().mockResolvedValue(data(2));
  const post = vi.spyOn(api, "post").mockRejectedValueOnce({
    response: { status: 409, data: { detail: "Сбор изменился" } },
  }).mockResolvedValue({});
  page = await mountWorkspace(<Pilot />, {
    path: "/pgas", session: { ...createFixtures("organizer").session, pgas_admin: true },
  });
  await waitForPage(page);
  const button = (label: string, scope = "") =>
    [...page!.container.querySelectorAll<HTMLButtonElement>(scope + "button")]
      .find((x) => x.textContent === label)!;
  await act(async () => button("Удалить сбор").click());
  expect(page.container.querySelector("dialog")?.textContent).toContain("(2)");
  get.mockResolvedValue(data(3));
  await act(async () => page!.client.invalidateQueries({ queryKey: ["pgas-pilot"] }));
  await act(async () => button("Удалить сбор", "dialog ").click());
  await waitForPage(page);
  expect(post).toHaveBeenCalledWith("/pgas-pilot/it", {
    action: "discard", revision: 6, documents: { it: 6, hidden: 2 },
  });
  expect(page.container.querySelector('dialog [role="alert"]')?.textContent).toContain("Сбор изменился");
  expect(button("Удалить сбор", "dialog ").disabled).toBe(true);
  await act(async () => button("Отмена").click());
  await act(async () => button("Удалить сбор").click());
  await act(async () => button("Удалить сбор", "dialog ").click());
  await waitForPage(page);
  expect(post).toHaveBeenLastCalledWith("/pgas-pilot/it", {
    action: "discard", revision: 6, documents: { it: 6, hidden: 3 },
  });
});

it("publishes the selected signing document from an empty current tab", async () => {
  const item = {
    key: "project2:it",
    kind: "project2" as const,
    section: "Блоки",
    name: "IT",
    title: "ИТ",
    batch: "new",
    id: "it",
    revision: 6,
    status: "signing" as const,
    season: "Осень",
    started: "2026-10-10T12:00:00Z",
    due: null,
    file: null,
    count: 10,
    changes: 0,
  };
  const get = registry();
  const data = {
    seasons: [],
    options: [],
    settings: { revision: 0, signers: [] },
    documents: [item, { ...item, id: "not-signed", status: "approved" as const }],
  };
  get.mockResolvedValue(data);
  const upload = vi.spyOn(pilotApi, "upload").mockImplementation(async () => {
    get.mockResolvedValue({ ...data, documents: [{ ...item, status: "published", file: "scan.tiff" }] });
  });
  page = await mountWorkspace(<Pilot />, {
    path: "/pgas?tab=published",
    session: { ...createFixtures("organizer").session, pgas_admin: true },
  });
  await waitForPage(page);
  const container = page.container;
  const button = (text: string) =>
    [...container.querySelectorAll("button")].find((x) => x.textContent?.includes(text))!;
  await act(async () => button("Загрузить подписанный документ").click());
  const select = container.querySelector("dialog select") as HTMLSelectElement;
  expect([...select.options].map((o) => o.value)).toEqual(["", "it"]);
  const submit = button("Загрузить и опубликовать");
  expect(submit.disabled).toBe(true);
  await act(async () => {
    select.value = item.id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const file = new File(["signed"], "scan.tiff");
  const input = container.querySelector('input[type="file"]')!;
  await act(async () => {
    Object.defineProperty(input, "files", { value: [file] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(submit.disabled).toBe(false);
  await act(async () => {
    container
      .querySelector("dialog form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await waitForPage(page);
  expect(upload).toHaveBeenCalledWith(item, file, true);
  expect(container.querySelector("dialog")).toBeNull();
  expect(container.querySelector('a[href="/pgas/collection/it"]')?.textContent).toContain("ИТ");
  expect(button("На подписании").textContent).toContain("0");
  expect(button("Загрузить подписанный документ").disabled).toBe(true);
});

it("confirms unpublishing a single file and returns to signing without discarding the batch", async () => {
  const doc: PilotDoc = {
    key: "project2:it",
    kind: "project2",
    section: "Блоки",
    name: "IT",
    title: "ИТ",
    batch: "batch",
    id: "it",
    revision: 7,
    status: "published",
    season: "Осень",
    started: "2026-10-10T12:00:00Z",
    due: null,
    file: "scan.pdf",
    directory: [],
    people: [],
    removed: [],
    history: [],
    signers: [],
    meta: {},
    description: "Проект",
  };
  const detail = vi.spyOn(pilotApi, "detail").mockResolvedValue(doc);
  const discard = vi.spyOn(pilotApi, "discard").mockResolvedValue();
  const change = vi.spyOn(pilotApi, "change").mockImplementation(async () => {
    detail.mockResolvedValue({ ...doc, status: "signing", file: null, revision: 8 });
  });
  page = await mountWorkspace(<PilotEditor id={doc.id} review={false} />, {
    session: { ...createFixtures("organizer").session, pgas_admin: true },
  });
  await waitForPage(page);
  const { container } = page;
  const click = async (label: string, scope: ParentNode = container) => {
    const button = [...scope.querySelectorAll("button")].find((b) => b.textContent === label)!;
    await act(async () => button.click());
  };
  await click("Снять с публикации");
  expect(container.querySelector("dialog")?.textContent).toContain("scan.pdf");
  await click("Отмена");
  expect(change).not.toHaveBeenCalled();
  await click("Снять с публикации");
  await click("Снять с публикации", container.querySelector("dialog")!);
  await waitForPage(page);
  expect(change).toHaveBeenCalledWith(doc, { action: "unpublish" });
  expect(discard).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("scan.pdf");
  expect(container.textContent).toContain("Загрузить подписанный документ");
  expect(container.querySelector('a[href="/pgas/collection?tab=signing"]')).toBeTruthy();
});

it("keeps formats independent for two events with the same title", async () => {
  const title = "Фестиваль";
  const options = ["first", "second"].flatMap((event_id) =>
    (["combined", "main", "sub", "project2"] as const).map((kind) => ({
      key: kind + ":" + event_id,
      event_id,
      section: title,
      name: title,
      title,
      kind,
    })),
  );
  registry().mockResolvedValue({
    seasons: [{ id: "one", title: "Осень" }],
    documents: [],
    settings: { revision: 0, signers: [] },
    options,
  });
  const start = vi.spyOn(pilotApi, "start").mockResolvedValue({ batch: "test" });
  page = await mountWorkspace(<PgasPage />, {
    path: "/pgas",
    session: { ...createFixtures("organizer").session, pgas_admin: true },
  });
  await waitForPage(page);
  const find = (text: string) =>
    [...page!.container.querySelectorAll("button")].find((x) => x.textContent?.includes(text))!;
  await act(async () => find("Начать сбор").click());
  const groups = () => [...page!.container.querySelectorAll('[role="group"][aria-label^="Формат"]')];
  const format = (index: number, title: string) =>
    [...groups()[index].querySelectorAll("button")].find((b) => b.textContent?.includes(title))!;
  expect(groups()).toHaveLength(2);
  expect(find("Проверить состав").disabled).toBe(true);
  await act(async () => format(0, "Один документ").click());
  expect(find("Проверить состав").disabled).toBe(true);
  await act(async () => format(1, "Комплект").click());
  expect(page.container.textContent).toContain("Всего документов · 4");
  await act(async () => find("Проверить состав").click());
  expect(page.container.textContent).toContain("Состав сбора");
  expect(start).not.toHaveBeenCalled();
  await act(async () => find("Назад").click());
  expect(format(0, "Один документ").getAttribute("aria-pressed")).toBe("true");
  expect(format(1, "Комплект").getAttribute("aria-pressed")).toBe("true");
  await act(async () => find("Пропустить").click());
  expect(page.container.textContent).toContain("Всего документов · 3");
  await act(async () => format(0, "Комплект").click());
  expect(page.container.textContent).toContain("Всего документов · 6");
  await act(async () => format(0, "Один документ").click());
  await act(async () => find("Проверить состав").click());
  await act(async () => find("Начать сбор и отправить").click());
  await waitForPage(page);
  expect(start).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledWith("one", [
    "combined:first",
    "main:second",
    "sub:second",
    "project2:second",
  ]);
});

const pendingRow = {
  key: "project2:photo", kind: "project2" as const, section: "День математика",
  name: "Фото", title: "Фото", batch: "first", id: "photo", revision: 3,
  status: "review" as const, season: "Осень", started: "2026-10-10T12:00:00Z",
  due: null, file: null, count: 6, changes: 0,
};

function enter(input: HTMLInputElement, text: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

it("lets the Instagram master edit just the group and post count until approval", async () => {
  const doc: PilotDoc = {
    ...pendingRow, id: "social", kind: "support", name: "Instagram", title: "Ведения социальных сетей",
    directory: [], people: [], removed: [], history: [], signers: [], description: null,
    meta: { semester: "spring", year: 2025, team: "pk.cmc.msu", posts: 40 }, can_edit_social: true,
  };
  const get = vi.spyOn(pilotApi, "detail").mockResolvedValue(doc);
  const change = vi.spyOn(pilotApi, "change").mockResolvedValue();
  page = await mountWorkspace(<PilotEditor id={doc.id} review />, { role: "organizer" });
  await waitForPage(page);
  const c = page.container;
  const panel = () => c.querySelector('section[aria-label="Публикации группы"]')!;
  expect(panel().textContent).toContain("pk.cmc.msu");
  expect(c.textContent).not.toContain("Реквизиты");
  await act(async () => panel().querySelector("button")!.click());
  const [team, posts] = c.querySelectorAll<HTMLInputElement>("dialog form input");
  const save = c.querySelector<HTMLButtonElement>("dialog form button")!;
  expect([team.value, posts.value]).toEqual(["pk.cmc.msu", "40"]);
  await act(async () => enter(team, " "));
  expect(save.disabled).toBe(true);
  await act(async () => enter(team, " pk.test "));
  await act(async () => enter(posts, "-1"));
  expect(save.disabled).toBe(true);
  await act(async () => enter(posts, "0"));
  get.mockResolvedValue({ ...doc, status: "approved", can_edit_social: false,
    meta: { ...doc.meta, team: "pk.test", posts: 0 } });
  await act(async () => save.click());
  await waitForPage(page);
  expect(change).toHaveBeenCalledWith(doc, { action: "social", social: { team: "pk.test", posts: 0 } });
  expect(panel().textContent).toContain("pk.test");
  expect(panel().querySelector("button")).toBeNull();
});

it("lets the PGAS admin change the Instagram post count in document details", async () => {
  const doc: PilotDoc = {
    ...pendingRow, id: "social", kind: "support", name: "Инстаграм", title: "Ведения социальных сетей",
    directory: [], people: [], removed: [], history: [], signers: [], description: null,
    meta: { semester: "spring", year: 2025, team: "pk.cmc.msu", posts: 40 },
  };
  vi.spyOn(pilotApi, "detail").mockResolvedValue(doc);
  const change = vi.spyOn(pilotApi, "change").mockResolvedValue();
  page = await mountWorkspace(<PilotEditor id={doc.id} review={false} />, {
    session: { ...createFixtures("organizer").session, pgas_admin: true },
  });
  await waitForPage(page);
  const c = page.container;
  await act(async () => [...c.querySelectorAll("button")].find(b => b.textContent?.includes("Реквизиты"))!.click());
  const posts = c.querySelector<HTMLInputElement>('dialog input[name="posts"]')!;
  expect(posts.value).toBe("40");
  expect(posts.labels?.[0].textContent).toContain("Опубликовано постов");
  await act(async () => enter(posts, "42"));
  await act(async () => c.querySelector<HTMLButtonElement>("dialog form button")!.click());
  expect(change).toHaveBeenCalledWith(doc, {
    action: "details",
    details: { title: doc.title, semester: "spring", year: "2025", team: "pk.cmc.msu", posts: "42", days: {} },
  });
});

it("confirms all pending team lists in one batch even when search hides a document", async () => {
  const sub = { ...pendingRow, id: "talks", title: "Лекции", name: "Лекции", kind: "sub" as const };
  registry().mockResolvedValue({
    seasons: [], options: [], settings: { revision: 0, signers: [] },
    documents: [pendingRow, sub, { ...sub, id: "leaders", kind: "main" },
      { ...sub, id: "done", status: "approved" }, { ...sub, id: "other", batch: "second" }],
  });
  const finish = vi.spyOn(pilotApi, "finishReviews").mockResolvedValue();
  page = await mountWorkspace(<Pilot />, {
    path: "/pgas", session: { ...createFixtures("organizer").session, pgas_admin: true },
  });
  await waitForPage(page);
  const c = page.container;
  await act(async () => enter(c.querySelector('input[type="search"]')!, "Фото"));
  expect(c.textContent).not.toContain("Лекции");
  const click = (text: string) => act(async () =>
    [...c.querySelectorAll("button")].find((b) => b.textContent === text)!.click());
  await click("Завершить все согласования");
  expect(c.querySelectorAll("dialog a")).toHaveLength(2);
  expect(c.querySelector("dialog")?.textContent).toContain("Лекции");
  await click("Отмена");
  expect(finish).not.toHaveBeenCalled();
  await click("Завершить все согласования");
  await click("Завершить согласования · 2");
  expect(finish).toHaveBeenCalledWith("first", [pendingRow, sub]);
});

it("adds an unregistered person from the reviewer dialog without choosing an account", async () => {
  const doc = { ...pendingRow, directory: [{ uid: 3, name: "Анна", group: "314" }],
    people: [], removed: [], history: [], signers: [], meta: {}, description: null };
  vi.spyOn(pilotApi, "detail").mockResolvedValue(doc);
  const change = vi.spyOn(pilotApi, "change").mockResolvedValue();
  page = await mountWorkspace(<PilotEditor id="photo" review />, { role: "organizer" });
  await waitForPage(page);
  const c = page.container;
  await act(async () => [...c.querySelectorAll("button")].find(b => b.textContent?.includes("Добавить участника"))!.click());
  expect(c.querySelector("dialog")?.textContent).toContain("Анна");
  await act(async () => c.querySelector<HTMLInputElement>('dialog input[type="checkbox"]')!.click());
  expect(c.querySelector("dialog")?.textContent).not.toContain("Анна");
  const [name, group] = c.querySelectorAll<HTMLInputElement>("dialog form input");
  const submit = c.querySelector<HTMLButtonElement>("dialog form button")!;
  await act(async () => enter(name, "Петров Пётр"));
  expect(submit.disabled).toBe(true);
  await act(async () => enter(group, "315"));
  await act(async () => submit.click());
  expect(change).toHaveBeenCalledWith(doc, { action: "guest", name: "Петров Пётр", group: "315" });
});
