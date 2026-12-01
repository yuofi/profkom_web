// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockTransport } from "../../mocks/transport";
import { mountWorkspace, settle, change, submit } from "../../test/workspace";
import { directoryApi } from "../../utils/api/directory.api";
import { membershipApi } from "../../utils/api/membership.api";
import type { ContactInfoOut } from "../../utils/api/types";
import { DirectoryPage } from "./DirectoryPages";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let mock: ReturnType<typeof installMockTransport> | undefined;
afterEach(async () => { await page?.cleanup(); page = undefined; mock?.restore(); mock = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const person = (user_id: number, surname: string, group_number: string, budget: boolean): ContactInfoOut => ({
  user_id, surname, name: "Тест", patronymic: "", kkr_name: surname, group_number, location: "", blocks: "",
  phone: "", vk: "", tg: "", email: `${user_id}@example.com`, budget, in_profcom: true,
});
const select = (root: ParentNode, label: string) =>
  Array.from(root.querySelectorAll("label")).find((l) => l.textContent?.startsWith(label))!.querySelector("select")!;

it("contacts find a Telegram or VK username with or without @", async () => {
  mock = installMockTransport("organizer", { delay: 0 });
  vi.spyOn(directoryApi, "contacts").mockResolvedValue([
    { ...person(201, "Синтетический", "301", true), tg: "https://t.me/fake_handle", vk: "https://vk.com/fake_page" },
    person(202, "Другой", "301", true),
  ]);
  page = await mountWorkspace(<DirectoryPage />, { role: "organizer" });
  await settle(); await settle();
  const search = page.container.querySelector<HTMLInputElement>('[placeholder="Имя, группа, почта или ник"]')!;
  for (const query of ["@Fake_Handle", "fake_page", "@fake_page"]) {
    await change(search, query);
    expect(page.container.textContent).toContain("Синтетический");
    expect(page.container.textContent).not.toContain("Другой");
  }
});

it("contacts filter by funding and by the course of the group", async () => {
  mock = installMockTransport("organizer", { delay: 0 });
  vi.spyOn(directoryApi, "contacts").mockResolvedValue([
    person(201, "Первокурсникова", "101", true),
    person(202, "Контрактов", "301", false),
    person(203, "Третьекурсников", " 305", true),
    person(204, "Безгруппов", "", true),
  ]);
  page = await mountWorkspace(<DirectoryPage />, { role: "organizer" });
  await settle(); await settle();
  const shown = () => ["Первокурсникова", "Контрактов", "Третьекурсников", "Безгруппов"].filter((n) => page!.container.textContent!.includes(n));
  expect(shown()).toHaveLength(4);
  const cardNames = () => Array.from(page!.container.querySelectorAll('[class*="contactGrid"] section h2 a'), link => link.textContent?.trim());
  expect(cardNames()).toEqual(["Безгруппов Тест", "Контрактов Тест", "Первокурсникова Тест", "Третьекурсников Тест"]);
  expect(Array.from(select(page.container, "Курс").options).map((o) => o.textContent)).toEqual(["Все курсы", "1 курс", "3 курс"]);
  await change(select(page.container, "Форма обучения"), "contract");
  expect(shown()).toEqual(["Контрактов"]);
  await change(select(page.container, "Форма обучения"), "budget");
  expect(shown()).toEqual(["Первокурсникова", "Третьекурсников", "Безгруппов"]);
  expect(cardNames()).toEqual(["Безгруппов Тест", "Первокурсникова Тест", "Третьекурсников Тест"]);
  await change(select(page.container, "Курс"), "3");
  expect(shown()).toEqual(["Третьекурсников"]);
  await change(select(page.container, "Форма обучения"), "");
  expect(shown()).toEqual(["Контрактов", "Третьекурсников"]);
});

it("contacts use compact cards and separate account management", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  // Archiving is a per-target capability of the category read (PE-01): known mock people.
  vi.spyOn(directoryApi, "contacts").mockResolvedValue([
    person(101, "Первокурсникова", "101", true),
    person(102, "Контрактов", "301", false),
  ]);
  page = await mountWorkspace(<DirectoryPage />, { role: "chair" });
  await settle(); await settle();

  expect(page.container.querySelector('details[class*="filterDetails"]')).not.toBeNull();
  expect(page.container.textContent).toContain("Показано контактов: 2 из 2");
  const cards = [...page.container.querySelectorAll('[class*="contactGrid"] > section')];
  expect(cards).toHaveLength(2);
  const card = cards.find(element => element.querySelector('h2 a[href="/contacts/101"]'))!;
  expect(card.querySelector("details")).toBeNull();
  // The avatar lies under the stretched profile link: a plain decorative image (smoke FS-2).
  const avatar = card.querySelector("img")!;
  expect(avatar.getAttribute("alt")).toBe("");
  expect(avatar.hasAttribute("role")).toBe(false);
  expect(avatar.hasAttribute("tabindex")).toBe(false);
  await act(async () => avatar.click());
  expect(document.querySelector('[aria-label="Просмотр изображения"]')).toBeNull();
  // The whole card is the profile link: no «Подробнее» row (D-08).
  expect(card.textContent).not.toContain("Подробнее");
  expect(Array.from(card.querySelectorAll("a")).map((link) => link.getAttribute("href"))).toEqual(["/contacts/101"]);
  expect(page.container.querySelector("dialog")).toBeNull();
  const manage = Array.from(card.querySelectorAll("button")).find((b) => b.textContent === "Управление аккаунтом")!;
  // A separate control in the card's right column, never inside the stretched link.
  expect(manage.closest("a")).toBeNull();expect(manage.className).toMatch(/manage/);
  expect(manage.parentElement?.className).toMatch(/side/);expect(manage.parentElement?.querySelector('[class*="category"]')).not.toBeNull();
  await act(async () => manage.click());
  expect(page.container.querySelector("dialog")?.textContent).toContain("Причина архивирования");
  expect(Array.from(page.container.querySelectorAll("dialog h3")).map((h) => h.textContent)).toEqual(["Категория участника", "Архивация аккаунта"]);
  expect(page.container.querySelector('dialog section[class*="dangerZone"] details > summary')?.textContent).toBe("Архивировать аккаунт…");
  expect(page.container.querySelectorAll('[class*="contactGrid"] > section')).toHaveLength(2);
});

it("D-08: the profile, block links and account management stay separate controls in a sensible order", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const member = { ...person(101, "Первокурсникова", "101", true), blocks: mock.state.blocks[0].name };
  vi.spyOn(directoryApi, "contacts").mockResolvedValue([member]);
  page = await mountWorkspace(<DirectoryPage />, { role: "chair" });
  await settle(); await settle();
  const card = page.container.querySelector('[class*="contactGrid"] > section')!;
  const controls = Array.from(card.querySelectorAll<HTMLElement>("a, button"));
  // The tab order: the name (the whole card), then its blocks, then the management in the corner.
  expect(controls.map((control) => control.tagName === "A" ? control.getAttribute("href") : control.textContent)).toEqual(["/contacts/101", `/blocks/${mock.state.blocks[0].block_id}`, "Управление аккаунтом"]);
  // Nothing interactive inside another link or button.
  for (const control of controls) expect(control.parentElement!.closest("a, button")).toBeNull();
  expect(card.querySelector('[class*="actions"]')).toBeNull();
});

