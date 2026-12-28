// @vitest-environment jsdom
import { readCss } from "../../test/cssRules";
import { act } from "react";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { change, field, mountWorkspace, pick, submit, waitForPage } from "../../test/workspace";
import { membershipApi } from "../../utils/api/membership.api";
import { richText } from "../../utils/api/contract";
import { BlockPage } from "./MembershipPages";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let mock: ReturnType<typeof installMockTransport> | undefined;
beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } });
});
afterEach(async () => { await page?.cleanup();page = undefined;mock?.restore();mock = undefined;vi.restoreAllMocks(); });
// A card's title is its own heading or the heading of its first row (with the card's button).
const card = (title: string) => [...page!.container.querySelectorAll("section")].find(section => section.querySelector(":scope > h2, :scope > div > h2")?.textContent === title);
const nav = () => page!.container.querySelector('header [role="group"][aria-label="Действия блока"]')!;
const texts = (root: Element, selector: string) => [...root.querySelectorAll(selector)].map(item => item.textContent);
const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === text || item.getAttribute("aria-label") === text);
async function openBlock(role: "chair" | "organizer" = "chair", blockId = "block-info") {
  page = await mountWorkspace(<Routes><Route path="/blocks/:id" element={<BlockPage />} /></Routes>, { path: `/blocks/${blockId}`, role });await waitForPage(page);
  return mock!.state.blocks.find(block => block.block_id === blockId)!;
}

it("puts the block's actions in one row under its name, the avatar and «Все блоки» at the side (D-05)", async () => {
  mock = installMockTransport("chair", { delay: 0 });await openBlock();
  const header = page!.container.querySelector("header")!;
  expect(nav().closest("header > div")).toBe(header.firstElementChild);
  expect(nav().previousElementSibling?.tagName).toBe("H1");
  expect(texts(nav(), "a")).toEqual(["Задачи блока", "Учесть волонтёрскую работу", "Гайд блока", "Сообщество блока"]);
  expect(button(nav(), "Настройки блока")).toBeDefined();
  expect(button(nav(), "Настройки чата")).toBeUndefined();
  expect(button(card("О блоке")!, "Настройки блока")).toBeUndefined();
  // The chair is not in this block: the application is the last action of the row.
  expect(nav().lastElementChild?.tagName).toBe("FORM");expect(button(nav(), "Подать заявку в блок")).toBeDefined();
  expect(texts(header.querySelector('[class*="blockHeaderActions"]')!, "a")).toEqual(["Все блоки"]);
  // No card holds only buttons any more: the first card is the description.
  expect(texts(page!.container, "section > h2, section > div > h2")).toEqual(["О блоке", "Руководство", "Состав блока"]);
});

it("offers the service account no application: it is a member of no block (owner 2026-11-08)", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const join = vi.spyOn(membershipApi, "join");
  page = await mountWorkspace(<Routes><Route path="/blocks/:id" element={<BlockPage />} /></Routes>,
    { path: "/blocks/block-info", session: { ...mock.state.session, service_account: true } });
  await waitForPage(page, () => !!page!.container.querySelector("h1")?.textContent?.trim());
  expect(button(nav(), "Подать заявку в блок")).toBeUndefined();expect(nav().querySelector("form")).toBeNull();
  const note = [...nav().querySelectorAll("span")].find(span => span.textContent === "Сервисный аккаунт не состоит в блоках")!;
  expect(note.className).toMatch(/navNote/);
  // Its other actions stay: it reads every block's tasks.
  expect(texts(nav(), "a")).toContain("Задачи блока");
  expect(join).not.toHaveBeenCalled();
});

it("keeps every action of a plain member reachable and shows no editors to them (D-05)", async () => {
  mock = installMockTransport("organizer", { delay: 0 });const block = await openBlock("organizer");
  expect(block.members.some(member => member.user.user_id === mock!.state.session.user_id)).toBe(true);
  expect(texts(nav(), "a")).toEqual(["Задачи блока", "Гайд блока", "Сообщество блока"]);
  expect(nav().querySelector("form")).toBeNull();
  expect(card("О блоке")?.textContent).toContain("Рассказываем о жизни Профкома.");
  expect(page!.container.querySelector('textarea[name="body"]')).toBeNull();
  expect(page!.container.textContent).not.toContain("Изменить описание");
  expect(button(card("Руководство")!, "Изменить руководство")).toBeUndefined();expect(button(card("Руководство")!, "Изменить HR блока")).toBeUndefined();
  expect(texts(card("Руководство")!, "h3")).toEqual(["Мастер блока", "HR блока"]);
  expect(button(card("Состав блока")!, "Убрать")).toBeUndefined();
  expect(card("Состав блока")!.textContent).toContain("Чтобы выйти из блока");
});

