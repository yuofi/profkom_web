import { expect, test } from "./fixtures";

for (const lesson of ["tracker", "master"]) {
  test(`practice: ${lesson} advances on UI changes and supports backtracking`, async ({ page, external }) => {
    test.setTimeout(90_000);
    await page.goto("/training.html?lesson=" + lesson);
    const panel = page.locator("[data-practice-panel] section[data-step]");
    const next = panel.locator("footer button:last-child");
    await expect(panel).toBeVisible();
    const length = Number(await panel.locator("progress").getAttribute("max"));
    expect(length).toBeGreaterThan(5);
    for (let i = 0; i < length - 1; i++) {
      await expect(panel).toHaveAttribute("data-step", String(i));
      if (i === 2) {
        await panel.getByRole("button", { name: "Назад" }).click();
        await expect(panel).toHaveAttribute("data-step", "1");
        await next.click();
        await expect(panel).toHaveAttribute("data-step", "2");
      }
      await expect(next, "step " + i).toBeEnabled();
      await next.click();
      await expect(panel, "after step " + i).not.toHaveAttribute("data-step", String(i));
    }
    await expect(panel).toHaveAttribute("data-step", String(length - 1));
    expect(external).toEqual([]);
  });
}
