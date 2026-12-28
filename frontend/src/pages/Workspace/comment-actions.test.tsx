// @vitest-environment jsdom
import { readCss } from "../../test/cssRules";
import { act } from "react";
import { Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtures, people } from "../../mocks/fixtures";
import { change, commentAction, mountWorkspace, settle, submit, waitForPage } from "../../test/workspace";
import { tasksApi } from "../../utils/api/tasks.api";
import { seasonsApi } from "../../utils/api/seasons.api";
import { historyApi } from "../../utils/api/history.api";
import { ApiError } from "../../utils/api/request";
import { richText, type Comment, type Task } from "../../utils/api/contract";
import { TrackerTaskPage } from "./TrackerTaskDetail";
import { quoteComment } from "./commentMentionDraft";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
afterEach(async () => { await page?.cleanup();page = undefined;vi.restoreAllMocks(); });
const BODY = "😀 План\n- [ ] Купить бумагу\n- [x] Позвонить";
const file = { file_id: "file-comment", name: "смета.pdf", mime_type: "application/pdf", size_bytes: 10 };
const task: Task = { ...createFixtures("chair").tasks[0], status: "in_progress", capabilities: ["read_task", "comment_task"], attachments: [], submissions: [] };
const makeComment = (extra: Partial<Comment> = {}): Comment => ({ comment_id: "comment-marks", revision: 1, attachments: [], task_id: task.task_id, author: people[1], content: richText(BODY), created_at: "2026-11-08T10:00:00Z", updated_at: null, capabilities: ["edit_comment", "toggle_comment_checklist", "delete_comment"], ...extra });
async function mount(comments: Comment[], currentTask = task) {
  vi.spyOn(seasonsApi, "list").mockResolvedValue({ items: createFixtures("chair").seasons, next_cursor: null });
  vi.spyOn(tasksApi, "get").mockResolvedValue(currentTask);
  const read = vi.spyOn(tasksApi, "comments").mockResolvedValue({ items: comments, next_cursor: null });
  vi.spyOn(historyApi, "list").mockResolvedValue({ items: [], next_cursor: null });
  page = await mountWorkspace(<Routes><Route path="/tasks/:id" element={<TrackerTaskPage />} /></Routes>, { path: `/tasks/${task.task_id}` });
  await waitForPage(page, () => !!page!.container.querySelector("article"));
  return read;
}
const article = () => page!.container.querySelector<HTMLElement>("article")!;
const boxes = () => [...article().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.trim() === text);
const replyButton = (root: ParentNode = article()) => root.querySelector<HTMLButtonElement>('header button[aria-label="Ответить"]');
const trigger = (root: ParentNode = article()) => root.querySelector<HTMLButtonElement>('header [aria-haspopup="menu"]');
const question = (root: ParentNode = article()) => root.querySelector<HTMLElement>('header [role="group"]');
const tab = (name: string) => [...page!.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(item => item.textContent === name)!;
const comment = (id: string) => page!.container.querySelector<HTMLElement>(`#task-comment-${id}`)!;
const press = (key: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });

it("a reader ticks a comment mark against the body seen, by its string offset, without an edit", async () => {
  const comment = makeComment(), saved = { ...comment, content: richText(BODY.replace("[ ] Купить", "[x] Купить")) };
  let answer!: (value: Comment) => void;
  const mark = vi.spyOn(tasksApi, "commentChecklist").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  const edit = vi.spyOn(tasksApi, "editComment");
  await mount([comment]);
  expect(boxes().map(box => [box.checked, box.disabled])).toEqual([[false, false], [true, false]]);
  await act(async () => boxes()[0].click());await settle();
  // One mark at a time in a comment: the others wait for the answer.
  expect(boxes().every(box => box.disabled)).toBe(true);expect(article().textContent).toContain("Сохраняем отметку…");
  await act(async () => answer(saved));await waitForPage(page!);
  expect(mark).toHaveBeenCalledTimes(1);
  expect(mark).toHaveBeenCalledWith(comment.comment_id, { expected_body: BODY, offset: BODY.indexOf("[ ] Купить") + 1, checked: true });
  expect(boxes().map(box => [box.checked, box.disabled])).toEqual([[true, false], [true, false]]);
  expect(edit).not.toHaveBeenCalled();expect(article().textContent).not.toContain("изменён");expect(article().textContent).not.toContain("Сохраняем отметку…");
});