it("D-08: only who may manage an account sees the management in the card", async () => {
  mock = installMockTransport("organizer", { delay: 0 });
  vi.spyOn(membershipApi, "blocks").mockResolvedValue([]);
  vi.spyOn(directoryApi, "contacts").mockResolvedValue([person(101, "Первокурсникова", "101", true), person(102, "Контрактов", "301", false)]);
  page = await mountWorkspace(<DirectoryPage />, { role: "organizer" });
  await settle(); await settle();
  const cards = () => Array.from(page!.container.querySelectorAll('[class*="contactGrid"] > section'));
  expect(cards()).toHaveLength(2);
  for (const card of cards()) {
    expect(card.querySelector("button")).toBeNull();
    expect(card.querySelector('[class*="side"] [class*="category"]')?.textContent).toBe("Джун");
  }
  await page.cleanup(); mock.restore();
  mock = installMockTransport("chair", { delay: 0 });
  page = await mountWorkspace(<DirectoryPage />, { role: "chair" });
  await settle(); await settle();
  for (const card of cards()) expect(Array.from(card.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Управление аккаунтом"]);
});

it.each([[true, "40px"], [false, "48px"]])("D-08: a phone (%s) shows each contact as a list row with a %s avatar", async (phone, size) => {
  mock = installMockTransport("organizer", { delay: 0 });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(max-width: 768px)" ? phone : !phone, media: query, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(directoryApi, "contacts").mockResolvedValue([person(201, "Первокурсникова", "101", true)]);
  page = await mountWorkspace(<DirectoryPage />, { role: "organizer" });
  await settle(); await settle();
  const avatar = page.container.querySelector<HTMLElement>('[class*="contactGrid"] > section [class*="header"] > :first-child')!;
  expect(avatar.style.width).toBe(size);expect(avatar.querySelector("img")?.getAttribute("alt")).toBe("");
});

it("account management hides archiving that the server refuses and closes before its reread", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  vi.spyOn(directoryApi, "contacts").mockResolvedValue([person(101, "Обычная", "101", true), person(104, "Председатель", "301", true)]);
  const category = vi.spyOn(membershipApi, "category");
  page = await mountWorkspace(<DirectoryPage />, { role: "chair" });
  await settle(); await settle();
  const manage = (index: number) => Array.from(page!.container.querySelectorAll('[class*="contactGrid"] > section')[index].querySelectorAll("button")).find((b) => b.textContent === "Управление аккаунтом")!;
  await act(async () => manage(1).click());await settle();
  const chairDialog = page.container.querySelector("dialog")!;
  expect(chairDialog.textContent).not.toContain("Причина архивирования");
  expect(chairDialog.textContent).toContain("Председателя архивируют только после передачи поста");
  await act(async () => chairDialog.querySelector<HTMLButtonElement>('button[aria-label="Закрыть сведения об участнике"]')!.click());
  await act(async () => manage(0).click());await settle();
  const form = Array.from(page.container.querySelectorAll<HTMLFormElement>("dialog form")).find((f) => f.querySelector('[name="reason"]') && f.textContent?.includes("Архивировать аккаунт"))!;
  const reads = category.mock.calls.length;
  expect(reads).toBeGreaterThan(0);
  await change(form.querySelector("textarea")!, "Окончил обучение");
  await submit(form);await settle();await settle();
  expect(mock.adapter.history.post.map((request) => request.url)).toContain("/accounts/101/archive");
  expect(page.container.querySelector("dialog")).toBeNull();
  expect(category.mock.calls.length).toBe(reads);
});

it("account management does not blame the chair rule when the archive check could not be read (PE-01)", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  vi.spyOn(directoryApi, "contacts").mockResolvedValue([person(101, "Обычная", "101", true)]);
  vi.spyOn(membershipApi, "categories").mockRejectedValue(Object.assign(new Error("offline"), { status: 503 }));
  page = await mountWorkspace(<DirectoryPage />, { role: "chair" });
  await settle(); await settle();
  const manage = Array.from(page.container.querySelectorAll('[class*="contactGrid"] > section')[0].querySelectorAll("button")).find((b) => b.textContent === "Управление аккаунтом")!;
  await act(async () => manage.click());await settle();
  const dialog = page.container.querySelector("dialog")!;
  expect(dialog.textContent).not.toContain("Председателя архивируют");
  expect(dialog.textContent).not.toContain("Причина архивирования");
  expect(dialog.textContent).toContain("Не удалось проверить, можно ли архивировать этот аккаунт");
});

