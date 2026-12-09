// @vitest-environment jsdom
import { act } from "react";
import { Route, Routes, useParams } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { change, mountWorkspace, waitForPage } from "../../test/workspace";
import { kkrApi } from "../../utils/api/kkr.api";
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
  Object.assign(accounting, { hours: 2, evaluation: 0, workflow_status: "not_completed" });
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
  const linkQuery = () => page!.container.querySelector<HTMLAnchorElement>(`a[href="/tasks/${task.task_key}"]`);
  expect(linkQuery()?.textContent).toContain(task.title);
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
