// @vitest-environment jsdom
import { act } from "react";
import { QueryClient } from "@tanstack/react-query";
import { Route, Routes } from "react-router-dom";
import { HelmetProvider } from "react-helmet-async";
import MockAdapter from "axios-mock-adapter";
import axios from "axios";
import Cookies from "js-cookie";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../utils/api";
import { UserProvider } from "../../utils/ctx";
import { createFixtures } from "../../mocks/fixtures";
import { mountWorkspace, settle, change, field, submit, waitForPage } from "../../test/workspace";
import { GreetingPage } from "../Greeting/Greeting";
import { ProtectedRoute } from "../Wrappers/wrappers";
import { AccountStatePage } from "./SessionPages";
import { useSession } from "../../utils/session";
import { leaveAuthNotice, peekAuthNotice } from "../../utils/authSession";

vi.mock("../../components/VKAuth/authButton", () => ({
  VKAuthButton: ({ onSuccess, onError }: { onSuccess: (data: { access_token: string }) => Promise<void>; onError: () => void }) => <>
    <button type="button" onClick={() => void onSuccess({ access_token: "synthetic-vk-token" })}>VK test</button>
    <button type="button" onClick={onError}>VK error</button>
  </>,
}));

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let adapter: MockAdapter | undefined;
afterEach(async () => { await page?.cleanup(); page = undefined; adapter?.restore(); Cookies.remove("access_token"); sessionStorage.clear(); vi.restoreAllMocks(); });

it("an anonymous session check on return from VK cannot cancel the pending successful login", async () => {
  const fixture = createFixtures("organizer");
  adapter = new MockAdapter(api);
  const refresh = new MockAdapter(axios);
  let finishLogin: (() => void) | undefined;
  let authenticated = false;
  adapter.onPost('/auth/browser/vk').reply(() => new Promise(resolve => {
    finishLogin = () => { authenticated = true; resolve([204]); };
  }));
  adapter.onGet('/session').reply(() => authenticated ? [200, fixture.session] : [401, {detail:'Not authenticated'}]);
  adapter.onGet('/profile/me').reply(200, fixture.profile);
  refresh.onPost(/\/auth\/refresh$/).reply(401, {detail:'No refresh token'});
  const client = new QueryClient({defaultOptions:{queries:{staleTime:Infinity,retry:false}}});
  client.setQueryData(['session'], null);
  try {
    page = await mountWorkspace(<HelmetProvider><UserProvider><Routes>
      <Route path="/auth" element={<GreetingPage />} />
      <Route element={<ProtectedRoute />}><Route path="/" element={<p>ACTIVE_WORKSPACE</p>} /></Route>
    </Routes></UserProvider></HelmetProvider>, {path:'/auth',client});
    await act(async () => [...page!.container.querySelectorAll('button')].find(b=>b.textContent==='VK test')!.click());
    await vi.waitFor(() => expect(finishLogin).toBeTypeOf('function'));
    // Window focus/poll while VK verification is still in flight: the browser is anonymous.
    await act(async () => { await client.invalidateQueries({queryKey:['session']}); });
    await act(async () => finishLogin!());
    await waitForPage(page);
    expect(page.container.textContent).toContain('ACTIVE_WORKSPACE');
    expect(page.container.textContent).not.toContain('Сессия изменилась');
    expect(Cookies.get('access_token')).toBeUndefined();
    expect(adapter.history.post.filter(request=>request.url==='/auth/browser/vk')).toHaveLength(1);
  } finally { refresh.restore(); }
});