it("a refused mark explains itself in Russian and rereads the comments", async () => {
  vi.spyOn(tasksApi, "commentChecklist").mockRejectedValue(new ApiError("Comment changed since it was read", 409, "comment_changed"));
  const read = await mount([makeComment()]), reads = read.mock.calls.length;
  await act(async () => boxes()[0].click());await waitForPage(page!);
  expect(article().querySelector('[role="alert"]')?.textContent).toBe("Комментарий изменился, пока вы ставили отметку. Проверьте пункт и отметьте его снова.");
  expect(read.mock.calls.length).toBeGreaterThan(reads);
});

it.each([true, false])("editing a stale comment preserves the draft and offers both versions (keep draft %s)", async keep => {
  const original = makeComment({ revision: 3, attachments: [file] });
  const saved = makeComment({ revision: 4, content: richText("Чужая правка") });
  const read = await mount([original]);
  const edit = vi.spyOn(tasksApi, "editComment")
    .mockRejectedValueOnce(new ApiError("Conflict", 409, "revision_conflict"))
    .mockResolvedValue({ ...original, revision: 5, content: richText("Мой черновик") });
  await commentAction(article(), "Редактировать");
  const input = article().querySelector("textarea")!;
  await change(input, "Мой черновик");
  await submit(input.closest("form")!);
  await waitForPage(page!, () => !!button(article(), "Обновить данные"));
  expect(edit).toHaveBeenCalledWith(original.comment_id, richText("Мой черновик"), 3, [], [file.file_id]);
  read.mockResolvedValue({ items: [saved], next_cursor: null });
  await act(async () => button(article(), "Обновить данные")!.click());
  await waitForPage(page!, () => !!article().querySelector("details"));
  expect(article().querySelector("details")!.textContent).toContain("Чужая правка");
  expect(input.value).toBe("Мой черновик");
  expect(article().querySelector('[aria-label="Файлы в черновике комментария"]')?.textContent).toContain(file.name);
  expect(button(article(), "Сохранить комментарий")!.disabled).toBe(true);
  if (keep) {
    await act(async () => button(article(), "Сохранить мой ввод с обновлённой версией")!.click());
    await submit(input.closest("form")!);
    await waitForPage(page!, () => edit.mock.calls.length === 2);
    expect(edit).toHaveBeenLastCalledWith(original.comment_id, richText("Мой черновик"), 4, [], [file.file_id]);
  } else {
    await act(async () => button(article(), "Заменить мой ввод сохранёнными значениями")!.click());
    expect(input.value).toBe("Чужая правка");
    expect(article().querySelector('[aria-label="Файлы в черновике комментария"]')).toBeNull();
    expect(edit).toHaveBeenCalledTimes(1);
  }
});

it("marks stay read-only without the capability and in the editor preview", async () => {
  await mount([makeComment({ capabilities: ["edit_comment"] })]);
  expect(boxes().every(box => box.disabled)).toBe(true);
  await commentAction(article(), "Редактировать");
  expect(button(article(), "Отменить редактирование")).toBeDefined();expect(article().querySelector('header [aria-haspopup="menu"]')).toBeNull();
  await act(async () => article().querySelector<HTMLButtonElement>('[aria-label="Предпросмотр"]')!.click());await waitForPage(page!, () => boxes().length > 0);
  expect(boxes().every(box => box.disabled)).toBe(true);
});

