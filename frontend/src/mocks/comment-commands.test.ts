// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { installMockTransport } from "./transport";
import { tasksApi } from "../utils/api/tasks.api";
import { filesApi } from "../utils/api/files.api";
import { taskCollaborationApi } from "../utils/api/taskCollaboration.api";
import { richText } from "../utils/api/contract";
import { wireIssues } from "../test/wireContract";
let mock: ReturnType<typeof installMockTransport> | undefined;
afterEach(() => { mock?.restore();mock = undefined; });
const BODY = "😀 План\n- [ ] Купить бумагу\n- [x] Позвонить";
const offset = (body: string, label: string) => body.indexOf(`] ${label}`) - 1;

it("the demo ticks a comment mark like the server: not an edit, guarded by the body the reader saw", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const task = mock.state.tasks[0], made = await tasksApi.comment(task.task_id, richText(BODY));
  expect(made.capabilities).toEqual(expect.arrayContaining(["edit_comment", "toggle_comment_checklist", "delete_comment"]));
  const ticked = await tasksApi.commentChecklist(made.comment_id, { expected_body: BODY, offset: offset(BODY, "Купить"), checked: true });
  expect(wireIssues("Comment", ticked)).toEqual([]);
  expect(ticked.content.body).toBe(BODY.replace("[ ] Купить", "[x] Купить"));expect(ticked.updated_at).toBeNull();
  expect(ticked.revision).toBe(made.revision + 1);
  await expect(tasksApi.editComment(made.comment_id, richText("Черновик"), made.revision))
    .rejects.toMatchObject({ status: 409, code: "revision_conflict" });
  // A repeat after a lost answer is accepted; another change since the read is not.
  await expect(tasksApi.commentChecklist(made.comment_id, { expected_body: BODY, offset: offset(BODY, "Купить"), checked: true })).resolves.toMatchObject({ content: { body: ticked.content.body } });
  await expect(tasksApi.commentChecklist(made.comment_id, { expected_body: BODY, offset: offset(BODY, "Позвонить"), checked: false })).rejects.toMatchObject({ status: 409, code: "comment_changed" });
  await expect(tasksApi.commentChecklist(made.comment_id, { expected_body: ticked.content.body, offset: 0, checked: true })).rejects.toMatchObject({ status: 403, code: "checklist_only" });
  const events = (await tasksApi.history(task.task_id)).items;
  expect(events.at(-1)).toMatchObject({ kind: "comment_checklist_toggled", description: "Отмечен пункт «Купить бумагу» в комментарии", changes: [{ field: "comment", before: BODY, after: ticked.content.body }] });
  expect(events.some(event => event.kind === "comment_edited")).toBe(false);
});

it("the demo deletes a comment without a placeholder, withdraws its files and cancels its pending mention", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const state = mock.state, task = state.tasks[0];task.created_by = state.user;
  const file = await filesApi.upload(new File(["bytes"], "comment.pdf", { type: "application/pdf" }), { owner_kind: "task", owner_id: task.task_id, purpose: "comment" });
  const outsider = state.people.find(person => person.user_id !== state.session.user_id)!;
  const made = await tasksApi.comment(task.task_id, richText("Лишний"), [outsider.user_id!], [file.file_id]);
  await expect(filesApi.content(file.file_id)).resolves.toBeInstanceOf(Blob);
  await tasksApi.deleteComment(made.comment_id);
  expect((await tasksApi.comments(task.task_id)).items.some(item => item.comment_id === made.comment_id)).toBe(false);
  await tasksApi.deleteComment(made.comment_id);// a repeat after a lost answer is no error
  await expect(tasksApi.editComment(made.comment_id, richText("Правка"), made.revision)).rejects.toMatchObject({ status: 404, code: "comment_deleted" });
  await expect(tasksApi.commentChecklist(made.comment_id, { expected_body: "Лишний", offset: 0, checked: true })).rejects.toMatchObject({ status: 404, code: "comment_deleted" });
  await expect(filesApi.content(file.file_id)).rejects.toMatchObject({ status: 404 });
  const requests = (await taskCollaborationApi.mentions(task.task_id)).items.filter(row => row.comment_id === made.comment_id);
  expect(requests).toHaveLength(1);expect(requests[0]).toMatchObject({ status: "cancelled", capabilities: [] });expect(wireIssues("TaskMentionRequest", requests[0])).toEqual([]);
  expect((await tasksApi.history(task.task_id)).items.at(-1)).toMatchObject({ kind: "comment_deleted", description: "Комментарий удалён", changes: [{ field: "comment", before: "Лишний", after: null }, { field: "comment_attachments", before: ["comment.pdf"], after: [] }] });
});