it.each(["pending", "rejected", "active"] as const)("A03: password and VK login use session-first for %s", async (state) => {
  for (const channel of ["password", "vk"]) {
    const f = createFixtures(state === "active" ? "organizer" : "pending");
    if (state === "rejected") { f.session.registration_status = "rejected"; f.registration.status = "rejected"; }
    adapter = new MockAdapter(api);
    const calls: string[] = [];
    adapter.onAny().reply((config) => {
      calls.push(config.url!);
      if (config.url === "/auth/browser/login" || config.url === "/auth/browser/vk") return [204];
      if (config.url === "/session") return [200, f.session];
      if (config.url === "/profile/me") return state === "active" ? [200, f.profile] : [403, { detail: "Ожидайте одобрения" }];
      if (config.url === "/registrations/me") return [200, f.registration];
      return [404, {}];
    });
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    client.setQueryData(["session"], createFixtures("pending").session);
    client.setQueryData(["old-account-secret"], "private");
    page = await mountWorkspace(<HelmetProvider><UserProvider><Routes>
      <Route path="/auth" element={<GreetingPage />} />
      <Route element={<ProtectedRoute />}><Route path="/" element={<p>ACTIVE_WORKSPACE</p>} /></Route>
    </Routes></UserProvider></HelmetProvider>, { path: "/auth", client });
    if (channel === "password") {
      await act(async () => page!.container.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
      await change(field(page.container, "email"), "student@example.org");
      await change(field(page.container, "password"), "synthetic-password");
      await submit(page.container.querySelector("form")!);
    } else {
      await act(async () => Array.from(page!.container.querySelectorAll("button")).find((b) => b.textContent === "VK test")!.click());
    }
    await settle(); await settle();
    expect(calls[0]).toBe(channel === "password" ? "/auth/browser/login" : "/auth/browser/vk");
    expect(calls[1]).toBe("/session");
    expect(client.getQueryData(["old-account-secret"])).toBeUndefined();
    if (state === "active") {
      expect(calls).toContain("/profile/me");
      expect(page.container.textContent).toContain("ACTIVE_WORKSPACE");
    } else {
      expect(calls).not.toContain("/profile/me");
      // The own application and the own VK link (stage 2) are all a pending account reads.
      expect(calls.every((url) => ["/auth/browser/login", "/auth/browser/vk", "/session", "/registrations/me", "/bot-link/me"].includes(url))).toBe(true);
      expect(page.container.textContent).toContain(state === "rejected" ? "Нужно уточнить сведения" : "Давайте знакомиться");
    }
    await page.cleanup(); page = undefined; adapter.restore();
  }
});

it("shows the password retry delay and keeps OneTap available", async () => {
  adapter = new MockAdapter(api);
  adapter.onPost("/auth/browser/login").reply(429, { detail: "retry later" }, { "Retry-After": "82" });
  page = await mountWorkspace(<HelmetProvider><GreetingPage /></HelmetProvider>, { session: null });
  const toggle = () => page!.container.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
  await act(async () => toggle());
  await change(field(page.container, "email"), "student@example.org");
  await change(field(page.container, "password"), "synthetic-password");
  await submit(page.container.querySelector("form")!);
  expect(page.container.querySelector('[role="alert"]')?.textContent).toContain("через 2 мин");
  expect(adapter.history.post).toHaveLength(1);
  await act(async () => toggle());
  expect(page.container.textContent).toContain("VK test");
  expect(page.container.querySelector('[role="alert"]')).toBeNull();
});

it("A03: VK SDK and API failures are visible", async () => {
  adapter = new MockAdapter(api);
  // As backend/vk_auth.py answers when VK ID does not respond: a legacy string detail.
  adapter.onPost("/auth/browser/vk").reply(503, { detail: "VK ID is unavailable" });
  page = await mountWorkspace(<HelmetProvider><GreetingPage /></HelmetProvider>, { session: null });
  await act(async () => Array.from(page!.container.querySelectorAll("button")).find((b) => b.textContent === "VK error")!.click());
  expect(page.container.querySelector('[role="alert"]')?.textContent).toContain("Не удалось войти через VK");
  await act(async () => Array.from(page!.container.querySelectorAll("button")).find((b) => b.textContent === "VK test")!.click());
  await settle();
  expect(page.container.querySelector('[role="alert"]')?.textContent).toContain("VK временно недоступен");
  expect(page.container.querySelector('[role="alert"]')?.textContent).not.toContain("VK ID is");
});

it("A03: a VK error does not stay over the password form", async () => {
  page = await mountWorkspace(<HelmetProvider><GreetingPage /></HelmetProvider>, { session: null });
  await act(async () => Array.from(page!.container.querySelectorAll("button")).find((b) => b.textContent === "VK error")!.click());
  expect(page.container.querySelector('[role="alert"]')?.textContent).toContain("Не удалось войти через VK");
  await act(async () => page!.container.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  expect(field(page.container, "password")).toBeTruthy();
  expect(page.container.querySelector('[role="alert"]')).toBeNull();
});

it("2.18 MIGRATION-08: the VK of an old account that is not linked yet is named, not a changed record", async () => {
  adapter = new MockAdapter(api);
  // As backend/vk_auth.py answers for an account of the old site without a VK identity.
  adapter.onPost("/auth/browser/vk").reply(409, { detail: "This VK is named by an existing account; it must be linked first" });
  page = await mountWorkspace(<HelmetProvider><GreetingPage /></HelmetProvider>, { session: null });
  await act(async () => Array.from(page!.container.querySelectorAll("button")).find((b) => b.textContent === "VK test")!.click());
  await settle();
  const alert = page.container.querySelector('[role="alert"]')?.textContent;
  expect(alert).toBe("Ваш VK ещё не привязан к аккаунту на сайте. Обратитесь к председателю или заму.");
  expect(adapter.history.post.map((r) => r.url)).toEqual(["/auth/browser/vk"]);
});

it("A03: pending logout revokes the server session and clears private caches before navigation", async () => {
  const f = createFixtures("pending");
  adapter = new MockAdapter(api);
  adapter.onGet("/registrations/me").reply(200, f.registration);
  adapter.onPost("/auth/browser/logout").reply(200, {});
  page = await mountWorkspace(<Routes><Route path="/" element={<AccountStatePage />} /><Route path="/auth" element={<p>AUTH_SCREEN</p>} /></Routes>, { role: "pending" });
  await settle();
  page.client.setQueryData(["session"], f.session);
  page.client.setQueryData(["private"], "secret");
  await act(async () => Array.from(page!.container.querySelectorAll("button")).find((b) => b.textContent === "Выйти")!.click());
  await settle();
  expect(adapter.history.post.map((r) => r.url)).toEqual(["/auth/browser/logout"]);
  expect(Cookies.get("access_token")).toBeUndefined();
  expect(page.client.getQueryData(["session"])).toBeNull();
  expect(page.client.getQueryData(["private"])).toBeUndefined();
  expect(page.container.textContent).toContain("AUTH_SCREEN");
});

it("A03: logout network error stays actionable; pending refresh never reads a profile", async () => {
  const f = createFixtures("pending");
  adapter = new MockAdapter(api);
  adapter.onGet("/session").reply(200, f.session);
  adapter.onGet("/registrations/me").reply(200, f.registration);
  adapter.onPost("/auth/browser/logout").networkError();
  function Screen() { const { refresh } = useSession(); return <><button onClick={refresh}>Refresh</button><AccountStatePage /></>; }
  page = await mountWorkspace(<UserProvider><Screen /></UserProvider>);
  await settle(); await settle();
  await act(async () => Array.from(page!.container.querySelectorAll("button")).find((b) => b.textContent === "Refresh")!.click());
  await settle();
  expect(adapter.history.get.some((r) => r.url === "/profile/me")).toBe(false);
  await act(async () => Array.from(page!.container.querySelectorAll("button")).find((b) => b.textContent === "Выйти")!.click());
  await settle();
  expect(page.container.querySelector('[role="alert"]')?.textContent).toContain("Не удалось завершить сессию");
  expect(page.container.textContent).toContain("Выйти");
});

it("A-FE-4: a session the server ended leaves nothing private in the cache", async () => {
  adapter = new MockAdapter(api);
  const refresh = new MockAdapter(axios);
  try {
    adapter.onGet("/session").reply(401, { detail: "Session revoked" });
    refresh.onPost(/\/auth\/refresh$/).reply(401, { detail: "Refresh token not found (revoked or already used)" });
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 0, retry: false } } });
    client.setQueryData(["session"], createFixtures("organizer").session);
    client.setQueryData(["tasks", "task-1"], { title: "Закрытая задача" });
    client.setQueryData(["contacts"], [{ user_id: 101 }]);
    page = await mountWorkspace(<UserProvider><Routes>
      <Route path="/auth" element={<p>LOGIN</p>} />
      <Route element={<ProtectedRoute />}><Route path="/" element={<p>ACTIVE_WORKSPACE</p>} /></Route>
    </Routes></UserProvider>, { client });
    await settle(); await settle();
    expect(page.container.textContent).toContain("LOGIN");
    // Nothing holds data: the session is emptied, the profile read waits for one (key null).
    expect(client.getQueryCache().getAll().filter((q) => q.state.data != null).map((q) => q.queryKey)).toEqual([]);
    expect(client.getQueryData(["session"])).toBeNull();
    expect(Cookies.get("access_token")).toBeUndefined();
  } finally {
    refresh.restore();
  }
});