it("the «⋯» menu offers the comment's own commands with their icons and is keyboard operable", async () => {
  await mount([makeComment({ comment_id: "own" }), makeComment({ comment_id: "foreign", created_at: "2026-11-08T09:00:00Z", capabilities: [] })]);
  const [own, foreign] = [...page!.container.querySelectorAll("article")];
  expect(trigger(foreign)).not.toBeNull();expect(replyButton(foreign)?.title).toBe("Ответить");expect(button(foreign, "Редактировать")).toBeUndefined();
  expect(replyButton(foreign)?.querySelector('[data-icon="reply"][aria-hidden="true"]')).not.toBeNull();
  const opener = trigger(own)!;
  expect(opener.getAttribute("aria-label")).toBe("Действия с комментарием");expect(button(own, "Редактировать")).toBeUndefined();
  await act(async () => { opener.focus();opener.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });await settle();
  const menu = document.getElementById(opener.getAttribute("aria-controls")!)!, items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(items.map(item => item.textContent)).toEqual(["Ответить", "Редактировать", "Удалить"]);
  // Owner 2026-11-08, В5, variant Б: a pencil and a trash can before the words, out of the accessible name;
  // only «Удалить» takes the danger colour.
  expect(items.map(item => item.querySelector('[data-icon][aria-hidden="true"]')?.getAttribute("data-icon"))).toEqual(["reply", "edit", "delete"]);
  expect(items.map(item => /commentMenuDanger/.test(item.className))).toEqual([false, false, true]);
  expect(document.activeElement?.textContent).toBe("Ответить");
  await act(async () => menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));await settle();
  expect(document.querySelector('[role="menu"]')).toBeNull();expect(document.activeElement).toBe(opener);
});

it("both reply actions quote the author without earlier quotes and focus the existing draft", async () => {
  const code = "```text\n> Строка внутри кода\n```";
  const original = makeComment({ capabilities: [], content: richText(
    `Первая строка\n\n> Старая цитата\n>\n> > Цитата внутри цитаты\nпродолжение цитаты\n\nВторая строка\n\n${code}`,
  ) });
  await mount([original]);
  const field = () => page!.container.querySelector<HTMLTextAreaElement>('[data-markdown-editor="comment"] textarea');
  const quotedCode = code.split("\n").map(line => `> ${line}`).join("\n");
  const quote = `> **${original.author.display_name}**\n>\n> Первая строка\n>\n> Вторая строка\n>\n${quotedCode}\n\n`;
  await change(field()!, "Уже пишу ответ");
  field()!.select();
  await act(async () => replyButton()!.click());
  await waitForPage(page!, () => field()?.value.endsWith(quote) === true);
  expect(field()?.value).toBe(`Уже пишу ответ\n\n${quote}`);
  expect(article().querySelector("blockquote blockquote")?.textContent).toContain("Цитата внутри цитаты");
  expect(document.activeElement).toBe(field());
  expect(field()!.selectionStart).toBe(field()!.value.length);

  const composer = field()!.closest('[data-markdown-editor="comment"]')!;
  await act(async () => composer.querySelector<HTMLButtonElement>('[aria-label="Предпросмотр"]')!.click());
  expect(composer.querySelector("blockquote")?.textContent).toContain("Вторая строка");
  await commentAction(article(), "Ответить");
  await waitForPage(page!, () => field()?.value === `Уже пишу ответ\n\n${quote}${quote}`);
  expect(document.activeElement).toBe(field());
  await act(async () => composer.querySelector<HTMLButtonElement>('[aria-label="Отменить"]')!.click());
  expect(field()?.value).toBe(`Уже пишу ответ\n\n${quote}`);
});

it("repeated replies keep a single quote and quote-only comments fall back to their attachments", () => {
  let body = "Первое сообщение";
  for (const text of ["Первый ответ", "Второй ответ", "Третий ответ", "Четвёртый ответ"]) {
    const original = makeComment({ content: richText(body) });
    const quote = quoteComment(original);
    expect(quote).toBe(`> **${original.author.display_name}**\n>\n> ${body.split("\n\n").at(-1)}`);
    body = `${quote}\n\n${text}`;
  }
  const attachmentOnly = makeComment({ content: richText("> Чужой текст"), attachments: [file] });
  expect(quoteComment(attachmentOnly)).toBe(`> **${attachmentOnly.author.display_name}**\n>\n> Вложения: смета.pdf`);
});

