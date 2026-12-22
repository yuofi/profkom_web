// @vitest-environment jsdom
import { act } from "react";
import { afterEach, it, expect, vi } from "vitest";
import { mountWorkspace, waitForPage } from "../../test/workspace";
import { createFixtures } from "../../mocks/fixtures";
import { pilotApi } from "../../utils/api/pgasPilot.api";
import { targetRoute } from "../../utils/routes";
import { Pilot } from "./Pilot";
import { PgasPage } from "./PgasPage";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
afterEach(async () => {
  await page?.cleanup();
  page = undefined;
  vi.restoreAllMocks();
});
const registry = () =>
  vi.spyOn(pilotApi, "registry").mockResolvedValue({
    seasons: [{ id: "one", title: "Осень" }],
    documents: [],
    settings: { revision: 0, signers: [] },
    options: [{ key: "test-it", section: "Блоки", title: "ИТ", name: "ИТ", kind: "project2" }],
  });
it("only starts a test collection for the selected scope from the administrator page", async () => {
  registry();
  const start = vi.spyOn(pilotApi, "start").mockResolvedValue({ batch: "test" });
  page = await mountWorkspace(<PgasPage />, {
    path: "/pgas",
    session: { ...createFixtures("organizer").session, pgas_admin: true },
  });
  await waitForPage(page);
  const find = (text: string) =>
    [...page!.container.querySelectorAll("button")].find((x) => x.textContent?.includes(text))!;
  await act(async () => find("Начать сбор").click());
  expect(page.container.textContent).toContain("только root");
  await act(async () => page!.container.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
  await act(async () => find("Начать сбор · 1").click());
  await waitForPage(page);
  expect(start).toHaveBeenCalledWith("one", ["test-it"]);
});
it("does not request review data for an administrator without service privileges", async () => {
  const get = registry();
  page = await mountWorkspace(<Pilot review />, {
    session: { ...createFixtures("chair").session, service_account: false, pgas_admin: true },
  });
  await waitForPage(page);
  expect(get).not.toHaveBeenCalled();
  expect(page.container.textContent).toContain("Нет доступа");
});
it("keeps test notices separate from the shared archive", () => {
  expect(targetRoute({ kind: "pgas_review", id: "review-id" })).toBe("/pgas-test/review-id");
  expect(targetRoute({ kind: "pgas_pilot", id: "doc-id" })).toBe("/pgas/collection/doc-id");
  expect(targetRoute({ kind: "pgas", id: "1" })).toBe("/pgas");
});
