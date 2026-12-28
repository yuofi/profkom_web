// @vitest-environment jsdom
import { act } from "react";
import { Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { liveLogin, liveParticipant } from "../../test/liveApi";
import { change, field, mountWorkspace, submit, waitForPage } from "../../test/workspace";
import { eventsApi } from "../../utils/api/events.api";
import { seasonsApi } from "../../utils/api/seasons.api";
import { taskQueuesApi } from "../../utils/api/taskQueues.api";
import { tasksApi } from "../../utils/api/tasks.api";
import { emptyCriteria, richText } from "../../utils/api/contract";
import { TaskQueuePage, TaskQueuesPage } from "./TaskQueuePages";
import { getProfilePage } from "../../utils/routes";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
afterEach(async () => { await page?.cleanup();page = undefined;vi.restoreAllMocks(); });

it("creates a queue from catalog metadata with its team leader as owner and assigns its key to tasks", async () => {
  const owner = await liveParticipant("queue-create-owner");
  const session = await liveLogin();
  const seasons = (await seasonsApi.list()).items;
  let season = seasons.find(item => item.state === "open");
  if (!season) {
    const planned = seasons.find(item => item.state === "planned") ?? await seasonsApi.create({ title: "Queue creation", type: "autumn_winter", starts_at: new Date(Date.now() - 86400000).toISOString(), ends_at: new Date(Date.now() + 30 * 86400000).toISOString() });
    const result = await seasonsApi.command(planned.season_id, "open", { expected_revision: planned.revision });season = "season" in result ? result.season : result;
  }
  const event = await eventsApi.create({ season_id: season.season_id, title: "Создание очередей через интерфейс", description: richText() });
  const team = await eventsApi.createSubevent(event.event_id, { title: `Команда очередей ${crypto.randomUUID()}`, description: richText() });
  const leaders = await eventsApi.leaders("subevents", team.subevent_id, [session.user_id], { expected_revision: team.revision });
  await eventsApi.organizers(team.subevent_id, [owner.user_id], { expected_revision: leaders.revision });
  const catalogScope = (await taskQueuesApi.catalog()).create_scopes?.find(scope => scope.kind === "subevent" && scope.id === team.subevent_id);
  expect(catalogScope).toMatchObject({ kind: "subevent", id: team.subevent_id, title: team.title });

  // Spy on the actual API wrapper, preserving its real HTTP request and strict server validation.
  const create = vi.spyOn(taskQueuesApi, "create");
  page = await mountWorkspace(<Routes><Route path="/tasks/queues" element={<TaskQueuesPage />} /><Route path="/tasks/:id" element={<TaskQueuePage />} /></Routes>, { path: "/tasks/queues", session });
  await waitForPage(page, () => !![...page!.container.querySelectorAll("button")].find(button => button.textContent === "Создать очередь"));
  await act(async () => [...page!.container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Создать очередь")!.click());await waitForPage(page, () => !!page!.container.querySelector("dialog form"));
  const creation = page.container.querySelector("dialog")!;
  const form = creation.querySelector("form")!;
  const scopeInput = form.querySelector<HTMLInputElement>('[data-entity-picker][data-field-name="scope"] [role="combobox"]')!;
  await act(async () => { scopeInput.focus();scopeInput.click(); });await waitForPage(page);
  const scopeValue = JSON.stringify(["subevent", team.subevent_id]);
  const options = document.getElementById(scopeInput.getAttribute("aria-controls")!)!;
  const option = [...options.querySelectorAll<HTMLElement>("[data-option-value]")].find(item => item.dataset.optionValue === scopeValue)!;
  expect(option).toBeDefined();expect(option.textContent).toContain(team.title);
  await change(field(form, "scope"), scopeValue);await waitForPage(page);expect(form.querySelector('[name="owner"]')).toBeNull();
  const name = `Очередь через UI ${crypto.randomUUID()}`;
  await change(field(form, "name"), name);await change(field(form, "key"), "1BAD");
  await submit(form);await waitForPage(page);
  expect(create).not.toHaveBeenCalled();expect(form.querySelector('[role="alert"]')?.textContent).toContain("Ключ начинается с латинской буквы");

  // Digits after the first letter are allowed and lower case is turned into capitals (owner 2026-11-08, В9).
  const key = `U${crypto.randomUUID().replace(/-/g, "").slice(0, 9).toUpperCase()}`;
  await change(field(form, "key"), key.toLowerCase());expect(field(form, "key").value).toBe(key);await submit(form);await waitForPage(page, () => page!.container.querySelector("h1")?.textContent === name && !page!.container.querySelector("dialog"));
  expect(create).toHaveBeenCalledTimes(1);
  const queue = (await taskQueuesApi.catalog()).items.find(item => item.key === key)!;expect(queue).toBeDefined();
  const saved = await taskQueuesApi.get(queue.queue_id);
  expect(saved).toMatchObject({ name, key, owner: { user_id: session.user_id }, scope: { kind: "subevent", id: team.subevent_id }, access: "granted" });
  expect(page.container.querySelector("h1")?.textContent).toBe(name);
  // The creator is the signed-in user, so the owner chip opens their own profile (PE-17).
  expect(page.container.querySelector(`a[href="${getProfilePage()}"]`)?.textContent).toContain(saved.owner!.display_name);

  const task = await tasksApi.create({ season_id: season.season_id, scope: { kind: "subevent", id: team.subevent_id }, queue_id: saved.queue_id, title: "Проверка ключа новой очереди", description: richText("Создано после формы очереди"), deadline_at: new Date(Date.now() + 86400000).toISOString(), criteria: emptyCriteria(), assignees: [{ user_id: owner.user_id, hours: 2 }] });
  expect(task.queue?.queue_id).toBe(saved.queue_id);expect(task.task_key).toBe(`${key}-1`);
  await page.cleanup();page = undefined;
  await liveLogin(owner.email);
  const otherReader = await taskQueuesApi.get(saved.queue_id);expect(otherReader.owner?.user_id).toBe(session.user_id);expect(otherReader.capabilities).not.toContain("manage_queue");await liveLogin();const owned = await taskQueuesApi.get(saved.queue_id);expect(owned.capabilities).toContain("manage_queue");expect(owned.capabilities).toContain("view_queue_requests");
});
