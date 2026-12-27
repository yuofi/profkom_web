// @vitest-environment jsdom
import { act } from "react";
import { Route, Routes, useParams } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { change, mountWorkspace, waitForPage } from "../../test/workspace";
import { kkrApi } from "../../utils/api/kkr.api";
import { membershipApi } from "../../utils/api/membership.api";
import { seasonsApi } from "../../utils/api/seasons.api";
import { BlockKkrPage } from "./BlockKkrPage";
import { BlockPage } from "./MembershipPages";

let mock: ReturnType<typeof installMockTransport> | undefined;
let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
afterEach(async () => { await page?.cleanup();page = undefined;mock?.restore();mock = undefined;vi.restoreAllMocks(); });

function TaskDestination() {
  const { id } = useParams();
  return <h1>Карточка задачи {id}</h1>;
}

const routes = <Routes>
  <Route path="/blocks/:id" element={<BlockPage />} />
  <Route path="/blocks/:id/kkr" element={<BlockKkrPage />} />
  <Route path="/tasks/:id" element={<TaskDestination />} />
</Routes>;
const label = (name: string) => [...page!.container.querySelectorAll('a')].find(link => link.textContent?.trim() === name)!;
const open = async (target: HTMLAnchorElement) => { await act(async () => target.click()); await waitForPage(page!); };

it("keeps an external contributor's hours and task details when the API credits volunteering", async () => {
  mock = installMockTransport("leader", { delay: 0 });
  const { blocks, people, seasons, tasks } = mock.state;
  const guest = people[2];
  const task = tasks[0];
  vi.spyOn(kkrApi, "block").mockResolvedValue({
    block_id: blocks[0].block_id,
    season_id: seasons.find(season => season.is_current)!.season_id,
    people: [{
      user: guest, category: null, task_count: 1, hours: 0.25,
      task_score: 0, volunteer_score: 0.6, master_bonus_score: 0, deputy_bonus_score: 0, total_score: 0.6,
    }],
    tasks: [{
      task_id: task.task_id, task_key: task.task_key ?? null, title: task.title,
      description: "", scope_kind: "block", can_edit: false, terms: null,
      assignments: [{ assignee: guest, hours: 0.25, evaluation: 1, effective_completed_at: null, score: 0.6 }],
      total_score: 0.6,
    }],
  });
  page = await mountWorkspace(routes, { path: `/blocks/${blocks[0].block_id}/kkr`, role: "leader" });
  const peopleRow = () => page!.container.querySelector('table[aria-label="ККР по людям"] tbody tr');
  await waitForPage(page, () => !!peopleRow());
  const row = peopleRow()!;
  expect(row.querySelector("th")?.textContent).toContain(guest.display_name);
  expect(row.querySelector('td[data-label="Задачи"]')?.textContent).toBe("1");
  expect(row.querySelector('td[data-label="Часы по задачам"]')?.textContent).toBe("0,25");
  expect(row.querySelector('td[data-label="За задачи"]')?.textContent).toBe("0");
  expect(row.querySelector('td[data-label="За волонтёрство"]')?.textContent).toBe("0,6");
  expect(row.querySelector('td[data-label="Итого ККР"]')?.textContent).toBe("0,6");
  await open(label("По задачам"));
  const details = page.container.querySelector("table tbody tr")!;
  expect(details.textContent).toContain(guest.display_name);
  expect(details.querySelector('td[data-label="Часы"]')?.textContent).toBe("0,25");
  expect(details.querySelector('td[data-label="ККР"]')?.textContent).toBe("0,6");
});

it("credits only external task scores as volunteering alongside manual volunteer work in the demo", async () => {
  mock = installMockTransport("leader", { delay: 0 });
  const { state } = mock;
  const [junior, master, guest, deputy, member] = state.people;
  const block = state.blocks[0];
  block.master!.deputy_user_ids = [deputy.user_id!];
  block.hr = guest;
  const task = state.tasks[0];
  const seasonId = state.seasons.find(season => season.is_current)!.season_id;
  task.status = "closed";
  task.scope = { kind: "block", id: block.block_id };
  task.season_id = seasonId;
  task.assignments = state.people.map(assignee => ({
    ...task.assignments[0], assignment_id: `assignment-${assignee.user_id}`, assignee,
  }));
  state.assessments = task.assignments.map(({ assignment_id }) => ({
    ...state.assessments[0], assignment_id, hours: 0.25, evaluation: 1, workflow_status: "accepted",
  }));
  await seasonsApi.createMerit({
    season_id: seasonId, source_kind: "block_volunteer", scope: task.scope,
    title: "Отдельная помощь", description: task.description,
    assigned_at: state.inputs.assigned_at, deadline_at: task.deadline_at!, criteria: state.inputs.criteria,
    recipients: [{ user_id: guest.user_id!, hours: 1, evaluation: 1, completed_at: null }],
  });
  const summary = await kkrApi.block(block.block_id, seasonId);
  const row = (id: number | null) => summary.people.find(entry => entry.user.user_id === id);
  for (const user of [junior, member, master, deputy]) {
    expect(row(user.user_id)).toMatchObject({ task_score: 0.25, volunteer_score: 0 });
  }
  expect(row(guest.user_id)).toMatchObject({
    task_count: 1, hours: 0.25, task_score: 0, volunteer_score: 1.25, total_score: 1.25,
  });
  const details = summary.tasks.find(entry => entry.task_id === task.task_id)!;
  expect(details.assignments).toContainEqual(expect.objectContaining({ assignee: guest, hours: 0.25, score: 0.25 }));
  expect(details.total_score).toBe(1.25);
});

