// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { KkrPeopleTable } from "./KkrPeopleTable";

const base = {
  user: { user_id: 1, display_name: "Участник", avatar_url: null },
  task_count: 1, hours: 2, task_score: 4, volunteer_score: 0, total_score: 6.5,
};

it("shows the deputy bonus separately from task points in both team tables", () => {
  const block = <KkrPeopleTable kind="block" people={[{
    ...base, category: "activist", master_bonus_score: 0, deputy_bonus_score: 2.5,
  }]} />;
  const sub = <KkrPeopleTable kind="subevent" volunteering={false} people={[{
    ...base, roles: ["subevent_deputy", "organizer"], leadership_bonus_score: 2.5, head_merit_score: null,
  }]} />;
  for (const table of [block, sub]) {
    const wrapper = document.createElement("div");
    wrapper.innerHTML = renderToStaticMarkup(table);
    expect(wrapper.querySelector("thead")?.textContent).toContain("Бонус за руководство");
    expect(wrapper.querySelector('[data-label="За задачи"]')?.textContent).toBe("4");
    expect(wrapper.querySelector('[data-label^="Бонус"]')?.textContent).toBe("2,5");
    expect(wrapper.querySelector('[data-label="Итого ККР"]')?.textContent).toBe("6,5");
  }
});
