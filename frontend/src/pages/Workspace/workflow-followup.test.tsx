// @vitest-environment jsdom
import { act } from "react";
import { Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import MockAdapter from "axios-mock-adapter";
import { focusManager } from "@tanstack/react-query";
import { api } from "../../utils/api";
import { createFixtures } from "../../mocks/fixtures";
import { installMockTransport } from "../../mocks/transport";
import { mountWorkspace, settle, change, waitForPage } from "../../test/workspace";
import { BlockRequestsPage } from "./MembershipPages";
import { TaskPage } from "./TaskPages";
import { DirectoryPage } from "./DirectoryPages";
import { DashboardPage } from "./WorkspacePages";
import { SeasonBlockerLink } from "../../components/Workspace/SeasonBlockerLink";
let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let restore: (() => void) | undefined;
afterEach(async () => {
  await page?.cleanup();
  restore?.();
  vi.useRealTimers();
  focusManager.setFocused(undefined);
});

it("refreshes an empty open request list when a reviewer keeps the page open", async () => {
  vi.useFakeTimers();
  const fixture = createFixtures("chair");
  const adapter = new MockAdapter(api);
  restore = () => adapter.restore();
  adapter.onGet("/blocks").reply(200, fixture.blocks);
  const request = { ...fixture.requests[0], state: "pending_block", capabilities: ["block_review_request"],
    substitute_available_at: null };
  let available = false;
  adapter.onGet("/block-requests").reply(config => [200, {
    items: available && String(config.params).includes("state=pending_block") ? [request] : [],
    next_cursor: null,
  }]);
  page = await mountWorkspace(<BlockRequestsPage />, { session: {
    ...fixture.session, capabilities: [...fixture.session.capabilities, "view_block_requests"],
  } });
  focusManager.setFocused(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  expect(page.container.textContent).not.toContain("Одобрить вступление");
  available = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_010); });
  expect(page.container.textContent).toContain("Одобрить вступление");
});

it("recovers a deadline network error manually and refreshes changed capabilities on focus", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-18T12:00:00Z"));
  const f = createFixtures("chair");
  const request = {
    ...f.requests[0],
    substitute_available_at: new Date(Date.now() + 1000).toISOString(),
    capabilities: [] as string[],
  };
  let failed = false;
  const adapter = new MockAdapter(api);
  restore = () => adapter.restore();
  adapter.onGet("/blocks").reply(200, f.blocks);
  adapter
    .onGet("/block-requests")
    .reply(() =>
      failed
        ? [
            503,
            {
              detail: {
                code: "unavailable",
                message: "Не удалось загрузить заявки",
              },
            },
          ]
        : [200, { items: [structuredClone(request)], next_cursor: null }],
    );
  page = await mountWorkspace(<BlockRequestsPage />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
  failed = true;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(page.container.textContent).toContain("Не удалось загрузить заявки");
  failed = false;
  const refresh = Array.from(page.container.querySelectorAll("button")).find(
    (b) => b.textContent === "Обновить данные",
  )!;
  await act(async () => {
    refresh.click();
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(page.container.querySelector('[role="alert"]')).toBeNull();
  request.capabilities = ["block_review_request"];
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(page.container.textContent).toContain("Одобрить вступление");
});

it("refreshes at each stage boundary without locally granting review or spinning on an expired deadline", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-18T12:00:00Z"));
  const f = createFixtures("chair");
  const request = {
    ...f.requests[0],
    state: "pending_hr",
    substitute_available_at: new Date(Date.now() + 1000).toISOString(),
    capabilities: [] as string[],
  };
  const adapter = new MockAdapter(api);
  restore = () => adapter.restore();
  adapter
    .onGet("/block-requests")
    .reply(() => [
      200,
      { items: [structuredClone(request)], next_cursor: null },
    ]);
  adapter.onGet("/blocks").reply(200, f.blocks);
  page = await mountWorkspace(<BlockRequestsPage />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(page.container.textContent).not.toContain("Одобрить этап HR");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(990);
  });
  // The deadline rereads the open list only; the closed lists stay as loaded (PB-22).
  expect(
    adapter.history.get.filter((r) => r.url === "/block-requests" && String(r.params).includes("state=pending_hr")),
  ).toHaveLength(2);
  expect(page.container.textContent).not.toContain("Одобрить этап HR");
  request.state = "pending_block";
  request.substitute_available_at = new Date(Date.now() + 2000).toISOString();
  await act(async () => {
    await page!.client.refetchQueries({ queryKey: ["blockRequests"] });
    await vi.advanceTimersByTimeAsync(10);
  });
  request.capabilities = ["block_review_request"];
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(page.container.textContent).toContain("Одобрить вступление");
  const count = adapter.history.get.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(adapter.history.get).toHaveLength(count);
});

