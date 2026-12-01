// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SeasonKkrFormula } from "./SeasonKkrFormula";
import { change, mountWorkspace, submit, waitForPage } from "../../test/workspace";
import { kkrApi, type SeasonFormula } from "../../utils/api/kkr.api";
import { criteriaFactors } from "../../utils/kkrCriteria";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
afterEach(async () => { await page?.cleanup();vi.restoreAllMocks(); });

const original: SeasonFormula = {
  revision: 1, can_edit: true,
  rules: { criteria_factors: criteriaFactors, urgency_bonus: 1, late_days: 3, high_evaluation_factor: 1.5 },
};

it("previews the draft and applies only after a reason, using the previewed revision", async () => {
  vi.spyOn(kkrApi, "formula").mockResolvedValue(original);
  const preview = vi.spyOn(kkrApi, "previewFormula").mockResolvedValue({
    evaluated: 3, changed: 2, before: 7, after: 9, example: 6, summary_version: 4,
  });
  const rules = { ...original.rules, urgency_bonus: 2 };
  const save = vi.spyOn(kkrApi, "saveFormula").mockResolvedValue({ ...original, rules, revision: 2 });
  page = await mountWorkspace(<SeasonKkrFormula seasonId="season-1" />);
  await waitForPage(page, () => page!.container.querySelectorAll(".katex-display math").length === 3);
  expect(page.container.querySelector(".katex-error")).toBeNull();
  const form = page.container.querySelector("form")!;
  await change(form.querySelector('input[type="number"]') as HTMLInputElement, "2");
  await submit(form);
  await waitForPage(page, () => !!form.querySelector("textarea"));
  expect(preview).toHaveBeenCalledWith("season-1", { rules, expected_revision: 1 });
  expect(save).not.toHaveBeenCalled();
  const apply = form.querySelector<HTMLButtonElement>('button[type="button"]')!;
  expect(apply.disabled).toBe(true);
  await change(form.querySelector("textarea")!, "Проверили новую надбавку");
  await act(async () => apply.click());
  await waitForPage(page, () => page!.container.textContent?.includes("Версия 2") ?? false);
  expect(save).toHaveBeenCalledWith("season-1", {
    rules, expected_revision: 1, expected_summary_version: 4, reason: "Проверили новую надбавку",
  });
});
