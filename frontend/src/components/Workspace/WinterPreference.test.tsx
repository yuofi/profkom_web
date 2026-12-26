// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { change, mountWorkspace } from "../../test/workspace";
import { WorkspaceLayout, WorkspaceSkeleton } from "./WorkspaceLayout";

const key = "profkom:winter-mode";
let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let mock: ReturnType<typeof installMockTransport>;
beforeEach(() => {
  mock = installMockTransport("chair", { delay: 0 });
  vi.stubEnv("VITE_WINTER_THEME", "true");
});
afterEach(async () => {
  await page?.cleanup();
  page = undefined;
  mock.restore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.removeItem(key);
  window.dispatchEvent(new StorageEvent("storage", { key }));
});

async function open() {
  page = await mountWorkspace(<WorkspaceLayout><p>Страница</p></WorkspaceLayout>);
  const side = page.container.querySelector("aside")!;
  return {
    shell: side.parentElement!,
    desktop: side.querySelector<HTMLSelectElement>(":scope > div select")!,
    mobile: side.querySelector<HTMLSelectElement>("details select")!,
  };
}

it("starts static, shares the selection across menus and restores it while loading", async () => {
  localStorage.setItem(key, "unknown");
  const { desktop, mobile, shell } = await open();
  expect(shell.dataset.winter).toBe("static");
  expect(desktop.value).toBe("static");
  await change(mobile, "off");
  expect(desktop.value).toBe("off");
  expect(shell.hasAttribute("data-winter")).toBe(false);
  await change(desktop, "snow");
  expect(mobile.value).toBe("snow");
  expect(localStorage.getItem(key)).toBe("snow");
  await page!.cleanup();
  page = await mountWorkspace(<WorkspaceSkeleton />);
  expect(page.container.querySelector("[data-winter]")?.getAttribute("data-winter")).toBe("snow");
  await act(async () => {
    localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent("storage", { key }));
  });
  expect(page.container.querySelector("[data-winter]")?.getAttribute("data-winter")).toBe("static");
});

it("respects reduced motion without forgetting the selected option", async () => {
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal("matchMedia", () => media);
  localStorage.setItem(key, "snow");
  const { desktop, shell } = await open();
  expect(desktop.value).toBe("snow");
  expect(shell.dataset.winter).toBe("static");
  expect(desktop.getAttribute("aria-describedby")).toBeTruthy();
  await act(async () => {
    media.matches = false;
    media.dispatchEvent(new Event("change"));
  });
  expect(shell.dataset.winter).toBe("snow");
  expect(desktop.hasAttribute("aria-describedby")).toBe(false);
});

it("keeps the setting usable without storage", async () => {
  const fail = () => { throw new DOMException("Blocked", "SecurityError"); };
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(fail);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(fail);
  const { desktop, mobile, shell } = await open();
  await change(desktop, "off");
  expect(shell.hasAttribute("data-winter")).toBe(false);
  expect(mobile.value).toBe("off");
  await change(mobile, "static");
  expect(shell.dataset.winter).toBe("static");
});

it("hides the control and disables winter outside the seasonal build", async () => {
  vi.stubEnv("VITE_WINTER_THEME", "false");
  localStorage.setItem(key, "snow");
  const { desktop, mobile, shell } = await open();
  expect(desktop).toBeNull();
  expect(mobile).toBeNull();
  expect(shell.hasAttribute("data-winter")).toBe(false);
});