it("links full block names without avatar chips and marks only the explicit master ID", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const title = "Очень длинное название блока для проверки компактной карточки и полной ссылки";
  const master = person(201, "Одинаковая", "301", true), namesake = person(202, "Одинаковая", "301", true);
  namesake.blocks = title;
  vi.spyOn(directoryApi, "contacts").mockResolvedValue([master, namesake]);
  vi.spyOn(membershipApi, "blocks").mockResolvedValue([{ ...mock.state.blocks[0], block_id: "stable-master-block", name: title, master: { ...mock.state.blocks[0].master!, user: { user_id: master.user_id, display_name: "Одинаковая Тест", avatar_url: null } } }]);
  page = await mountWorkspace(<DirectoryPage />, { role: "chair" });
  await settle();await settle();
  const cards = page.container.querySelectorAll('[class*="contactGrid"] > section');
  expect(cards).toHaveLength(2);
  for (const card of cards) {
    const link = card.querySelector<HTMLAnchorElement>('a[href="/blocks/stable-master-block"]')!;
    expect(link.textContent).toBe(title);expect(link.title).toBe(title);
    expect(link.querySelector("img, [class*=avatar]")).toBeNull();
  }
  expect(cards[0].querySelector('[data-block-master="true"]')).not.toBeNull();
  expect(cards[0].querySelector('[data-block-master] a')?.getAttribute("aria-description")).toBe("Руководит блоком");
  expect(cards[0].querySelector('[data-block-master] a svg[aria-hidden="true"]')).not.toBeNull();
  expect(cards[1].querySelector('a[href="/blocks/stable-master-block"] svg')).toBeNull();
  expect(cards[0].textContent).not.toContain("мастер");expect(cards[0].querySelector('[class*="masterBlock"]')).not.toBeNull();
  expect(cards[1].textContent).not.toContain("мастер");expect(cards[1].querySelector('[class*="masterBlock"]')).toBeNull();
  expect(master.blocks).toBe("");
});

