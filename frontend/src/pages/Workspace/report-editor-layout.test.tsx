// @vitest-environment jsdom
import { act } from "react";
import { Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { change, field, mountWorkspace, submit, waitForPage } from "../../test/workspace";
import { richText } from "../../utils/api/contract";
import { reportsApi } from "../../utils/api/reports.api";
import { ReportPage, ReportsPage } from "./ReportPages";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let mock: ReturnType<typeof installMockTransport> | undefined;
afterEach(async () => { await page?.cleanup(); page = undefined; mock?.restore(); mock = undefined; vi.restoreAllMocks(); });

it("edits a report draft as title, Markdown text and attachments in one form with one row of actions (EV-15)", async () => {
  mock = installMockTransport("chair", { delay: 0 });const report = mock.state.reports[0];
  page = await mountWorkspace(<Routes><Route path="/reports/:id" element={<ReportPage />} /></Routes>, { path: `/reports/${report.report_id}` });
  await waitForPage(page, () => !!page!.container.querySelector('[name="body"]'));
  const form = field(page.container, "body").closest("form")!;
  // Reading order: title, text with its formatting toolbar, then attachments behind the site's button.
  const order = [field(form, "title"), field(form, "body"), form.querySelector('input[type="file"]')!];
  expect(order.every((node, index) => !index || order[index - 1].compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  expect(form.querySelector('[role="toolbar"][aria-label="Форматирование Markdown"]')).not.toBeNull();
  expect(form.querySelector('input[type="file"]')!.closest("label")?.textContent).toContain("Прикрепить файлы");
  // Save and the preview toggle share one row; publishing stays its own form.
  const save = form.querySelector<HTMLButtonElement>('button[type="submit"]')!, toggle = [...form.querySelectorAll("button")].find(button => button.textContent === "Предпросмотр сохранённого черновика")!;
  expect(save.parentElement).toBe(toggle.parentElement);
  expect(save.parentElement!.className).toContain("row");
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  const publish = [...page.container.querySelectorAll("button")].find(button => button.textContent === "Опубликовать сохранённый отчёт");
  expect(publish?.closest("form")).toBeTruthy();
  expect(publish!.closest("form")).not.toBe(form);
  // The Markdown text is a form value: it is saved with the draft's revision.
  const update = vi.spyOn(reportsApi, "update"), revision = report.revision;
  await change(field(form, "body"), "Новый **текст**");await submit(form);
  expect(update).toHaveBeenCalledWith(report.report_id, expect.objectContaining({ expected_revision: revision, content: richText("Новый **текст**") }));
});

const button = (label: string) =>
  [...page!.container.querySelectorAll("button")].find((item) => item.textContent === label)!;

const publication = () => button("Опубликовать сохранённый отчёт");

it("creates a named blank draft, previews and publishes its saved file without text", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const owner = mock.state.subevents[0].subevent_id;
  const create = vi.spyOn(reportsApi, "create");
  const publish = vi.spyOn(reportsApi, "publish");
  page = await mountWorkspace(
    <Routes>
      <Route path="/reports" element={<ReportsPage />} />
      <Route path="/reports/:id" element={<ReportPage />} />
    </Routes>,
    { path: `/reports?owner_kind=subevent&owner_id=${owner}` },
  );
  await waitForPage(page);
  const form = button("Создать черновик").closest("form")!;
  expect(field(form, "body").value).toBe("");
  const template = button("Вставить шаблон отчёта");
  await act(async () => template.click());
  expect(field(form, "body").value).toContain("## Что сделали");
  expect(document.activeElement).toBe(field(form, "body"));
  expect(template.disabled).toBe(true);
  await change(field(form, "body"), "");
  await submit(form);
  expect(create).not.toHaveBeenCalled();
  await change(field(form, "title"), "Только файл");
  await submit(form);
  await waitForPage(page, () => !!page!.container.querySelector('input[type="file"]'));
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ content: richText(), file_ids: [] }));
  const report = mock.state.reports.at(-1)!;
  const editor = button("Сохранить черновик").closest("form")!;
  expect(publication().disabled).toBe(true);
  expect(page.container.textContent).toContain("Для публикации добавьте текст или прикрепите файл");
  const file = new File(["%PDF-1.4\nReport"], "report.pdf", { type: "application/pdf" });
  const input = editor.querySelector<HTMLInputElement>('input[type="file"]')!;
  await act(async () => {
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await waitForPage(page, () => !!editor.textContent?.includes(file.name));
  // An uploaded file does not belong to the saved report until the draft is saved.
  await submit(publication().closest("form")!);
  expect(publish).not.toHaveBeenCalled();
  await submit(editor);
  await waitForPage(page);
  expect(publication().disabled).toBe(false);
  await act(async () => button("Предпросмотр сохранённого черновика").click());
  expect(page.container.querySelector('[aria-label="Скачать report.pdf"]')).not.toBeNull();
  const revision = report.revision;
  await submit(publication().closest("form")!);
  await waitForPage(page);
  expect(publish).toHaveBeenCalledWith(report.report_id, { expected_revision: revision });
  expect(report.content.body).toBe("");
  expect(report.files.map((item) => item.name)).toEqual([file.name]);

  await act(async () => button("Убрать").click());
  await submit(editor);
  await waitForPage(page);
  expect(report.draft_files).toEqual([]);
  expect(report.files).toHaveLength(1);
  expect(publication().disabled).toBe(true);
  await submit(publication().closest("form")!);
  expect(publish).toHaveBeenCalledTimes(1);
});

it("uses the saved draft even before the reread, never the older published text", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const report = mock.state.reports[0];
  page = await mountWorkspace(
    <Routes><Route path="/reports/:id" element={<ReportPage />} /></Routes>,
    { path: `/reports/${report.report_id}` },
  );
  await waitForPage(page, () => !!page!.container.querySelector('[name="body"]'));
  const editor = button("Сохранить черновик").closest("form")!;
  const get = reportsApi.get;
  let release!: () => void;
  vi.spyOn(reportsApi, "get").mockImplementationOnce(async (id) => {
    await new Promise<void>((done) => { release = done; });
    return get(id);
  });
  await change(field(editor, "body"), "  \n ");
  await submit(editor);
  expect(report.content.body).not.toBe("");
  expect(report.draft_content?.body).toBe("");
  expect(publication().disabled).toBe(true);
  await act(async () => release());
  await waitForPage(page);
  await change(field(editor, "body"), "Только текст");
  expect(publication().disabled).toBe(true);
  await submit(editor);
  await waitForPage(page);
  expect(publication().disabled).toBe(false);
  await submit(publication().closest("form")!);
  await waitForPage(page);
  expect(report.content.body).toBe("Только текст");
  expect(report.files).toEqual([]);
});