it("names the guide in the header when it cannot be opened yet, in the header's ink (D-05)", async () => {
  mock = installMockTransport("organizer", { delay: 0 });mock.state.blocks[0].guide_material_id = null;
  await openBlock("organizer");
  const note = [...nav().querySelectorAll("span")].find(span => span.textContent === "Гайд ещё готовится")!;
  expect(note.className).toMatch(/navNote/);
});

it("shows «О блоке» without a description only to those who may write one (D-05)", async () => {
  mock = installMockTransport("organizer", { delay: 0 });mock.state.blocks[0].description = richText("  ");
  await openBlock("organizer");
  expect(card("О блоке")).toBeUndefined();
  await page!.cleanup();page = undefined;mock.restore();
  mock = installMockTransport("chair", { delay: 0 });mock.state.blocks[0].description = richText("");
  await openBlock();
  const about = card("О блоке")!;
  expect(about.querySelector('[class*="markdown"]')).toBeNull();
  expect(about.querySelector(":scope > details > summary")?.textContent).toBe("Изменить описание");
});

it("opens the description form in place and keeps its draft while it is closed (D-05)", async () => {
  mock = installMockTransport("chair", { delay: 0 });const block = await openBlock();
  const details = card("О блоке")!.querySelector<HTMLDetailsElement>(":scope > details")!;
  expect(details.open).toBe(false);
  await act(async () => details.querySelector("summary")!.click());expect(details.open).toBe(true);
  await change(field(details, "body"), "Черновик описания блока");
  await act(async () => details.querySelector("summary")!.click());expect(details.open).toBe(false);
  // Closing hides the form, it does not unmount it: the draft and the leave warning stay.
  expect(field(details, "body").value).toBe("Черновик описания блока");
  await act(async () => details.querySelector("summary")!.click());
  const command = vi.spyOn(membershipApi, "updateBlock");
  await submit(details.querySelector("form")!);await waitForPage(page!);
  expect(command).toHaveBeenCalledWith(block.block_id, expect.objectContaining({ description: richText("Черновик описания блока"), expected_revision: 1 }));
});

it("reads the master with the deputies beside the block's HR, with one change button in the heading (D-05)", async () => {
  mock = installMockTransport("chair", { delay: 0 });await openBlock();
  const leadership = card("Руководство")!;
  const change = button(leadership, "Изменить руководство")!;
  expect(change.parentElement!.querySelector("h2")?.textContent).toBe("Руководство");
  const [master, hr] = [...leadership.querySelectorAll("h3")].map(heading => heading.parentElement!);
  expect(master.querySelector("li")?.textContent).toContain("Заместители:");
  expect(master.querySelector('li button')).toBeNull();
  expect(hr.querySelector('button[aria-label="Изменить HR блока"]')).not.toBeNull();
  expect(leadership.lastElementChild?.textContent).toContain("Заместителей выбирают из состава блока.");
  expect(card("Состав блока")!.textContent).not.toContain("Служебное назначение");
});

it("offers only admitted block members for deputy appointments", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const block = await openBlock();
  const outsider = mock.state.people.find(person => person.user_id !== block.master!.user.user_id
    && !block.members.some(member => member.user.user_id === person.user_id))!;
  const candidate = block.members.find(member =>
    member.user.user_id !== block.master!.user.user_id
    && !block.master!.deputy_user_ids.includes(member.user.user_id!))!.user;
  await act(async () => button(card("Руководство")!, "Изменить руководство")!.click());
  await waitForPage(page!);
  const section = document.querySelector<HTMLElement>('section[aria-label="Заместители мастера"]')!;
  expect(section.textContent).toContain("одобрить его заявку");
  await expect(pick(section, "users", String(outsider.user_id))).rejects.toThrow("Missing entity choice");
  await pick(section, "users", String(candidate.user_id));
  await submit(section.querySelector("form")!);
  await waitForPage(page!);
  expect(block.master!.deputy_user_ids).toContain(candidate.user_id);
});

it("removes a member by a short «Убрать» that names the member and still asks first (D-05)", async () => {
  mock = installMockTransport("chair", { delay: 0 });const block = await openBlock();const member = block.members[0].user;
  const remove = button(card("Состав блока")!, `Убрать из состава: ${member.display_name}`)!;
  expect(remove.textContent).toBe("Убрать");expect(remove.title).toBe(`Убрать из состава: ${member.display_name}`);
  expect(remove.closest("li")?.textContent).toContain(member.display_name);
  const command = vi.spyOn(membershipApi, "remove");
  await submit(remove.closest("form")!);
  expect(command).not.toHaveBeenCalled();
  expect(remove.closest("form")!.querySelector('[role="alert"]')?.textContent).toContain(`Исключить ${member.display_name} из блока «${block.name}»?`);
  await act(async () => button(remove.closest("form")!, "Да, исключить")!.click());await waitForPage(page!);
  expect(command).toHaveBeenCalledWith(block.block_id, member.user_id);
});