it("publishes a plain quote of attached images and mentions without rebinding the source files or pinging anyone", async () => {
  const image = { ...file, file_id: "file-picture", name: "схема.png", mime_type: "image/png" };
  const person = people[2];
  const original = makeComment({ attachments: [image], mentioned_users: [person], content: richText(`Посмотрите, [${person.display_name}](/contacts/${person.user_id})\n\n![Схема](file:${image.file_id})`) });
  const save = vi.spyOn(tasksApi, "comment").mockResolvedValue(original);
  await mount([original]);
  const field = () => page!.container.querySelector<HTMLTextAreaElement>('[data-markdown-editor="comment"] textarea')!;
  await act(async () => replyButton()!.click());
  await waitForPage(page!, () => field().value.includes("Изображение: Схема"));
  const quoted = `> **${original.author.display_name}**\n>\n> Посмотрите, ${person.display_name}\n>\n> Изображение: Схема\n\n`;
  expect(field().value).toBe(quoted);
  await change(field(), quoted + "Проверил.");
  await submit(field().form!);
  await waitForPage(page!);
  expect(save).toHaveBeenCalledWith(task.task_id, richText(quoted + "Проверил."), [], [], expect.any(String));
});

it("does not offer reply to a reader without permission to comment", async () => {
  await mount([makeComment({ capabilities: [] })], { ...task, capabilities: ["read_task"] });
  expect(replyButton()).toBeNull();
  expect(trigger()).toBeNull();
});

it("deleting asks once more in the comment's header, can be withdrawn, and leaves no placeholder or comment files", async () => {
  const withFile = makeComment({ content: richText("С файлом\n- [ ] Пункт"), attachments: [file] });
  const remove = vi.spyOn(tasksApi, "deleteComment").mockResolvedValue(undefined);
  await mount([withFile]);
  await commentAction(article(), "Удалить");
  // The short question takes the place of «⋯»; the comment fades and its marks wait meanwhile.
  const asked = question()!;
  expect(document.getElementById(asked.getAttribute("aria-labelledby")!)?.textContent).toBe("Удалить комментарий?");
  expect([...asked.querySelectorAll("button")].map(item => item.textContent)).toEqual(["Удалить", "Отмена"]);
  expect(/confirmDelete/.test(button(asked, "Удалить")!.className)).toBe(true);
  expect(trigger()).toBeNull();expect(article().dataset.confirming).toBe("true");expect(article().querySelector('[role="alert"]')).toBeNull();
  expect(boxes().every(box => box.disabled)).toBe(true);
  expect(document.activeElement).toBe(button(asked, "Удалить"));
  // «Отмена» and Escape withdraw it and give the focus back to «⋯».
  await act(async () => button(asked, "Отмена")!.click());await settle();
  expect(question()).toBeNull();expect(article().dataset.confirming).toBeUndefined();expect(boxes().some(box => box.disabled)).toBe(false);
  expect(document.activeElement).toBe(trigger());
  await commentAction(article(), "Удалить");
  await press("Escape");await settle();
  expect(question()).toBeNull();expect(document.activeElement).toBe(trigger());expect(remove).not.toHaveBeenCalled();
  await commentAction(article(), "Удалить");
  await act(async () => button(question()!, "Удалить")!.click());await waitForPage(page!);
  expect(remove).toHaveBeenCalledWith(withFile.comment_id);
  expect(page!.container.querySelector("article")).toBeNull();
  expect(page!.container.textContent).toContain("Пока нет комментариев.");
  // The last comment gone, the focus stays with the discussion: on its tab.
  expect(document.activeElement).toBe(tab("Комментарии"));
  await act(async () => tab("Вложения").click());await waitForPage(page!);
  expect(page!.container.querySelector('[aria-label="Файлы из комментариев"]')?.textContent).toContain("В комментариях пока нет файлов.");
});

