// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { within } from "@testing-library/dom";
import { mountWorkspace } from "../../test/workspace";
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
  side.querySelector("details")!.open = true;
  return {
    shell: side.parentElement!,
    desktop: side.querySelector<HTMLElement>(':scope > div [role="group"][aria-label="Зимнее оформление"]')!,
    mobile: side.querySelector<HTMLElement>('details [role="group"][aria-label="Зимнее оформление"]')!,
  };
}

function selected(group: HTMLElement) {
  return within(group).getByRole("button", { pressed: true }).textContent;
}

async function press(group: HTMLElement, name: string) {
  await act(async () => within(group).getByRole("button", { name }).click());
}

it("starts static, shares the selection across menus and restores it while loading", async () => {
  localStorage.setItem(key, "unknown");
  const { desktop, mobile, shell } = await open();
  expect(shell.dataset.winter).toBe("static");
  for (const group of [desktop, mobile]) {
    const buttons = within(group).getAllByRole("button");
    expect(buttons.map(b => b.textContent)).toEqual(["Выкл.", "Декор", "Снег"]);
    expect(buttons.every(b => b.title && b.hasAttribute("aria-pressed"))).toBe(true);
    expect(selected(group)).toBe("Декор");
  }
  await press(mobile, "Выкл.");
  expect(selected(desktop)).toBe("Выкл.");
  expect(shell.hasAttribute("data-winter")).toBe(false);
  await press(desktop, "Снег");
  expect(selected(mobile)).toBe("Снег");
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
  expect(selected(desktop)).toBe("Снег");
  expect(shell.dataset.winter).toBe("static");
  const snow = within(desktop).getByRole("button", { name: "Снег" });
  expect(document.getElementById(snow.getAttribute("aria-describedby")!)?.textContent).toContain("настройкам системы");
  await act(async () => {
    media.matches = false;
    media.dispatchEvent(new Event("change"));
  });
  expect(shell.dataset.winter).toBe("snow");
  expect(snow.hasAttribute("aria-describedby")).toBe(false);
});

it("keeps the setting usable without storage", async () => {
  const fail = () => { throw new DOMException("Blocked", "SecurityError"); };
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(fail);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(fail);
  const { desktop, mobile, shell } = await open();
  await press(desktop, "Выкл.");
  expect(shell.hasAttribute("data-winter")).toBe(false);
  expect(selected(mobile)).toBe("Выкл.");
  await press(mobile, "Декор");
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