it("shows an application in the header once it is sent, with its way to the requests (D-05)", async () => {
  mock = installMockTransport("organizer", { delay: 0 });mock.state.blocks[0].members = [];
  await openBlock("organizer");
  await submit(button(nav(), "Подать заявку в блок")!.closest("form")!);
  await waitForPage(page!, () => !nav().querySelector("form"));
  expect(nav().querySelector("p")?.textContent).toMatch(/^Заявка: На рассмотрении HR · Открыть$/);
  expect(nav().querySelector('p a[href="/blocks/requests"]')?.textContent).toBe("Открыть");
});

it.each([false, true])("shows the master only in leadership and excludes them from adding (stale membership: %s)", async stale => {
  mock = installMockTransport("chair", { delay: 0 });
  mock.state.session = { ...mock.state.session, service_account: true, user_id: 9999 };
  const block = mock.state.blocks[0];
  const leader = block.master!.user;
  block.members = block.members.filter(member => member.user.user_id !== leader.user_id);
  if (stale) block.members.push({ user: leader, block_category: "member" });
  const candidate = mock.state.people.find(person => person.user_id !== leader.user_id
    && !block.members.some(member => member.user.user_id === person.user_id))!;
  page = await mountWorkspace(<Routes><Route path="/blocks/:id" element={<BlockPage />} /></Routes>,
    { path: `/blocks/${block.block_id}`, session: mock.state.session });
  await waitForPage(page);
  expect(card("Руководство")!.textContent).toContain(leader.display_name);
  expect(card("Состав блока")!.textContent).not.toContain(leader.display_name);
  const deputy = block.members.find(member => block.master!.deputy_user_ids.includes(member.user.user_id!))!;
  expect(button(card("Состав блока")!, `Убрать из состава: ${deputy.user.display_name}`)).toBeUndefined();
  await act(async () => button(card("Состав блока")!, "Добавить участника")!.click());
  await waitForPage(page);
  const dialog = page.container.querySelector("dialog")!;
  await expect(pick(dialog, "user", String(leader.user_id))).rejects.toThrow("Missing entity choice");
  await pick(dialog, "user", String(candidate.user_id));
  await submit(dialog.querySelector("form")!);
  await waitForPage(page);

  const remove = button(card("Состав блока")!, `Убрать из состава: ${candidate.display_name}`)!;
  expect(remove).toBeDefined();
  await submit(remove.closest("form")!);
  await act(async () => button(remove.closest("form")!, "Да, исключить")!.click());
  await waitForPage(page);
  expect(block.members.some(member => member.user.user_id === candidate.user_id)).toBe(false);
  expect(block.master?.user.user_id).toBe(leader.user_id);
  expect(mock.adapter.history.put.some(request => request.url === `/blocks/${block.block_id}/members/${candidate.user_id}`)).toBe(true);
});

it("keeps the phone variants of the leader rows and the member rows (D-04, D-05)", () => {
  const phone = "@media (max-width: 768px)";
  const rows = readCss(`${__dirname}/EventEditor.module.css`);
  // The leader and pencil share a line. Deputies appear underneath, indented.
  expect(rows.rule(".leaderRow > .iconButton", phone)).toMatchObject({
    "grid-column": "2",
    "grid-row": "1",
  });
  const below = { "grid-column": "1 / -1", "grid-row": "2" };
  expect(rows.rule(".leaderRow > .deputies", phone)).toMatchObject({
    ...below,
    "padding-left": "14px",
  });
  // A narrow column on a wider screen stacks the same way.
  const narrow = "@container (max-width: 34rem)";
  expect(rows.rule(".leaderRow > .deputies", narrow)).toMatchObject(below);

  const block = readCss(`${__dirname}/MembershipPages.module.css`);
  expect(block.rule(".leadership", phone)["grid-template-columns"]).toBe("minmax(0, 1fr)");
  expect(block.rule(".members .member.member", phone)["flex-wrap"]).toBe("nowrap");
  // The removal question is never squeezed beside the name.
  const confirming = '.members .member.member:has([role="alert"])';
  expect(block.rule(confirming, phone)["flex-wrap"]).toBe("wrap");
});
