import { expect, test } from "./fixtures";
import { createFixtures } from "../src/mocks/fixtures";
import type { Block } from "../src/utils/api/contract";

test("block member actions stay legible with or without removal", async ({
  page,
  external,
  isMobile,
}, info) => {
  const f = createFixtures("chair");
  const member = f.people[0];
  const longName = { ...f.people[2], display_name: "Антон Александрович Константинопольский" };
  const deputy = { ...f.people[4], display_name: "Екатерина Владимировна Сергеева-Петрова" };
  const block: Block = {
    ...f.blocks[0],
    capabilities: ["edit_member_category", "remove_member"],
    master: { ...f.blocks[0].master!, deputy_user_ids: [deputy.user_id!], deputies: [deputy] },
    members: [member, longName, deputy, f.user].map((user) => ({ user, block_category: "member" })),
  };
  const path = `/blocks/${block.block_id}`;
  const responses: Record<string, unknown> = {
    "/api/session": f.session,
    "/api/profile/me": f.profile,
    "/api/notifications/unread-count": { count: 0 },
    "/api/block-requests": { items: [], next_cursor: null },
    [`/api${path}`]: block,
  };
  const unexpected: string[] = [];
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const json = responses[pathname];
    if (json && request.method() === "GET") return route.fulfill({ json });
    unexpected.push(`${request.method()} ${pathname}`);
    return route.fulfill({ status: 404 });
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(path);
  const rows = page.getByRole("listitem").filter({
    has: page.getByRole("button", { name: /^Изменить категорию:/ }),
  });
  await expect(rows).toHaveCount(block.members.length);
  await page.evaluate(() => document.fonts.ready);

  for (const width of isMobile ? [390, 320] : [1280]) {
    await test.step(`member list at ${width}px`, async () => {
      await page.setViewportSize({ width, height: isMobile ? 844 : 900 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: info.outputPath(`members-${width}.png`), fullPage: true });
      for (const { user } of block.members) {
        const row = rows.filter({ hasText: user.display_name });
        const removable = user === member || user === longName;
        const remove = row.getByRole("button", { name: /^Убрать из состава:/ });
        await expect(remove).toHaveCount(removable ? 1 : 0);
        const buttons = await row.getByRole("button").evaluateAll((buttons) =>
          buttons.map((button) => {
            const text = document.createRange();
            text.selectNodeContents(button);
            return { label: button.textContent, lines: text.getClientRects().length };
          }),
        );
        expect
          .soft(buttons, user.display_name)
          .toEqual([
            { label: "Категория", lines: 1 },
            ...(removable ? [{ label: "Убрать", lines: 1 }] : []),
          ]);
      }

      const row = rows.filter({ hasText: longName.display_name });
      await row.getByRole("button", { name: /^Убрать из состава:/ }).click();
      const warning = row.getByRole("alert");
      await expect(warning).toContainText(longName.display_name);
      await expect(warning.getByRole("button", { name: "Да, исключить" })).toBeFocused();
      await page.screenshot({ path: info.outputPath(`confirm-${width}.png`), fullPage: true });
      if (isMobile) {
        const name = (await row.getByRole("link").boundingBox())!;
        const question = (await warning.boundingBox())!;
        expect.soft(question.y).toBeGreaterThanOrEqual(name.y + name.height);
        expect.soft(question.x).toBeCloseTo(name.x, 0);
      }
      await warning.getByRole("button", { name: "Отмена" }).click();
      await expect(warning).toBeHidden();
      await expect(rows).toHaveCount(block.members.length);
      await row.getByRole("button", { name: /^Изменить категорию:/ }).click();
      await expect(page.getByRole("dialog", { name: "Категория участника в блоке" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    });
  }
  expect(unexpected).toEqual([]);
  expect(external).toEqual([]);
});