it("the demo names a ticked item as plain text and shortens it like the server", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const task = mock.state.tasks[0], long = Array(30).fill("**слово**").join(" ");
  let body = `- [ ] Позвонить **срочно** [Ивану](/contacts/12)\n- [ ] \`npm run build\` и \\*звёздочки\\* _курсивом_\n- [ ] ${long}`;
  const made = await tasksApi.comment(task.task_id, richText(body));
  for (const label of ["Позвонить", "`npm", "**слово**"]) body = (await tasksApi.commentChecklist(made.comment_id, { expected_body: body, offset: offset(body, label), checked: true })).content.body;
  const shortened = Array(30).fill("слово").join(" ").slice(0, 79).trimEnd() + "…";
  expect(shortened).toHaveLength(80);
  expect((await tasksApi.history(task.task_id)).items.filter(event => event.kind === "comment_checklist_toggled").map(event => event.description)).toEqual([
    "Отмечен пункт «Позвонить срочно Ивану» в комментарии",
    "Отмечен пункт «npm run build и *звёздочки* курсивом» в комментарии",
    `Отмечен пункт «${shortened}» в комментарии`,
  ]);
});

it("the demo records a deleted comment's files and does not return it on a repeated create", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const task = mock.state.tasks[0], key = "6f1c2f4e-8d55-4b5a-9a43-6d3c2c1b0a99";
  const file = await filesApi.upload(new File(["bytes"], "comment.pdf", { type: "application/pdf" }), { owner_kind: "task", owner_id: task.task_id, purpose: "comment" });
  const made = await tasksApi.comment(task.task_id, richText("С файлом"), [], [file.file_id], key);
  await tasksApi.deleteComment(made.comment_id);
  const deleted = (await tasksApi.history(task.task_id)).items.at(-1)!;
  expect(deleted).toMatchObject({ kind: "comment_deleted", changes: [{ field: "comment", before: "С файлом", after: null }, { field: "comment_attachments", label: "Вложения комментария", before: ["comment.pdf"], after: [] }] });
  expect(wireIssues("TaskHistoryEvent", deleted)).toEqual([]);
  await expect(tasksApi.comment(task.task_id, richText("С файлом"), [], [file.file_id], key)).rejects.toMatchObject({ status: 404, code: "comment_deleted" });
  expect((await tasksApi.comments(task.task_id)).items.some(item => item.comment_id === made.comment_id)).toBe(false);
});

it("the demo moves a pending mention to a live comment that still calls the person", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const state = mock.state, task = state.tasks[0];task.created_by = state.user;
  const outsider = state.people.find(person => person.user_id !== state.session.user_id)!;
  const call = (text: string) => tasksApi.comment(task.task_id, richText(`${text} [${outsider.display_name}](/contacts/${outsider.user_id})`), [outsider.user_id!]);
  const first = await call("Призыв"), second = await call("Ещё раз");
  const pending = async () => (await taskCollaborationApi.mentions(task.task_id)).items.filter(row => row.target?.user_id === outsider.user_id);
  expect(await pending()).toMatchObject([{ status: "pending", comment_id: first.comment_id, revision: 1 }]);
  await tasksApi.deleteComment(first.comment_id);
  expect(await pending()).toMatchObject([{ status: "pending", comment_id: second.comment_id, revision: 2, capabilities: ["approve_task_mention", "reject_task_mention"] }]);
  await tasksApi.deleteComment(second.comment_id);
  expect(await pending()).toMatchObject([{ status: "cancelled", comment_id: second.comment_id, revision: 3, capabilities: [] }]);
});

it("the demo withdraws a removed explicit mention even when another comment links the same person", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const task = mock.state.tasks[0];
  task.created_by = mock.state.user;
  const uid = mock.state.people.find(person => person.user_id !== mock!.state.session.user_id)!.user_id!;
  const text = richText(`Призыв [Гость](/contacts/${uid})`);
  const first = await tasksApi.comment(task.task_id, text, [uid]);
  await tasksApi.comment(task.task_id, text);
  const second = await tasksApi.comment(task.task_id, richText("Черновик"));
  const edited = await tasksApi.editComment(second.comment_id, text, second.revision, [uid]);
  await tasksApi.deleteComment(first.comment_id);
  const requests = async () => (await taskCollaborationApi.mentions(task.task_id)).items;
  expect(await requests()).toMatchObject([{ status: "pending", comment_id: second.comment_id }]);
  await tasksApi.editComment(second.comment_id, richText("Убрали призыв"), edited.revision);
  expect(await requests()).toMatchObject([{ status: "cancelled", revision: 3 }]);
});

it("the demo gives every reader of a task the three comment commands on any comment, as the server does", async () => {
  const all = ["edit_comment", "toggle_comment_checklist", "delete_comment"];
  // Chair and HR read task-1 but are not the seeded comment's author (owner 2026-11-08, V4/V5).
  for (const role of ["chair", "hr", "organizer"] as const) {
    mock = installMockTransport(role, { delay: 0 });
    expect((await tasksApi.get("task-1")).capabilities, role).toContain("comment_task");
    const seeded = (await tasksApi.comments("task-1")).items.find(item => item.comment_id === "comment-1")!;
    expect(seeded.capabilities, role).toEqual(all);expect(wireIssues("Comment", seeded)).toEqual([]);
    const body = seeded.content.body + "\n- [ ] Пункт";
    const edited = await tasksApi.editComment(seeded.comment_id, richText(body), seeded.revision);
    expect(edited.capabilities, role).toEqual(all);
    const ticked = await tasksApi.commentChecklist(seeded.comment_id, { expected_body: body, offset: offset(body, "Пункт"), checked: true });
    expect(ticked.capabilities, role).toEqual(all);
    mock.restore();mock = undefined;
  }
});
