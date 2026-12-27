import { expect, it } from "vitest";
import { readCss } from "./cssRules";

const phone = "@media (max-width: 768px)";
const columns = "grid-template-columns";
const pages = `${__dirname}/../pages/Workspace`;
const components = `${__dirname}/../components/Workspace`;

it("keeps the task calendar and Gantt scrolling inside their own frames", () => {
  const plan = readCss(`${pages}/TrackerPlanning.module.css`);
  for (const frame of [".calendarScroll", ".ganttScroll"]) {
    expect(plan.rule(frame)).toMatchObject({
      overflow: "auto",
      "min-width": "0",
      "max-width": "100%",
    });
  }
  expect(plan.rule(".calendarGrid")[columns]).toBe("repeat(7, minmax(0, 1fr))");
  expect(plan.rule(".ganttHeader")).toMatchObject({ position: "sticky", top: "0" });
  expect(plan.rule(".ganttTask")).toMatchObject({ position: "sticky", left: "0" });
  expect(Number(plan.rule(".ganttHeader")["z-index"])).toBeGreaterThan(
    Number(plan.rule(".ganttTask")["z-index"]),
  );
  expect(parseFloat(plan.rule(".ganttCanvas", phone)["--label-width"])).toBeLessThan(
    parseFloat(plan.rule(".ganttCanvas")["--label-width"]),
  );
});

it("wraps queue rows on phones and labels the cells whose headings are hidden", () => {
  const catalog = readCss(`${pages}/TaskQueuePages.module.css`);
  expect(catalog.rule(".table tbody tr", phone)).toMatchObject({
    display: "flex",
    "flex-wrap": "wrap",
  });
  expect(catalog.rule(".table td[data-label]::before", phone).content).toBe("attr(data-label)");
  expect(catalog.rule(".table td[data-label] span", phone)["overflow-wrap"]).toBe("break-word");
});

it("keeps the person picker above the open phone filter sheet", () => {
  const list = readCss(`${pages}/TrackerList.module.css`);
  const picker = readCss(`${components}/EntityPicker.module.css`);
  const panel = list.rule(".filterPanel", phone);
  const popup = picker.rule(".popup");
  expect(panel).toMatchObject({ position: "fixed", "overflow-y": "auto" });
  expect(popup.position).toBe("fixed");
  expect(Number(popup["z-index"])).toBeGreaterThan(Number(panel["z-index"]));
});

it("stacks the guide preview and journal editor on phones, retaining local scrolling", () => {
  const embed = readCss(`${components}/GuideInsertEditor.module.css`);
  const editor = readCss(`${components}/JournalEditor.module.css`);
  expect(embed.rule(".withPreview")[columns]).toBe("minmax(280px, 1fr) minmax(0, 1fr)");
  expect(embed.rule(".withPreview", phone)[columns]).toBe("minmax(0, 1fr)");
  expect(embed.rule(".previewScroll").overflow).toBe("auto");
  expect(editor.rule(".layout")[columns]).toBe("minmax(180px, 1fr) minmax(0, 2.6fr)");
  expect(editor.rule(".layout", phone)[columns]).toBe("1fr");
  expect(editor.rule(".outline")["overflow-y"]).toBe("auto");
});

it("collapses a journal cover when its container is narrow, even on a wide screen", () => {
  const guide = readCss(`${components}/JournalGuide.module.css`);
  const narrow = "@container (max-width: 650px)";
  expect(guide.rule(".hero", narrow)[columns]).toBe("minmax(0, 1fr)");
  expect(guide.rule(".poster", narrow).transform).toBe("none");
});