it("shows activists without scores alongside recorded work and keeps the tasks view filtered", async () => {
  mock = installMockTransport("leader", { delay: 0 });
  const { state } = mock;
  const season = state.seasons.find(item => item.is_current)!;
  const another = state.seasons.find(item => item.season_id !== season.season_id)!;
  const task = state.tasks[0];
  const assignment = task.assignments[0];
  const accounting = state.assessments.find(item => item.assignment_id === assignment.assignment_id)!;
  const block = state.blocks[0];
  const master = block.master!.user;
  const inactive = state.people.find(person => person.user_id !== assignment.assignee.user_id && person.user_id !== master.user_id)!;
  block.members = block.members.filter(member => member.user.user_id !== inactive.user_id);
  block.members.push({ ...block.members[0], user: inactive, block_category: "member" });
  Object.assign(task, { title: "Проверить структуру отчёта", scope: { kind: "block", id: state.blocks[0].block_id }, season_id: season.season_id, status: "closed" });
  Object.assign(task, {
    description: { format: "markdown", body: "Проверить заявки. ".repeat(20) + "Сверить список." },
    starts_at: "2026-12-01T22:30:00Z", deadline_at: null, closed_at: "2026-12-06T09:00:00Z",
  });
  state.inputs.criteria = { unique: true, creative: false, fixed_time: true, in_person: false, external_communication: false };
  Object.assign(accounting, { hours: 2, evaluation: 0, workflow_status: "not_completed", effective_completed_at: "2026-12-05T10:00:00Z" });
  state.tasks.push({ ...task, task_id: "unenvaluated-task", task_key: "TASK-111", title: "Ожидает учёта", assignments: [{ ...assignment, assignment_id: "unfilled-assignment" }] });
  state.assessments.push({ ...accounting, assignment_id: "unfilled-assignment", evaluation: null, workflow_status: "assigned" });
  const load = vi.spyOn(kkrApi, "block");
  page = await mountWorkspace(routes, { path: `/blocks/${state.blocks[0].block_id}`, role: "leader" });
  await waitForPage(page, () => !!label("ККР блока"));
  expect(label("Задачи блока").nextElementSibling).toBe(label("ККР блока"));
  await open(label("ККР блока"));
  expect(page.container.querySelector("select")?.value).toBe(season.season_id);
  expect(load).toHaveBeenLastCalledWith(state.blocks[0].block_id, season.season_id);
  const personRow = (name: string) => [...page!.container.querySelectorAll('table[aria-label="ККР по людям"] tbody tr')]
    .find(row => row.querySelector("th")?.textContent?.includes(name))!;
  const row = personRow(assignment.assignee.display_name);
  expect([...row.querySelectorAll("td")].map(cell => cell.textContent)).toEqual(["1", "2", "0", "0", "0", "0"]);
  expect([...personRow(inactive.display_name).querySelectorAll("td")].map(cell => cell.textContent))
    .toEqual(["0", "0", "0", "0", "0", "0"]);
  const masterRow = personRow(master.display_name);
  expect(masterRow.querySelector("th small")?.textContent).toBe("Мастер");
  expect(masterRow.querySelector('td[data-label="Бонус мастера"]')?.textContent).toBe("2,5");
  expect(masterRow.querySelector('td[data-label="Итого ККР"]')?.textContent).toBe("2,5");
  await open(label("По задачам"));
  expect(page.container.textContent).toContain(task.title);
  expect(page.container.textContent).not.toContain("Ожидает учёта");
  const dates = page.container.querySelector('[aria-label="Даты по Москве"]')!.textContent!.replace(/\s/g, " ");
  expect(dates).toContain("2 дек. 2026");
  expect(dates).toContain("Без срока");
  expect(dates).toContain("6 дек. 2026");
  expect(page.container.querySelector('td[data-label="Дата для ККР"]')!.textContent!.replace(/\s/g, " ")).toContain("5 дек. 2026");
  const factors = page.container.querySelector('[aria-label="Коэффициенты ККР"]')!.textContent;
  expect(factors).toContain("Задача уникальная ×1,2");
  expect(factors).toContain("Выполняется в определённое время ×1,1");
  expect(factors).not.toContain("творческого");
  expect(page.container.textContent).not.toContain("Сверить список.");
  const more = page.container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
  await act(async () => more.click());
  expect(page.container.textContent).toContain("Сверить список.");
  await act(async () => more.click());
  expect(page.container.textContent).not.toContain("Сверить список.");
  const linkQuery = () => page!.container.querySelector<HTMLAnchorElement>(`a[href="/tasks/${task.task_key}"]`);
  expect(linkQuery()?.textContent).toContain(task.title);
  const edit = [...page.container.querySelectorAll("button")].find(button => button.textContent === "Изменить ККР")!;
  await act(async () => edit.click());
  await waitForPage(page, () => !!page!.container.querySelector("dialog")?.textContent?.includes("Сохранить ККР"));
  const close = [...page.container.querySelectorAll<HTMLButtonElement>("dialog button")].find(button => button.textContent === "Закрыть")!;
  await act(async () => close.click());
  expect(page.container.querySelector("dialog")).toBeNull();
  const select = page.container.querySelector<HTMLSelectElement>("select")!;
  await change(select, another.season_id);
  await waitForPage(page);
  expect(load).toHaveBeenLastCalledWith(state.blocks[0].block_id, another.season_id);
  expect(label("По задачам").getAttribute("aria-current")).toBe("page");
  expect(page.container.textContent).toContain("пока нет задач с заполненным ККР");
  await change(select, season.season_id);
  await waitForPage(page, () => !!linkQuery());
  await open(linkQuery()!);
  expect(page.container.querySelector("h1")?.textContent).toBe(`Карточка задачи ${task.task_key}`);
});

