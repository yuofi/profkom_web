// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { mountWorkspace, waitForPage } from "../../test/workspace";
import { historyApi, type HistoryEntry } from "../../utils/api/history.api";
import { people } from "../../mocks/fixtures";
import { ApiError } from "../../utils/api/request";
import { HistoryPanel } from "./HistoryPanel";
let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
afterEach(async () => { await page?.cleanup();page = undefined;vi.restoreAllMocks(); });
const entry = (): HistoryEntry => ({ id: "activity:edit", source_kind: "activity", source_id: "edit", target: { kind: "task", id: "task-1" }, changed_by: people[0], created_at: "2026-10-28T13:00:00Z", description: "Изменено описание", changes: [{ field: "description", label: "Описание", before: "Подготовить старую памятку", after: "Подготовить новую памятку" }], reason: null, hidden: false, hidden_by: null, hidden_at: null, revision: 1, can_hide: true });
it("shows the real actor and a literal word diff without rendering markup", async () => {
  const row = entry();row.changes[0].after = "Подготовить <img src=x onerror=alert(1)> памятку";
  vi.spyOn(historyApi, "list").mockResolvedValue({ items: [row], next_cursor: null });
  page = await mountWorkspace(<HistoryPanel kind="task" id="task-1" />);await waitForPage(page);
  expect(page.container.querySelector(`a[href="/contacts/${people[0].user_id}"]`)).not.toBeNull();
  expect(page.container.querySelector("del")?.textContent).toContain("старую");
  expect(page.container.querySelector("ins")?.textContent).toContain("<img");
  expect(page.container.querySelector('img[src="x"]')).toBeNull();
});
it("requires a deliberate hide confirmation then displays the permanent tombstone", async () => {
  let row = entry();
  vi.spyOn(historyApi, "list").mockImplementation(async () => ({ items: [row], next_cursor: null }));
  const hide = vi.spyOn(historyApi, "hide").mockImplementation(async () => { row = { ...row, hidden: true, hidden_by: people[1], hidden_at: "2026-10-28T14:00:00Z", changes: [], can_hide: false, revision: 2 };return { status: "hidden" }; });
  page = await mountWorkspace(<HistoryPanel kind="task" id="task-1" />);await waitForPage(page);
  const click = async (label: string) => { await act(async () => [...page!.container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === label)!.click());await waitForPage(page!); };
  await click("Скрыть версию");expect(hide).not.toHaveBeenCalled();
  await click("Подтвердить скрытие");expect(hide).toHaveBeenCalledTimes(1);
  expect(page.container.textContent).toContain("Версия скрыта");expect(page.container.textContent).toContain("Скрыл(а)");
  expect(page.container.textContent).not.toContain("старую памятку");expect(page.container.querySelector("del")).toBeNull();
});
it("removes all cached version text after current history access is revoked", async () => {
  const read = vi.spyOn(historyApi, "list").mockResolvedValue({ items: [entry()], next_cursor: null });
  page = await mountWorkspace(<HistoryPanel kind="task" id="task-1" />);await waitForPage(page);
  expect(page.container.textContent).toContain("старую");
  read.mockRejectedValue(new ApiError("Нет доступа", 404));
  await act(async () => { await page!.client.invalidateQueries({ queryKey: ["history", "task", "task-1"] }); });await waitForPage(page);
  expect(page.container.textContent).not.toContain("старую");expect(page.container.querySelector("del")).toBeNull();
});
it("prints recorded fractional hours and evaluations with a decimal comma", async () => {
  const row = entry();row.changes = [
    { field: "hours", label: "Часы", before: 2, after: 2.5 },
    { field: "recipients", label: "Получатели", before: null, after: [{ user: people[1], hours: 1.5, evaluation: 1.5 }] },
  ];
  vi.spyOn(historyApi, "list").mockResolvedValue({ items: [row], next_cursor: null });
  page = await mountWorkspace(<HistoryPanel kind="task" id="task-1" />);await waitForPage(page);
  const text = page.container.textContent ?? "";
  for (const shown of ["2,5", "Часы: 1,5", "Оценка: 1,5"]) expect(text).toContain(shown);
  expect(text).not.toMatch(/\d\.\d/);
});
it("reads codes, moments, checklists and criteria in words and keeps JSON for nested data only", async () => {
  const row = entry();row.changes = [
    { field: "state", label: "Состояние сезона", before: "planned", after: "open" },
    { field: "ends_at", label: "Конец", before: null, after: "2027-04-09T00:27:35.594637+00:00" },
    { field: "all_day", label: "Весь день", before: false, after: true },
    { field: "role", label: "Роль", before: null, after: "deputy_event_leader" },
    { field: "checklist", label: "Чеклист", before: ["- [ ] Забронировать зал"], after: ["- [x] Забронировать зал", "- [ ] Позвать гостей"] },
    { field: "criteria", label: "Критерии", before: null, after: { unique: false, in_person: true } },
    { field: "recipients", label: "Получатели", before: null, after: [{ user: people[1], hours: 2, completed_at: "2026-10-22T07:00:00+00:00" }] },
    { field: "links", label: "Связи", before: null, after: { nested: { deep: 1 } } },
  ];
  vi.spyOn(historyApi, "list").mockResolvedValue({ items: [row], next_cursor: null });
  page = await mountWorkspace(<HistoryPanel kind="season" id="season-1" />);await waitForPage(page);
  const text = page.container.textContent ?? "";
  for (const shown of ["Запланирован", "Открыт", "9 апр. 2027 г., 03:27", "Нет", "Да", "Заместитель главорга", "Позвать гостей", "Задача уникальная: Нет", "Требует очного присутствия: Да", "Часы: 2", "Дата выполнения: 22 окт. 2026 г., 10:00"]) expect(text.replace(/\u00a0/g, " ")).toContain(shown);
  for (const raw of ["planned", "2027-04-09T", "deputy_event_leader", "[\"", "\"unique\"", "in_person"]) expect(text).not.toContain(raw);
  expect(page.container.querySelectorAll("li li")).not.toHaveLength(0);
  expect(page.container.querySelector(`a[href="/contacts/${people[1].user_id}"]`)).not.toBeNull();
  expect([...page.container.querySelectorAll("pre")].map(node => node.textContent)).toEqual([JSON.stringify({ nested: { deep: 1 } }, null, 2)]);
});

it("renders multiline edits and season changes on the current task history screen", async () => {
  const row = entry();
  row.changes = [
    { field: "description", label: "Описание", before: "Общая строка\nСтарое условие\nКонец",
      after: "Общая строка\nНовое условие\nДобавлен пункт\nКонец" },
    { field: "season_id", label: "Сезон", before: "Весна", after: "Осень" },
  ];
  vi.spyOn(historyApi, "list").mockResolvedValue({ items: [row], next_cursor: null });
  page = await mountWorkspace(<HistoryPanel kind="task" id="task-1" />);
  await waitForPage(page);
  expect(page.container.querySelector("del")?.textContent).toBe("Старое условие");
  expect(page.container.querySelector("ins")?.textContent).toBe("Новое условие\nДобавлен пункт");
  expect(page.container.textContent).toMatch(/Сезон.*Весна.*Осень/s);
});