it.each(["accepted", "in_progress"] as const)(
  "links a %s assignment blocker to its actual task and focuses it",
  async (status) => {
    const mock = installMockTransport("chair", { delay: 0 });
    restore = mock.restore;
    const a = mock.state.tasks[0].assignments[0];
    a.status = status;mock.state.tasks[0].status="closed";mock.state.tasks[0].closed_at="2026-10-27T12:00:00Z";
    page = await mountWorkspace(
      <Routes>
        <Route
          path="/"
          element={
            <SeasonBlockerLink
              seasonId="season-1"
              blocker={{
                kind: "missing_assessment",
                owner_kind: "assignment",
                owner_id: a.assignment_id,
                title: "Не хватает оценки",
              }}
            />
          }
        />
        <Route path="/tasks/:id" element={<TaskPage />} />
      </Routes>,
    );
    await settle();
    const link = page.container.querySelector("a")!;
    expect(link.getAttribute("href")).toContain(
      `assignment_id=${a.assignment_id}`,
    );
    expect(link.getAttribute("href")).not.toContain("unresolved");
    await act(async () => link.click());
    await settle();
    const back = [...page.container.querySelectorAll("a")].find(node => node.textContent === "← К проверкам сезона");
    expect(back?.getAttribute("href")).toBe("/seasons/season-1?panel=checks");
    expect(page.container.querySelector('section[aria-label="Учёт работы и ККР"] button[aria-haspopup="dialog"]')).not.toBeNull();
  },
);

it("explains an unavailable assignment instead of opening an unrelated queue", async () => {
  const mock = installMockTransport("chair", { delay: 0 });
  restore = mock.restore;
  page = await mountWorkspace(
    <SeasonBlockerLink
      seasonId="season-1"
      blocker={{
        kind: "missing_assessment",
        owner_kind: "assignment",
        owner_id: "gone",
        title: "Нет оценки",
      }}
    />,
  );
  await settle();
  expect(page.container.textContent).toContain("Объект недоступен");
  expect(page.container.querySelector("a")).toBeNull();
});

it("combines contact category with search/block filters and shows an accurate empty state", async () => {
  const mock = installMockTransport("chair", { delay: 0 });
  restore = mock.restore;
  page = await mountWorkspace(<DirectoryPage />);
  await settle();
  await settle();
  const category = Array.from(page.container.querySelectorAll("select")).find(
    (s) => s.parentElement?.textContent?.startsWith("Категория"),
  )!;
  await change(category, "activist");
  await settle();
  expect(page.container.textContent).toContain("Подходящих контактов нет");
  await change(category, "junior");
  await settle();
  expect(page.container.textContent).toContain(
    mock.state.people[0].display_name.split(" ")[0],
  );
  await change(
    page.container.querySelector("input")!,
    "несуществующий участник",
  );
  await waitForPage(page, () => page!.container.textContent?.includes("Подходящих контактов нет") ?? false);
  expect(page.container.textContent).toContain("Подходящих контактов нет");
});

it("shows current personal events across seasons without the removed team filter", async () => {
  const mock = installMockTransport("chair", { delay: 0 });
  restore = mock.restore;
  const other = mock.state.seasons.find(
    (s) =>
      s.season_id !== mock.state.events[0].season_id && s.state !== "closed",
  )!;
  mock.state.events[0].leaders = [{ role_assignment_id: "home-current-head", user: mock.state.user, deputy_user_ids: [], revision: 1, capabilities: [] }];
  mock.state.events.push({ ...structuredClone(mock.state.events[0]), event_id: "home-other-event", title: "Личное мероприятие другого сезона", season_id: other.season_id });
  page = await mountWorkspace(<DashboardPage />);await settle();await settle();
  expect(page.container.querySelector('section[class*="myTeams"] select')).toBeNull();
  expect(page.container.querySelector(`a[href="/events/${mock.state.events[0].event_id}#subevents"]`)).not.toBeNull();
  expect(page.container.querySelector('a[href="/events/home-other-event#subevents"]')).not.toBeNull();
  for (const block of mock.state.blocks.filter(block => block.members.some(member => member.user.user_id === mock.state.session.user_id) || block.master?.user.user_id === mock.state.session.user_id || block.master?.deputy_user_ids.includes(mock.state.session.user_id))) {
    expect(page.container.querySelector(`a[href="/blocks/${block.block_id}"]`)).not.toBeNull();
  }
});
