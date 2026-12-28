// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { change, field, mountWorkspace, submit, waitForPage } from "../../test/workspace";
import { supportApi } from "../../utils/api/support.api";
import { sectionOf } from "../../components/Workspace/sections";
import { SupportPage } from "./SupportPage";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let mock: ReturnType<typeof installMockTransport> | undefined;
afterEach(async () => { await page?.cleanup(); page = undefined; mock?.restore(); mock = undefined; vi.restoreAllMocks(); });

const report = (report_id: string, state: string, task_key: string | null) => ({
  report_id, state, revision: 1, kind: "bug" as const, task_id: task_key && `task-${report_id}`, task_key,
  diagnostics_expires_at: "2026-11-30T00:00:00", title: `Обращение ${report_id}`, body: "Текст", created_at: "2026-10-20T10:00:00",
});

it("keeps /support inside the profile section, except for the support staff who work there", () => {
  expect(sectionOf("/support").label).toBe("Мой профиль");
  expect(sectionOf("/profile").label).toBe("Мой профиль");
  expect(sectionOf("/support", { supportStaff: true }).label).toBe("Рабочее пространство");
  expect(sectionOf("/profile", { supportStaff: true }).label).toBe("Мой профиль");
});

it("distinguishes withdrawn reports from pending ones in the staff list", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  vi.spyOn(supportApi, "context").mockResolvedValue({
    configured: true, revision: 1, block_id: "block-info", queue_id: "support",
    can_configure: true, can_manage_staff: true, can_triage: true, staff_user_ids: [],
  });
  vi.spyOn(supportApi, "mine").mockResolvedValue({ items: [], next_cursor: null });
  vi.spyOn(supportApi, "reports").mockResolvedValue({
    items: [
      { ...report("a", "withdrawn", null), contact: null },
      { ...report("b", "pending", null), contact: null },
    ],
    next_cursor: null,
  });
  page = await mountWorkspace(<SupportPage />);
  await waitForPage(page, () => !!page!.container.textContent?.includes("Обращение b"));
  const text = page.container.textContent ?? "";
  expect(text).toContain("Мастер выбранного блока и его заместители");
  expect(text).toContain("Обеими очередями владеет мастер IT");
  expect(text).toMatch(/Обращение a.*Отозвано.*Обращение b.*Ожидает создания тикета/s);
});

it("keeps the original idea limits when amending pending feedback", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  vi.spyOn(supportApi, "context").mockResolvedValue({
    configured: false, revision: 1, block_id: null, queue_id: null,
    can_configure: false, can_manage_staff: false, can_triage: false, staff_user_ids: [],
  });
  const title = "И".repeat(100);
  const item = { ...report("idea", "pending", null), kind: "achievement" as const, title: `[Ачивка] ${title}` };
  vi.spyOn(supportApi, "mine").mockResolvedValue({ items: [item], next_cursor: null });
  const pending = vi.spyOn(supportApi, "pending").mockResolvedValue({ ...item, revision: 2 });
  page = await mountWorkspace(<SupportPage />);
  await waitForPage(page, () => !!page!.container.querySelector('[name="title"]'));
  const name = field(page.container, "title");
  const body = field(page.container, "body");
  expect(name.value).toBe(title);
  const form = name.closest("form")!;
  await change(name, title + "!");
  await change(body, "Б".repeat(2001));
  await submit(form);
  expect(pending).not.toHaveBeenCalled();
  expect(form.textContent).toContain("Название идеи — до 100 символов");
  expect(form.textContent).toContain("Описание идеи — до 2 000 символов");
  await change(name, title);
  await change(body, "Б".repeat(2000));
  await submit(form);
  expect(pending).toHaveBeenCalledWith("idea", { expected_revision: 1, body: "Б".repeat(2000) });
});

it("shows the status and sending date of each own report", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  vi.spyOn(supportApi, "context").mockResolvedValue({ configured: false, revision: 1, block_id: null, queue_id: null, can_configure: false, can_manage_staff: false, can_triage: false, staff_user_ids: [] });
  vi.spyOn(supportApi, "mine").mockResolvedValue({ items: [report("a", "linked", "WEBSUPPORT-1"), report("b", "pending", null), report("c", "withdrawn", null), { ...report("d", "linked", "ACHIEVEMENTS-1"), kind: "achievement" }], next_cursor: null } as never);
  page = await mountWorkspace(<SupportPage />); await waitForPage(page);
  const cards = [...page.container.querySelectorAll("section")].filter(card => card.textContent?.includes("Обращение "));
  const text = page.container.textContent ?? "";
  expect(text).toContain("Передано в поддержку");
  expect(text).toContain("Ожидает тикета");
  expect(text).toContain("Отозвано");
  expect(text).toContain("Идея отправлена");
  expect(page.container.querySelector('a[href="/tasks/ACHIEVEMENTS-1"]')?.textContent).toBe("Открыть ACHIEVEMENTS-1");
  expect(page.container.querySelector('a[href="/tasks/WEBSUPPORT-1"]')).toBeTruthy();
  expect(text.match(/Отправлено \d/g)).toHaveLength(4);
  expect(cards.length).toBeGreaterThanOrEqual(3);
});
