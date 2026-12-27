// @vitest-environment jsdom
import { act } from "react";
import { Routes, Route } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { mountWorkspace, waitForPage } from "../../test/workspace";
import { UserProvider } from "../../utils/ctx";
import { ProtectedRoute } from "./wrappers";

let page: Awaited<ReturnType<typeof mountWorkspace>>;
let mock: ReturnType<typeof installMockTransport>;
afterEach(async () => { await page?.cleanup(); mock?.restore(); });

async function open(gender: "unspecified" | "female", service = false) {
  mock = installMockTransport("organizer", { delay: 0 });
  mock.state.profile.gender = gender;
  mock.state.session.service_account = service;
  await import("./CompleteGender");
  page = await mountWorkspace(<UserProvider><Routes><Route element={<ProtectedRoute />}>
    <Route path="/tasks/:key" element={<input aria-label="Черновик" />} />
  </Route></Routes></UserProvider>, { path: "/tasks/ABC-1" });
  await waitForPage(page);
}

it.each([false, true])("asks once, keeps drafts and respects a concurrent answer (another tab: %s)", async concurrent => {
  await open("unspecified");
  const dialog = page.container.querySelector("dialog")!;
  expect(dialog.hasAttribute("open")).toBe(true);
  const draft = page.container.querySelector<HTMLInputElement>('[aria-label="Черновик"]')!;
  draft.value = "unsaved";
  const submit = dialog.querySelector<HTMLButtonElement>('[type="submit"]')!;
  expect(submit.disabled).toBe(true);
  expect(dialog.querySelector("input:checked")).toBeNull();
  await act(async () => dialog.querySelector<HTMLInputElement>('[value="male"]')!.click());
  if (concurrent) mock.state.profile.gender = "female";
  await act(async () => submit.click());
  await waitForPage(page, () => !page.container.querySelector("dialog"));
  expect(mock.state.profile.gender).toBe(concurrent ? "female" : "male");
  expect(mock.adapter.history.patch).toHaveLength(concurrent ? 0 : 1);
  if (!concurrent) expect(JSON.parse(mock.adapter.history.patch[0].data).profile).toEqual({ gender: "male" });
  expect(page.container.querySelector("input")).toBe(draft);
  expect(draft.value).toBe("unsaved");
});

it.each([false, true])("does not ask again or ask a service account (service: %s)", async service => {
  await open(service ? "unspecified" : "female", service);
  expect(page.container.querySelector("dialog")).toBeNull();
  expect(mock.adapter.history.patch).toHaveLength(0);
});