it("after the temporary password change the login opens on the password form with the address (PE-21)", async () => {
  const f = createFixtures("organizer");
  const session = { ...f.session, capabilities: [], password_change_required: true };
  adapter = new MockAdapter(api);
  const calls: string[] = [];
  adapter.onAny().reply((config) => {
    calls.push(config.url!);
    if (config.url === "/auth/browser/login") return [204];
    if (config.url === "/auth/change-password") return [200, { detail: "Password updated successfully" }];
    if (config.url === "/auth/browser/logout") return [200, {}];
    if (config.url === "/session") return [200, session];
    return [404, {}];
  });
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  page = await mountWorkspace(<HelmetProvider><UserProvider><Routes>
    <Route path="/auth" element={<GreetingPage />} />
    <Route element={<ProtectedRoute />}><Route path="/" element={<p>ACTIVE_WORKSPACE</p>} /></Route>
  </Routes></UserProvider></HelmetProvider>, { path: "/auth", client });
  await settle();
  await act(async () => page!.container.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  await change(field(page.container, "email"), "student@example.org");
  await change(field(page.container, "password"), "temporary-1");
  await submit(page.container.querySelector("form")!); await settle(); await settle();
  expect(page.container.querySelector("h1")?.textContent).toBe("Смените временный пароль");
  const form = page.container.querySelector("form")!;
  await change(field(form, "old"), "temporary-1");
  await change(field(form, "password"), "Own-New-Pass-2026");
  await change(field(form, "again"), "Own-New-Pass-2026");
  await submit(form); await settle(); await settle();
  expect(calls).toContain("/auth/change-password");
  expect(page.container.querySelector('[role="status"]')?.textContent).toBe("Пароль изменён. Войдите с новым паролем.");
  expect(field(page.container, "email").value).toBe("student@example.org");
  expect(field(page.container, "password").value).toBe("");
  expect(page.container.textContent).not.toContain("VK test");
  // The note is for this one return to the login: the next login takes it away.
  await change(field(page.container, "password"), "Own-New-Pass-2026");
  await submit(page.container.querySelector("form")!); await settle(); await settle();
  expect(sessionStorage.getItem("profkom-auth-notice")).toBeNull();
});

it("the password-change note is not shown on a visit to the login much later in the tab (PE-21)", () => {
  leaveAuthNotice({ notice: "Пароль изменён. Войдите с новым паролем.", email: null });
  expect(peekAuthNotice()?.notice).toBe("Пароль изменён. Войдите с новым паролем.");
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 16 * 60 * 1000);
  expect(peekAuthNotice()).toBeNull();
  expect(sessionStorage.getItem("profkom-auth-notice")).toBeNull();
});
