// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { within } from "@testing-library/dom";
import { mountWorkspace } from "../../test/workspace";
import { SnowToggle } from "./WinterPreference";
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

it("defaults to snow, shares explicit choices across menus and restores them while loading", async () => {
  const { desktop, mobile, shell } = await open();
  expect(shell.dataset.winter).toBe("snow");
  expect(localStorage.getItem(key)).toBeNull();
  for (const group of [desktop, mobile]) {
    const buttons = within(group).getAllByRole("button");
    expect(buttons.map(b => b.textContent)).toEqual(["Выкл.", "Декор", "Снег"]);
    expect(buttons.every(b => b.title && b.hasAttribute("aria-pressed"))).toBe(true);
    expect(selected(group)).toBe("Снег");
  }
  await press(mobile, "Выкл.");
  expect(selected(desktop)).toBe("Выкл.");
  expect(shell.hasAttribute("data-winter")).toBe(false);
  await press(desktop, "Декор");
  expect(selected(mobile)).toBe("Декор");
  expect(localStorage.getItem(key)).toBe("static");
  await page!.cleanup();
  page = await mountWorkspace(<WorkspaceSkeleton />);
  expect(page.container.querySelector("[data-winter]")?.getAttribute("data-winter")).toBe("static");
  await act(async () => {
    localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent("storage", { key }));
  });
  expect(page.container.querySelector("[data-winter]")?.getAttribute("data-winter")).toBe("snow");
});

it.each([
  ["off", "Выкл."], ["static", "Декор"], ["snow", "Снег"], ["unknown", "Снег"],
])("loads a stored mode of %s without overwriting it", async (stored, label) => {
  localStorage.setItem(key, stored);
  const { desktop, shell } = await open();
  expect(selected(desktop)).toBe(label);
  expect(!!shell.querySelector("[data-page-snow]")).toBe(label === "Снег");
  expect(localStorage.getItem(key)).toBe(stored);
});

it("stops the page layer in hidden tabs and removes it when leaving snow mode", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const { desktop, shell } = await open();
  const layer = shell.querySelector("[data-page-snow]")!;
  expect(layer.hasAttribute("data-running")).toBe(true);
  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(layer.hasAttribute("data-running")).toBe(false);
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(layer.hasAttribute("data-running")).toBe(true);
  await press(desktop, "Декор");
  expect(shell.querySelector("[data-page-snow]")).toBeNull();
  document.dispatchEvent(new Event("visibilitychange"));
  expect(layer.hasAttribute("data-running")).toBe(false);
});

it("respects reduced motion without forgetting the selected option", async () => {
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal("matchMedia", () => media);
  localStorage.setItem(key, "snow");
  const { desktop, shell } = await open();
  expect(selected(desktop)).toBe("Снег");
  expect(shell.dataset.winter).toBe("static");
  const snow = within(desktop).getByRole("button", { name: "Снег" });
  const layer = shell.querySelector("[data-page-snow]")!;
  expect(layer.hasAttribute("data-running")).toBe(false);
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
  expect(selected(desktop)).toBe("Снег");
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

it("removes the snow layer without removing decorations and syncs the quick button", async () => {
  page = await mountWorkspace(<WorkspaceLayout><SnowToggle className="quick" /></WorkspaceLayout>);
  const quick = page.container.querySelector<HTMLButtonElement>(".quick")!;
  const controls = page.container.querySelector<HTMLElement>('aside > div [aria-label="Зимнее оформление"]')!;
  await press(controls, "Снег");
  expect(page.container.querySelector("[data-page-snow]")).toBeTruthy();
  await act(async () => quick.click());
  expect(localStorage.getItem(key)).toBe("static");
  expect(page.container.querySelector("[data-page-snow]")).toBeNull();
  expect(page.container.querySelector('[data-winter="static"]')).toBeTruthy();
  expect(quick.getAttribute("aria-label")).toBe("Включить снегопад");
  await act(async () => quick.click());
  expect(localStorage.getItem(key)).toBe("snow");
  expect(page.container.querySelector("[data-page-snow]")).toBeTruthy();
});
