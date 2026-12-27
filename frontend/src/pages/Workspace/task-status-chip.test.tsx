// @vitest-environment jsdom
import { readCss } from "../../test/cssRules";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtures } from "../../mocks/fixtures";
import { installMockTransport } from "../../mocks/transport";
import { mountWorkspace, waitForPage } from "../../test/workspace";
import { tasksApi } from "../../utils/api/tasks.api";
import type { Task, TaskPublicStatus } from "../../utils/api/contract";
import { TaskStatusMenu } from "./TaskStatusMenu";
import { publicStatusNames } from "./trackerStatus";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let transport: ReturnType<typeof installMockTransport> | undefined;
afterEach(async () => { await page?.cleanup();page = undefined;transport?.restore();transport = undefined;vi.restoreAllMocks(); });
const statuses = Object.keys(publicStatusNames) as TaskPublicStatus[];
const task = (status: TaskPublicStatus, capabilities: string[]): Task => ({ ...createFixtures("chair").tasks[0], status, allowed_statuses: statuses, capabilities });

it.each(statuses.flatMap(status => [[status, "menu"], [status, "locked"]] as const))("owner 2026-11-01: a %s chip (%s) is sized by every status name and shows only its own", async (status, kind) => {
  transport = installMockTransport("chair", { delay: 0 });
  page = await mountWorkspace(<TaskStatusMenu task={task(status, kind === "menu" ? ["change_task_status"] : [])} />);
  const chip = page.container.querySelector<HTMLElement>(kind === "menu" ? 'button[aria-haspopup="menu"]' : '[role="img"]')!;
  const label = chip.querySelector<HTMLElement>("[data-sizer]")!;
  expect(label.dataset.sizer!.split("\n")).toEqual(Object.values(publicStatusNames));
  expect(label.textContent).toBe(publicStatusNames[status]);expect(chip.textContent).toBe(publicStatusNames[status]);
  expect(chip.getAttribute("aria-label")).toMatch(new RegExp(`^Статус задачи: ${publicStatusNames[status]}`));
});
it("owner 2026-11-01: the label box takes the longest name, the locked chip keeps the arrow's place and its label size", () => {
  const css = readCss(`${__dirname}/TaskStatusMenu.module.css`);
  expect(css.rule(".chipLabel::after")).toMatchObject({
    content: "attr(data-sizer)",
    height: "0",
    visibility: "hidden",
    "white-space": "pre",
  });
  expect(css.rule(".chipLabel > span")).toMatchObject({
    "text-overflow": "ellipsis",
    "text-align": "center",
  });
  // The 16px size belongs to the arrow glyph only. The locked chip used to grow to 36px.
  expect(css.rules.map(({ selector }) => selector)).not.toContain(".chip>span:last-child");
  expect(css.rule(".chip > [data-icon]")["font-size"]).toBe("16px");
  expect(css.rule(".static::after")).toMatchObject({
    "font-size": "16px",
    content: '""',
    width: "1em",
  });
});
it("the phone status sheet opens above the feedback button", () => {
  const menu = readCss(`${__dirname}/TaskStatusMenu.module.css`);
  const fab = readCss(`${__dirname}/../../components/Workspace/FeedbackButton.module.css`);
  const phone = "@media (max-width: 768px)";
  const sheet = menu.rule(".menu", phone);
  const trigger = { ...fab.rule(".trigger"), ...fab.rule(".trigger", phone) };
  expect(sheet.position).toBe("fixed");
  expect(Number(sheet["z-index"])).toBeGreaterThan(Number(trigger["z-index"]));
});
it("keeps the keyboard focus on the chip while the chosen status saves and after it", async () => {
  transport = installMockTransport("chair", { delay: 0 });
  const open = task("open", ["change_task_status"]);let saved: (value: Task) => void = () => {};
  vi.spyOn(tasksApi, "changeStatus").mockImplementation(() => new Promise<Task>(resolve => { saved = resolve; }));
  page = await mountWorkspace(<TaskStatusMenu task={open} />);
  const chip = page.container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
  await act(async () => { chip.focus();chip.click(); });
  const item = [...page.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent === publicStatusNames.in_progress)!;
  // Enter on a focused menu item presses it.
  await act(async () => { item.focus();item.click(); });
  expect(page.container.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(chip);
  expect(chip.disabled).toBe(false);expect(chip.getAttribute("aria-disabled")).toBe("true");expect(chip.getAttribute("aria-busy")).toBe("true");
  // A second press while saving neither opens the menu nor sends another change.
  await act(async () => chip.click());
  expect(page.container.querySelector('[role="menu"]')).toBeNull();expect(tasksApi.changeStatus).toHaveBeenCalledTimes(1);
  await act(async () => saved({ ...open, revision: open.revision + 1, status: "in_progress" }));
  await waitForPage(page, () => !chip.hasAttribute("aria-disabled"));
  expect(document.activeElement).toBe(chip);expect(chip.hasAttribute("aria-busy")).toBe(false);
});
it("draws the saving chip as before, without `disabled`", () => {
  const css = readCss(`${__dirname}/TaskStatusMenu.module.css`);
  expect(css.rule('.chip[aria-disabled="true"]')).toMatchObject({
    cursor: "progress",
    opacity: "0.7",
  });
});
