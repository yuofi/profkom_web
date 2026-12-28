// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { mountWorkspace, waitForPage } from "../../test/workspace";
import type { RegistrationApplication } from "../../utils/api/contract";
import { membershipApi } from "../../utils/api/membership.api";
import { RegistrationsPage } from "./MembershipPages";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let mock: ReturnType<typeof installMockTransport> | undefined;

afterEach(async () => {
  await page?.cleanup();
  page = undefined;
  mock?.restore();
  mock = undefined;
  vi.restoreAllMocks();
});

async function review(configure: (application: RegistrationApplication) => void) {
  mock = installMockTransport("chair", { delay: 0 });
  const application = mock.queueApplication;
  configure(application);
  vi.spyOn(membershipApi, "registrations").mockResolvedValue({
    items: [application],
    next_cursor: null,
  });
  page = await mountWorkspace(<RegistrationsPage />);
  await waitForPage(page);
  return page;
}

function button(container: HTMLElement, label: string) {
  return [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;
}

it.each([
  ["female", "Женский"],
  ["male", "Мужской"],
  ["unspecified", "Не указано"],
  [undefined, "Не указано"],
] as const)("shows gender %s only in the expanded application", async (gender, label) => {
  const view = await review(({ fields }) => {
    if (gender === undefined) delete fields.gender;
    else fields.gender = gender;
  });
  expect(view.container.querySelector("dl")).toBeNull();
  await act(async () => view.container.querySelector("summary")!.click());
  await waitForPage(view);
  const term = [...view.container.querySelectorAll("dt")].find((dt) => dt.textContent === "Пол");
  expect(term?.nextElementSibling?.textContent).toBe(label);
});

it.each(["ok", "off"])("explains an incomplete application with bot %s", async (bot) => {
  const view = await review((application) => {
    if (bot === "off") application.bot_link = null;
    application.fields.funding = null;
    application.capabilities = ["reject_registration"];
  });
  const command = vi.spyOn(membershipApi, "registrationCommand");
  const approve = button(view.container, "Одобрить");
  expect(approve.disabled).toBe(true);
  const reason = document.getElementById(approve.getAttribute("aria-describedby")!);
  expect(reason?.textContent).toMatch(/заполн|обязательн|неполн|основа обучения/i);
  await act(async () => approve.click());
  expect(command).not.toHaveBeenCalled();

  const reject = button(view.container, "Отклонить");
  expect(reject.disabled).toBe(false);
  await act(async () => reject.click());
  expect(view.container.querySelector("dialog")?.textContent).toContain("Причина отказа");
});

it("follows the server's approval capability even for a complete application", async () => {
  const view = await review((application) => {
    application.capabilities = ["reject_registration"];
  });
  expect(button(view.container, "Одобрить").disabled).toBe(true);

  const ready = {
    ...mock!.queueApplication,
    revision: 7,
    capabilities: ["approve_registration", "reject_registration"],
  };
  vi.mocked(membershipApi.registrations).mockResolvedValue({ items: [ready], next_cursor: null });
  await act(async () => {
    await view.client.refetchQueries();
  });
  await waitForPage(view);
  const approve = button(view.container, "Одобрить");
  expect(approve.disabled).toBe(false);
  expect(approve.hasAttribute("aria-describedby")).toBe(false);
});
