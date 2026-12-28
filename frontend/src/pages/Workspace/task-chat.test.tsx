// @vitest-environment jsdom
import { act, useState } from "react";
import { Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { mountWorkspace, waitForPage, change, field, pick, submit } from "../../test/workspace";
import { installMockTransport } from "../../mocks/transport";
import { taskChatApi, type ChatBinding, type ChatSettings, type TaskChatContext } from "../../utils/api/taskChat.api";
import { tasksApi } from "../../utils/api/tasks.api";
import { taskQueuesApi } from "../../utils/api/taskQueues.api";
import { ApiError } from "../../utils/api/request";
import { TaskChatToggle, TaskChatDelivery } from "./TaskChatAnnouncement";
import { TaskChatSettings } from "./TaskChatSettings";
import { TrackerTaskCreatePage } from "./TaskCreateForm";
import type { Task, UserRef } from "../../utils/api/contract";

const scope = { kind: "block" as const, id: "block-it" };
const binding: ChatBinding = { binding_id: "binding-1", revision: 7, provider: "vk", bot_identity: 987654, peer_id: 2000000001, title: "IT · команда", state: "linked", confirmed_at: "2026-11-10T10:00:00Z", observed_at: "2026-11-10T10:00:00Z" };
const context: TaskChatContext = { scope, binding, available: true, reason: null, can_manage: true, bot_online: true, recipient_mode: "all", missing_vk_user_ids: [] };
const user: UserRef = { user_id: 101, display_name: "Анна Смирнова", avatar_url: null };
let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let mock: ReturnType<typeof installMockTransport> | undefined;
afterEach(async () => { await page?.cleanup();page = undefined;mock?.restore();mock = undefined;vi.restoreAllMocks(); });
const button = (label: string) => [...page!.container.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label)!;
const toggle = () => page!.container.querySelector<HTMLInputElement>('[role="switch"]')!;
function Card({ data = context, error = false, initiallyEnabled = false }: { data?: TaskChatContext; error?: boolean; initiallyEnabled?: boolean }) {
  const [enabled, setEnabled] = useState(initiallyEnabled);
  return <TaskChatToggle context={data} loading={false} error={error} retry={() => {}} enabled={enabled} onChange={setEnabled} title="Подготовить макет" teamTitle="IT" assignees={[user]} />;
}
it("starts off and previews only public message fields, mentioning all without selected assignees", async () => {
  page = await mountWorkspace(<Card />);
  expect(toggle().checked).toBe(false);
  expect(page.container.textContent).toContain("Создадим задачу без сообщения в чате");
  await act(async () => toggle().click());
  expect(page.container.textContent).toContain("Упомянем всех участников чата");
  const details = page.container.querySelector("details")!;
  expect(details.open).toBe(false);
  expect(details.textContent).toContain("Подготовить макет");
  expect(details.textContent).not.toContain("Срок:");
  expect(details.textContent).toContain("Описание и вложения останутся на сайте");
});
it.each([
  ["2026-12-24", "24.12.2026, до конца дня МСК"],
  ["2026-12-24T00:15", "24.12.2026 в 00:15 МСК"],
])("previews the Moscow deadline %s in the chat message", async (deadline, expected) => {
  page = await mountWorkspace(
    <TaskChatToggle context={context} loading={false} error={false} retry={vi.fn()} enabled
      onChange={vi.fn()} title="Проверка" teamTitle="IT" assignees={[]} deadline={deadline} />,
  );
  expect(page.container.querySelector("details")?.textContent).toContain(`Срок: ${expected}`);
});
it("shows selected people instead of all and permits queued delivery while the bot is offline", async () => {
  page = await mountWorkspace(<Card data={{ ...context, recipient_mode: "assignees", bot_online: false }} initiallyEnabled />);
  expect(page.container.textContent).toContain("Упомянем: Анна Смирнова.");
  expect(page.container.textContent).not.toContain("Упомянем всех");
  expect(page.container.textContent).toContain("Сообщение подождёт его возвращения");
});
it.each([
  ["unsupported_scope", "Для этой очереди рассылка в чат недоступна."],
  ["private_queue", "Задачи из закрытой очереди нельзя отправлять в общий чат."],
  ["block_archived", "Рассылка недоступна для архивного блока."],
  ["forbidden", "У вас нет права отправлять сообщения в чат этой команды."],
  ["no_chat", "К этой команде ещё не привязан чат."],
  ["chat_unavailable", "Боту недоступен чат."],
  ["event_closed", "Рассылка остановлена при закрытии мероприятия."],
  ["bot_offline", "Бот временно не в сети."],
  ["bot_unavailable", "Связь с ботом выключена."],
  ["missing_vk", "Не у всех исполнителей привязан VK."],
])("explains unavailable context %s without silently enabling all mentions", async (reason, message) => {
  page = await mountWorkspace(<Card data={{ available: false, reason }} />);
  expect(toggle().disabled).toBe(true);
  expect(page.container.textContent).toContain(message);
  expect(page.container.textContent).not.toContain("Чат не подключён");
  expect(page.container.querySelector('a')).toBeNull();
});
it("returns the same minimal refusal in the role picker for a block member", async () => {
  mock = installMockTransport("organizer", { delay: 0 });
  const block = mock.state.blocks.find(item => item.members.some(row => row.user.user_id === mock!.state.session.user_id))!;
  const result = await taskChatApi.context(undefined, { kind: "block", id: block.block_id }, [], true);
  expect(result).toEqual({ available: false, reason: "forbidden" });
});
it("offers the scoped settings link only to an authorized manager", async () => {
  page = await mountWorkspace(<Card data={{ ...context, available: false, binding: null, reason: "no_chat" }} />);
  expect(page.container.querySelector('a')?.getAttribute("href")).toBe("/blocks/block-it?chat=settings");
});
it.each(["missing_vk", "network"])("can turn an enabled switch OFF after context becomes %s", async failure => {
  page = await mountWorkspace(<Card initiallyEnabled data={{ ...context, available: false, reason: "missing_vk", missing_vk_user_ids: [101] }} error={failure === "network"} />);
  expect(toggle().checked).toBe(true);expect(toggle().disabled).toBe(false);
  await act(async () => toggle().click());
  expect(toggle().checked).toBe(false);expect(toggle().disabled).toBe(true);
});

async function createPage(readContext: () => Promise<TaskChatContext> = async () => context) {
  mock = installMockTransport("chair", { delay: 0 });
  const queue = { ...mock.state.queues[0], queue_id: "chat-queue", name: "IT", key: "IT", scope, access: "granted" as const, capabilities: ["create_task", "assign_task_others"], assignable_users: [user] };
  mock.state.queues.push(queue);
  vi.spyOn(taskQueuesApi, "get").mockImplementation(async id => ({ ...queue, queue_id: id }));
  vi.spyOn(taskChatApi, "context").mockImplementation(readContext);
  const created = vi.spyOn(tasksApi, "create").mockResolvedValue(mock.state.tasks[0]);
  page = await mountWorkspace(<Routes><Route path="/tasks/new" element={<TrackerTaskCreatePage />} /><Route path="/tasks/:id" element={<p>Задача создана</p>} /></Routes>, { path: "/tasks/new?queue_id=chat-queue" });
  await waitForPage(page, () => !!page!.container.querySelector("form"));
  return created;
}
it("fits the actual form between assignees and watchers, and omits announcement by default", async () => {
  const create = await createPage();
  const side = page!.container.querySelector('[aria-label="Параметры новой задачи"]')!.textContent!;
  expect(side.indexOf("Уведомить чат VK")).toBeGreaterThan(side.indexOf("Исполнители"));
  expect(side.indexOf("Уведомить чат VK")).toBeLessThan(side.indexOf("Наблюдатели"));
  await change(field(page!.container, "title"), "Задача без рассылки");
  await submit(page!.container.querySelector("form")!);await waitForPage(page!);
  expect(create).toHaveBeenCalledOnce();expect(create.mock.calls[0][0]).not.toHaveProperty("chat_announcement");
});
it("keeps opt-in in the task idempotency payload and reuses the key after a lost response", async () => {
  const create = await createPage();
  create.mockRejectedValueOnce(new ApiError("lost response", 0, "network_error"));
  await change(field(page!.container, "title"), "Одна задача и одно сообщение");
  await act(async () => toggle().click());
  await submit(page!.container.querySelector("form")!);await waitForPage(page!);
  await submit(page!.container.querySelector("form")!);await waitForPage(page!);
  expect(create).toHaveBeenCalledTimes(2);
  const [first, second] = create.mock.calls.map(call => call[0]);
  expect(first.chat_announcement).toEqual({ enabled: true, binding_revision: 7 });
  expect(second.idempotency_key).toBe(first.idempotency_key);
  expect(page!.container.textContent).toContain("Задача создана");
});
it("resets the choice when changing queues and keeps the draft title", async () => {
  const create = await createPage();
  await change(field(page!.container, "title"), "Сохранённый черновик");
  await act(async () => toggle().click());
  await change(field(page!.container, "queue"), mock!.state.queues[0].queue_id);await waitForPage(page!);
  expect(toggle().checked).toBe(false);expect(field(page!.container, "title").value).toBe("Сохранённый черновик");
  await submit(page!.container.querySelector("form")!);await waitForPage(page!);
  expect(create.mock.calls[0][0]).not.toHaveProperty("chat_announcement");
});
it.each(["missing_vk", "network"])("preserves the draft and permits creation without announcement after %s", async failure => {
  let bad = false;
  const create = await createPage(async () => {
    if (bad && failure === "network") throw new ApiError("offline", 0, "network_error");
    return bad ? { ...context, available: false, recipient_mode: "assignees", reason: "missing_vk", missing_vk_user_ids: [101] } : context;
  });
  await change(field(page!.container, "title"), "Сохраним без рассылки");
  await act(async () => toggle().click());bad = true;
  await pick(page!.container, "users", "101");await waitForPage(page!);
  await submit(page!.container.querySelector("form")!);await waitForPage(page!);
  expect(create).not.toHaveBeenCalled();expect(toggle().disabled).toBe(false);
  await act(async () => toggle().click());await submit(page!.container.querySelector("form")!);await waitForPage(page!);
  expect(create.mock.calls[0][0]).not.toHaveProperty("chat_announcement");
  expect(create.mock.calls[0][0].assignees).toEqual([{ user_id: 101, hours: 0 }]);
});
it("refuses a changed binding until the author reviews and opts into the new revision", async () => {
  let revision = 7;
  const create = await createPage(async () => ({ ...context, binding: { ...binding, revision } }));
  await change(field(page!.container, "title"), "Проверяем другой чат");await act(async () => toggle().click());
  revision = 8;await act(async () => { await page!.client.invalidateQueries({ queryKey: ["tasks", "chat-context"] }); });await waitForPage(page!);
  await submit(page!.container.querySelector("form")!);await waitForPage(page!);
  expect(create).not.toHaveBeenCalled();expect(page!.container.textContent).toContain("Привязка чата изменилась");
  await act(async () => toggle().click());await act(async () => toggle().click());
  await submit(page!.container.querySelector("form")!);await waitForPage(page!);
  expect(create.mock.calls[0][0].chat_announcement).toEqual({ enabled: true, binding_revision: 8 });
});

it("gets a one-use command with the current revision, then hides it after bot confirmation", async () => {
  let settings: ChatSettings = { scope, revision: 0, binding: null, capabilities: ["manage_chat", "link_chat"] };
  vi.spyOn(taskChatApi, "settings").mockImplementation(async () => settings);
  const issue = vi.spyOn(taskChatApi, "linkCode").mockResolvedValue({ code: "ABCDE-FGHJK", command: "/site_bind ABCDE-FGHJK", expires_at: new Date(Date.now() + 600000).toISOString(), revision: 0 });
  page = await mountWorkspace(<TaskChatSettings scope={scope} />);await waitForPage(page);
  await act(async () => button("Получить код подключения").click());await waitForPage(page);
  expect(issue).toHaveBeenCalledWith(scope, { expected_revision: 0 });
  expect(page.container.querySelector<HTMLInputElement>('input[aria-label="Команда подключения чата"]')?.value).toBe("/site_bind ABCDE-FGHJK");
  settings = { scope, revision: 7, binding, capabilities: ["manage_chat", "link_chat", "unlink_chat"] };
  await act(async () => { await page!.client.invalidateQueries({ queryKey: ["tasks", "chat-settings"] }); });await waitForPage(page!);
  expect(page.container.querySelector('input[aria-label="Команда подключения чата"]')).toBeNull();
  expect(page.container.textContent).toContain("Привязка чата обновлена");
});
it("offers only disconnection for an archived event chat", async () => {
  const event = { kind: "event" as const, id: "archive" };
  vi.spyOn(taskChatApi, "settings").mockResolvedValue({
    scope: event, binding, revision: 7, capabilities: ["unlink_chat"],
  });
  page = await mountWorkspace(<TaskChatSettings scope={event} />);
  await waitForPage(page);
  expect(page.container.textContent).toContain("Сезон закрыт");
  expect(page.container.textContent).not.toContain("Подключить другой чат");
  expect(button("Отключить чат…")).toBeDefined();
});
it("service-style capabilities permit confirmed unlink but never issuing an identity code", async () => {
  const settings: ChatSettings = { scope, revision: 7, binding, capabilities: ["manage_chat", "unlink_chat"] };
  vi.spyOn(taskChatApi, "settings").mockResolvedValue(settings);
  const issue = vi.spyOn(taskChatApi, "linkCode");
  const unlink = vi.spyOn(taskChatApi, "unlink").mockResolvedValue({ ...settings, revision: 8, binding: null, capabilities: ["manage_chat"] });
  page = await mountWorkspace(<TaskChatSettings scope={scope} />);await waitForPage(page);
  expect(page.container.textContent).not.toContain("Получить код");
  await act(async () => button("Отключить чат…").click());expect(unlink).not.toHaveBeenCalled();
  await act(async () => button("Отключить чат").click());await waitForPage(page);
  expect(unlink).toHaveBeenCalledWith(scope, { expected_revision: 7 });expect(issue).not.toHaveBeenCalled();
  expect(page.container.textContent).toContain("Чат не подключён");
});
it("clears the challenge and protected data after permission revocation", async () => {
  const read = vi.spyOn(taskChatApi, "settings").mockResolvedValue({ scope, revision: 7, binding, capabilities: ["manage_chat", "link_chat"] });
  vi.spyOn(taskChatApi, "linkCode").mockResolvedValue({ code: "ABCDE-FGHJK", command: "/site_bind ABCDE-FGHJK", expires_at: new Date(Date.now() + 600000).toISOString(), revision: 7 });
  page = await mountWorkspace(<TaskChatSettings scope={scope} />);await waitForPage(page);
  await act(async () => button("Подключить другой чат").click());await waitForPage(page);
  read.mockRejectedValue(new ApiError("refused", 403, "forbidden"));
  await act(async () => { await page!.client.invalidateQueries({ queryKey: ["tasks", "chat-settings"] }); });await waitForPage(page!);
  expect(page.container.textContent).not.toContain(binding.title);
  expect(page.container.querySelector('input')).toBeNull();
});
it("explains why a partially delivered event announcement cannot be retried", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const task: Task = { ...mock.state.tasks[0], chat_announcement: {
    announcement_id: "job-1", revision: 3, state: "partial", error_code: "event_closed",
    created_at: "2026-11-10T10:00:00Z", created_by: user, sent_at: null, capabilities: [],
  } };
  page = await mountWorkspace(<TaskChatDelivery task={task} />);
  expect(page.container.textContent).toContain("Сообщение отправлено не полностью");
  expect(page.container.textContent).toContain("Рассылка остановлена при закрытии мероприятия.");
  expect(page.container.textContent).not.toContain("Повторить отправку");
});
it("explains an unconfirmed delivery without offering a second send", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const task: Task = { ...mock.state.tasks[0], chat_announcement: {
    announcement_id: "job-1", revision: 4, state: "failed", error_code: "vk_delivery_unconfirmed",
    created_at: "2026-11-10T10:00:00Z", created_by: user, sent_at: null, capabilities: [],
  } };
  page = await mountWorkspace(<TaskChatDelivery task={task} />);
  expect(page.container.textContent).toContain("VK не подтвердил доставку");
  expect(page.container.textContent).toContain("Проверьте беседу");
  expect(page.container.textContent).not.toContain("Повторить отправку");
});
it("retries delivery with its own revision and does not recreate the task", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const task: Task = { ...mock.state.tasks[0], chat_announcement: { announcement_id: "job-1", revision: 4, state: "failed", error_code: "chat_unavailable", created_at: "2026-11-10T10:00:00Z", created_by: user, sent_at: null, capabilities: ["retry_chat_announcement"] } };
  const retry = vi.spyOn(taskChatApi, "retry").mockResolvedValue({ ...task.chat_announcement!, state: "pending", revision: 5, capabilities: [] });
  const create = vi.spyOn(tasksApi, "create");
  page = await mountWorkspace(<TaskChatDelivery task={task} />);page.client.setQueryData(["tasks", task.task_id], task);
  await act(async () => button("Повторить отправку").click());await waitForPage(page);
  expect(retry).toHaveBeenCalledWith(task.task_id, { expected_revision: 4 });expect(create).not.toHaveBeenCalled();
  expect(page.client.getQueryData<Task>(["tasks", task.task_id])?.chat_announcement?.state).toBe("pending");
});