it("a deleted comment hands the focus to its neighbour, unless the focus has already left it", async () => {
  let answer: () => void = () => {};
  const remove = vi.spyOn(tasksApi, "deleteComment").mockResolvedValue(undefined);
  // Newest first: a, b, plain (no commands of its own), d, e.
  await mount(["e", "d", "plain", "b", "a"].map((id, index) => makeComment({ comment_id: id, created_at: `2026-11-08T0${index + 1}:00:00Z`, ...(id === "plain" ? { capabilities: [] } : {}) })));
  const confirmDeletion = async (id: string) => { await commentAction(comment(id), "Удалить");await act(async () => button(question(comment(id))!, "Удалить")!.click());await waitForPage(page!); };
  // The comment below takes the focus on its «⋯», or on itself without one.
  await confirmDeletion("a");
  expect(document.activeElement).toBe(trigger(comment("b")));
  await confirmDeletion("b");
  expect(document.activeElement).toBe(trigger(comment("plain")));expect(comment("plain").tabIndex).toBe(-1);
  // The last comment of the list hands it to the one above.
  await confirmDeletion("e");
  expect(document.activeElement).toBe(trigger(comment("d")));
  // A focus moved elsewhere while the answer was awaited stays there.
  remove.mockImplementation(() => new Promise<void>(resolve => { answer = resolve; }));
  await commentAction(comment("d"), "Удалить");
  await act(async () => button(question(comment("d"))!, "Удалить")!.click());
  await act(async () => tab("История").focus());
  await act(async () => answer());await waitForPage(page!);
  expect(page!.container.querySelector("#task-comment-d")).toBeNull();expect(document.activeElement).toBe(tab("История"));
});

it("while a deletion is sent its buttons keep the focus and a second press sends nothing", async () => {
  let answer: () => void = () => {};
  const remove = vi.spyOn(tasksApi, "deleteComment").mockImplementation(() => new Promise<void>(resolve => { answer = resolve; }));
  await mount([makeComment()]);
  await commentAction(article(), "Удалить");
  const confirm = button(question()!, "Удалить")!;
  await act(async () => confirm.click());
  expect(confirm.textContent).toBe("Удаляем…");expect(confirm.disabled).toBe(false);
  expect(confirm.getAttribute("aria-disabled")).toBe("true");expect(confirm.getAttribute("aria-busy")).toBe("true");expect(document.activeElement).toBe(confirm);
  await act(async () => { confirm.click();button(question()!, "Отмена")!.click(); });await press("Escape");
  expect(remove).toHaveBeenCalledTimes(1);expect(question()).not.toBeNull();
  await act(async () => answer());await waitForPage(page!);
  expect(page!.container.querySelector("article")).toBeNull();
});

it("a refused deletion keeps the comment and its question, says why and keeps the focus on «Удалить»", async () => {
  vi.spyOn(tasksApi, "deleteComment").mockRejectedValue(new ApiError("Forbidden", 403, "forbidden"));
  await mount([makeComment()]);
  await commentAction(article(), "Удалить");
  const confirm = button(question()!, "Удалить")!;
  await act(async () => confirm.click());await waitForPage(page!);
  expect([...article().querySelectorAll('[role="alert"]')].map(item => item.textContent)).toContain("Нет доступа к этому действию. Возможно, роль снята.");
  expect(question()).not.toBeNull();expect(document.activeElement).toBe(confirm);
  expect(confirm.textContent).toBe("Удалить");expect(confirm.getAttribute("aria-disabled")).toBeNull();
});

it("the question stands in the header instead of a framed box and wraps under the author on a short line", () => {
  const css = readCss(`${__dirname}/TrackerTaskDetail.module.css`);
  expect(css.rule(".comment > header:has(> .commentConfirm)")["flex-wrap"]).toBe("wrap");
  // Match the author chip's height to avoid a jump when the question opens.
  const confirm = css.rule(".commentConfirm");
  expect(confirm).toMatchObject({ "margin-left": "auto", "margin-block": "-1.5px" });
  expect(confirm.border).not.toBe("1px solid var(--error)");
  expect(css.rule(".commentConfirm > .confirmDelete").color).toBe("var(--error-container)");
  const dimmed = '.comment[data-confirming] > :not(header, [role="alert"])';
  expect(css.rule(dimmed).opacity).toBe("0.45");
  const danger = ".commentMenuItem.commentMenuDanger";
  expect(css.rule(danger).color).toBe("var(--error-container)");
  expect(css.rule(danger + ":is(:hover, :focus-visible)").color).toBe("var(--error-container)");
});