it("keeps the summary private on a direct link for a block member", async () => {
  mock = installMockTransport("organizer", { delay: 0 });
  const load = vi.spyOn(kkrApi, "block");
  page = await mountWorkspace(routes, { path: "/blocks/block-info/kkr", role: "organizer" });
  await waitForPage(page, () => page!.container.textContent?.includes("доступен мастеру") ?? false);
  expect(load).not.toHaveBeenCalled();
  expect(page.container.querySelector("table")).toBeNull();
});

it("opens both KKR tabs for the designated HR and keeps other blocks private", async () => {
  mock = installMockTransport("organizer", { delay: 0 });
  const { state } = mock;
  const [block] = state.blocks;
  const curator = state.people.find(person => person.user_id === state.session.user_id)!;
  const otherCurator = state.people.find(person => person.user_id !== curator.user_id)!;
  block.hr = curator;
  block.members = block.members.filter(member => member.user.user_id !== curator.user_id);
  const foreign = { ...block, block_id: "block-foreign", name: "Чужой блок", hr: otherCurator };
  state.blocks.push(foreign);
  const season = state.seasons.find(item => item.is_current)!;
  const [task] = state.tasks;
  Object.assign(task, { title: "Задача блока с ККР", scope: { kind: "block", id: block.block_id },
    season_id: season.season_id, status: "closed" });
  const accounting = state.assessments.find(item => item.assignment_id === task.assignments[0].assignment_id)!;
  Object.assign(accounting, { hours: 2, evaluation: 1, workflow_status: "accepted" });
  const catalogue = await membershipApi.blocks();
  expect(catalogue.filter(item => item.capabilities.includes("view_block_kkr")).map(item => item.block_id))
    .toEqual([block.block_id]);
  const load = vi.spyOn(kkrApi, "block");
  page = await mountWorkspace(routes, { path: `/blocks/${block.block_id}`, role: "organizer" });
  await waitForPage(page, () => !!label("ККР блока"));
  expect(label("Задачи блока").nextElementSibling).toBe(label("ККР блока"));
  await open(label("ККР блока"));
  expect(label("По людям").getAttribute("aria-current")).toBe("page");
  expect(page.container.querySelector('table[aria-label="ККР по людям"]')).not.toBeNull();
  await open(label("По задачам"));
  expect(label("По задачам").getAttribute("aria-current")).toBe("page");
  expect(page.container.textContent).toContain(task.title);
  expect(load).toHaveBeenLastCalledWith(block.block_id, season.season_id);

  await page.cleanup();
  load.mockClear();
  page = await mountWorkspace(routes, { path: `/blocks/${foreign.block_id}/kkr`, role: "organizer" });
  await waitForPage(page, () => page!.container.textContent?.includes("ККР блока доступен мастеру") ?? false);
  expect(label("По людям")).toBeUndefined();
  expect(label("По задачам")).toBeUndefined();
  expect(load).not.toHaveBeenCalled();
  await expect(kkrApi.block(foreign.block_id, season.season_id)).rejects.toMatchObject({ status: 403 });
});