it("widening the window from a phone opens the collapsed filters again (PE-09)", async () => {
  mock = installMockTransport("organizer", { delay: 0 });
  let listener: ((event: MediaQueryListEvent) => void) | undefined;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: (_: string, handler: (event: MediaQueryListEvent) => void) => { listener = handler; }, removeEventListener: () => { listener = undefined; } }));
  vi.spyOn(directoryApi, "contacts").mockResolvedValue([person(201, "Первокурсникова", "101", true)]);
  page = await mountWorkspace(<DirectoryPage />, { role: "organizer" });
  await settle();
  const filters = () => page!.container.querySelector<HTMLDetailsElement>('details[class*="filterDetails"]')!;
  expect(filters().open).toBe(false);
  await act(async () => listener!({ matches: true } as MediaQueryListEvent));
  expect(filters().open).toBe(true);
});

it("the search takes ё as е and the words in any order (PE-23)", async () => {
  mock = installMockTransport("organizer", { delay: 0 });
  vi.spyOn(directoryApi, "contacts").mockResolvedValue([
    { ...person(201, "Фёдоров", "101", true), name: "Пётр" },
    { ...person(202, "Мастерова", "301", false), name: "Мария" },
  ]);
  page = await mountWorkspace(<DirectoryPage />, { role: "organizer" });
  await settle(); await settle();
  const search = page.container.querySelector<HTMLInputElement>('input[type="search"]')!;
  const shown = () => ["Фёдоров", "Мастерова"].filter((n) => page!.container.textContent!.includes(n));
  await change(search, "федоров");
  expect(shown()).toEqual(["Фёдоров"]);
  await change(search, "  мария   МАСТЕРОВА ");
  expect(shown()).toEqual(["Мастерова"]);
  await change(search, "петр 101");
  expect(shown()).toEqual(["Фёдоров"]);
});

it("the address list is read, not saved, and offers a copy (PE-20)", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  page = await mountWorkspace(<DirectoryPage />, { role: "chair" });
  await settle(); await settle();
  const button = (label: string) => Array.from(page!.container.querySelectorAll("button")).find((b) => b.textContent === label)!;
  await act(async () => button("Получить список адресов").click()); await settle();
  const exportBox = page.container.querySelector("textarea")!.closest("details")!;
  expect(exportBox.textContent).toContain("Список адресов готов.");
  expect(exportBox.textContent).not.toContain("Изменения сохранены");
  expect(exportBox.querySelector("form")).toBeNull();
  await act(async () => button("Скопировать").click()); await settle();
  expect(writeText).toHaveBeenCalledWith(page.container.querySelector("textarea")!.value);
  expect(exportBox.textContent).toContain("Адреса скопированы.");
});