const audience = {
  token: "a".repeat(64), revision: 1, excluded_vk_ids: [902], assignment_vk_ids: [],
  members: [
    { vk_id: 901, name: "Анна Миронова", junior: true },
    { vk_id: 902, name: "Миша Лебедев", junior: false },
    { vk_id: 903, name: "Даша Климова", junior: true },
  ],
};
const pickerButton = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("[data-anchored-popover] button")].find(node => node.textContent?.includes(text))!;
function checkbox(container: ParentNode, name: string) {
  const label = [...container.querySelectorAll<HTMLLabelElement>("label")].find(item => item.textContent?.includes(name));
  const input = label?.querySelector<HTMLInputElement>("input[type=checkbox]");
  if (!input) throw Error(`Missing participant checkbox for ${name}`);
  return input;
}

it("preselects the current audience and applies changes only to this VK message", async () => {
  const create = await createPage(async () => ({ ...context, audience }));
  await change(field(page!.container, "title"), "Задача с разовым списком");
  await act(async () => toggle().click());
  const anchor = page!.container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"][aria-expanded="false"]')!;
  expect(anchor.textContent).toContain("Обычный тег");
  expect(anchor.textContent).toContain("исключены 1");
  await act(async () => anchor.click());
  await act(async () => pickerButton("Выбрать или исключить…").click());
  const panel = document.querySelector("[data-anchored-popover]")!;
  expect(checkbox(panel, "Анна Миронова").checked).toBe(true);
  expect(checkbox(panel, "Миша Лебедев").checked).toBe(false);
  await act(async () => checkbox(panel, "Анна Миронова").click());
  await act(async () => checkbox(panel, "Миша Лебедев").click());
  await act(async () => pickerButton("Применить").click());
  expect(page!.container.textContent).toContain("Список для этой задачи");
  await submit(page!.container.querySelector("form")!);await waitForPage(page!);
  expect(create.mock.calls[0][0].chat_announcement).toEqual({ enabled:true, binding_revision:7,
    audience:{mode:"selected",token:audience.token,vk_ids:[902,903]} });
  expect(audience.excluded_vk_ids).toEqual([902]);
});

it("saves exclusions against both revisions and shows the new list", async () => {
  const settings = { scope, revision:binding.revision, binding, capabilities:["manage_chat"], audience };
  vi.spyOn(taskChatApi,"settings").mockResolvedValue(settings);
  const save = vi.spyOn(taskChatApi,"saveExclusions").mockResolvedValue({
    ...settings, audience:{...audience, revision:2, excluded_vk_ids:[901,902]},
  });
  page = await mountWorkspace(<TaskChatSettings scope={scope} />);await waitForPage(page);
  const section = page.container.querySelector('[aria-label="Исключения для блока"]')!;
  expect(checkbox(section,"Миша Лебедев").checked).toBe(true);
  await act(async () => checkbox(section,"Анна Миронова").click());
  await act(async () => button("Сохранить исключения").click());await waitForPage(page);
  expect(save).toHaveBeenCalledWith(scope,{binding_revision:7,expected_revision:1,excluded_vk_ids:[902,901]});
  expect(section.querySelector('[aria-label="Сохранённые исключения"]')?.textContent).toContain("Анна Миронова");
});
