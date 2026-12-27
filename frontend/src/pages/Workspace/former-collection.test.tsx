// @vitest-environment jsdom
import { Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { mountWorkspace, waitForPage } from "../../test/workspace";
import { directoryApi } from "../../utils/api/directory.api";
import { collectionOf, visit } from "../../utils/api/collection.api";
import { MemberProfilePage } from "./MemberProfilePage";

vi.mock("../../utils/api/collection.api", async importOriginal => ({
  ...await importOriginal<typeof import("../../utils/api/collection.api")>(),
  pilot: true, collectionOf: vi.fn(), visit: vi.fn(),
}));
vi.mock("../../assets/vk.svg?react", () => ({ default: () => null }));
vi.mock("../../assets/telegram.svg?react", () => ({ default: () => null }));

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
afterEach(async () => {
  await page?.cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([true, false])("shows a former member's public collection without owner controls (awarded: %s)", async awarded => {
  vi.spyOn(directoryApi, "contact").mockResolvedValue([]);
  vi.spyOn(directoryApi, "formerProfile").mockResolvedValue({
    user_id: 82, surname: "Тестовый", name: "Участник", patronymic: null,
    vk: "", tg: "", avatar_url: null,
    achievements: [{ title: "За помощь", description: "Встреча", icon: "groups", issued_at: "2023-01-02T00:00:00Z" }],
  });
  vi.mocked(collectionOf).mockResolvedValue(awarded
    ? { visible: ["start"], earned: { start: "2023-01-02T00:00:00Z" } }
    : { visible: [], earned: {} });
  page = await mountWorkspace(<Routes><Route path="/contacts/:id" element={<MemberProfilePage />} /></Routes>,
    { path: "/contacts/82?view=achievements" });
  await waitForPage(page);
  expect(collectionOf).toHaveBeenCalledExactlyOnceWith(82);
  expect(visit).not.toHaveBeenCalled();
  const text = page.container.textContent!;
  expect(text).toContain("Бывший участник");
  expect(text).toContain("За помощь");
  expect(text.includes("Первые шаги")).toBe(awarded);
  expect(text.includes("Ачивки")).toBe(awarded);
  expect(text).not.toMatch(/Предложить ачивку|Все ачивки|Ещё не получены|Скрыты из профиля|Витрина пока пуста/);
});
