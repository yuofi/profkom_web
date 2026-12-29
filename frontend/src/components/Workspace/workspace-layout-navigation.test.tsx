// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Route, Routes } from "react-router-dom";
import { installMockTransport } from "../../mocks/transport";
import { mountWorkspace, settle } from "../../test/workspace";
import * as prefetch from "../../utils/routePrefetch";
import { WorkspaceLayout } from "./WorkspaceLayout";
import { SectionHomeLink } from "./SectionHomeLink";
import { supportApi } from "../../utils/api/support.api";
import { UserContext } from "../../utils/me";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let mock: ReturnType<typeof installMockTransport> | undefined;
afterEach(async () => { await page?.cleanup(); page = undefined; mock?.restore(); mock = undefined; vi.restoreAllMocks(); });

it("the collapsible mobile menu has a profile entry and closes after opening it", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  page = await mountWorkspace(<Routes><Route element={<WorkspaceLayout />}>
    <Route path="/" element={<p>Главная страница</p>} />
    <Route path="/profile" element={<p>Профиль открыт</p>} />
  </Route></Routes>);
  await settle();
  const mobile = page.container.querySelector("aside details")!;
  await act(async () => { mobile.setAttribute("open", ""); });
  const links = mobile.querySelectorAll<HTMLAnchorElement>('a[href="/profile"]');
  expect(links).toHaveLength(1);
  expect(links[0].getAttribute("aria-label")).toBe("Мой профиль");
  await act(async () => links[0].click());
  expect(page.container.textContent).toContain("Профиль открыт");
  expect(mobile.hasAttribute("open")).toBe(false);
});


it("both desktop and mobile navigation name the task section Трекер", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  page = await mountWorkspace(<Routes><Route element={<WorkspaceLayout />}><Route path="/tasks/queues" element={<h1>Очереди</h1>} /></Route></Routes>, { path: "/tasks/queues" });
  await settle();
  const links = page.container.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Основная навигация"] a[href="/tasks"]');
  expect(links).toHaveLength(2);
  for (const link of links) { expect(link.textContent).toContain("Трекер");expect(link.textContent).not.toContain("Задачи");expect(link.getAttribute("aria-current")).toBe("true"); }
  expect(page.container.querySelector("h1")?.textContent).toBe("Очереди");
});

it.each([[true, "Рабочее пространство"], [false, "Мой профиль"]])("/support of support staff %s belongs to «%s»", async (staff, label) => {
  mock = installMockTransport("chair", { delay: 0 });
  vi.spyOn(supportApi, "context").mockResolvedValue({ configured: true, revision: 1, block_id: null, queue_id: null, can_configure: false, can_manage_staff: false, can_triage: staff, staff_user_ids: [] });
  page = await mountWorkspace(<Routes><Route element={<WorkspaceLayout />}><Route path="/support" element={<SectionHomeLink />} /></Route></Routes>, { path: "/support" });
  await settle();
  expect(page.container.querySelector("main a")?.textContent).toBe(`Профком ВМК · ${label}`);
  const home = page.container.querySelector('nav[aria-label="Основная навигация"] a[href="/"]')!;
  expect(home.getAttribute("aria-current")).toBe(staff ? "true" : null);
});
it("the menu names the user surname first, like the rest of the site (PE-26)", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const { surname, name } = mock.state.profile;
  page = await mountWorkspace(<UserContext.Provider value={mock.state.profile}><Routes><Route element={<WorkspaceLayout />}><Route path="/" element={<p>Главная страница</p>} /></Route></Routes></UserContext.Provider>);
  await settle(); await settle();
  expect(page.container.querySelector('aside > div[class*="profile"] a')?.textContent).toBe(`${surname} ${name}`);
});

it("waits for a visible tab and cancels queued imports on hide and unmount", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const load = vi.spyOn(prefetch, "preloadRouteCode").mockImplementation(() => {});
  const idle = vi.fn(() => 42);
  const cancel = vi.fn();
  vi.stubGlobal("requestIdleCallback", idle);
  vi.stubGlobal("cancelIdleCallback", cancel);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const visibility = (value: boolean) => {
    hidden.mockReturnValue(!value);
    document.dispatchEvent(new Event("visibilitychange"));
  };
  try {
    page = await mountWorkspace(<WorkspaceLayout><p>Раздел</p></WorkspaceLayout>);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(idle).not.toHaveBeenCalled();
    visibility(true);
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(idle).toHaveBeenCalledTimes(1);
    visibility(false);
    expect(cancel).toHaveBeenCalledWith(42);
    visibility(true);
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(idle).toHaveBeenCalledTimes(2);
    await page.cleanup();
    page = undefined;
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(load).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
