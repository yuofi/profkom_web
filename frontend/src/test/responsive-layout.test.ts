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

it("replaces the fixed sidebar with the mobile menu on narrow screens", () => {
  const layout = readCss(`${components}/WorkspaceLayout.module.css`);
  const narrow = "@media (max-width: 960px)";
  expect(layout.rule(".mobile").display).toBe("none");
  expect(layout.rule(".shell", narrow)[columns]).toBe("1fr");
  expect(layout.rule(".sidebar > .nav", narrow).display).toBe("none");
  expect(layout.rule(".mobile", narrow).display).toBe("block");
  expect(layout.rule(".mobile:not([open]) > .nav", narrow).display).toBe("none");
});

it("places task parameters before submission and keeps one cancel action on phones", () => {
  const create = readCss(`${pages}/TaskCreateForm.module.css`);
  const tablet = "@media (max-width: 900px)";
  const narrow = "@media (max-width: 520px)";
  expect(create.rule(".workspace", tablet)[columns]).toBe("minmax(0, 1fr)");
  expect(create.rule(".parameters", tablet)["grid-row"]).toBe("2");
  expect(create.rule(".submit", tablet)["grid-row"]).toBe("3");
  expect(create.rule(".parameters", narrow)[columns]).toBe("minmax(0, 1fr)");
  expect(create.rule(".submit .bottomCancel").display).toBe("none");
  expect(create.rule(".headerCancel", narrow).display).toBe("none");
  expect(create.rule(".submit .bottomCancel", narrow).display).toBe("inline-flex");
});

it("labels assessment inputs within each row when the column header disappears", () => {
  const people = readCss(`${components}/KkrExecutors.module.css`);
  const compact = "@container (max-width: 829px)";
  expect(people.rule(".mobileLabel").display).toBe("none");
  expect(people.rule(".head", compact).display).toBe("none");
  expect(people.rule(".mobileLabel", compact).display).toBe("block");
  const panel = readCss(`${components}/AssessmentPanel.module.css`);
  expect(panel.rule(".templateField", phone)["max-width"]).toBe("none");
});

it("stacks calendar filters and the event sidebar below their tablet layouts", () => {
  const calendar = readCss(`${pages}/calendar.module.css`);
  const events = readCss(`${pages}/EventCatalogue.module.css`);
  const twoColumns = "repeat(2, minmax(0, 1fr))";
  expect(calendar.rule(".filterGrid", "@media (max-width: 1200px)")[columns]).toBe(twoColumns);
  expect(calendar.rule(".filterGrid", "@media (max-width: 600px)")[columns]).toBe("minmax(0, 1fr)");
  expect(events.rule(".sidebar", "@media (max-width: 800px)")[columns]).toBe(twoColumns);
  expect(events.rule(".sidebar", "@media (max-width: 520px)")[columns]).toBe("minmax(0, 1fr)");
});

it("keeps the team and action visible on the phone view of unresolved tasks", () => {
  const tasks = readCss(`${pages}/UnresolvedPage.module.css`);
  expect(tasks.rule(".table td.scope", "@media (max-width: 1100px)").display).toBe("none");
  expect(tasks.rule(".table td.scope", phone)).toMatchObject({ display: "block", "grid-row": "3" });
  expect(tasks.rule(".action", phone)["grid-row"]).toBe(tasks.rule(".deadline", phone)["grid-row"]);
});

it("keeps the document title, period and file actions in separate rows on a phone", () => {
  const documents = readCss(`${pages}/../Pgas/PgasPage.module.css`);
  const compact = "@media (max-width: 600px)";
  expect(documents.rule(".tableWrap .table", compact)["min-width"]).toBe("0");
  expect(documents.rule(".tableWrap .table .titleCell", compact)["grid-row"]).toBe("1");
  expect(documents.rule(".periodTd", compact)["grid-row"]).toBe("2");
  expect(documents.rule(".fileCell", compact)["grid-column"]).toBe("1 / 3");
  expect(documents.rule(".actionCell", compact)["grid-column"]).toBe("3");
});

it("keeps KKR row labels when the table header is visually hidden", () => {
  const summary = readCss(`${pages}/KkrSummary.module.css`);
  const compact = "@media (max-width: 670px)";
  expect(summary.rule(".taskTable thead", compact)["clip-path"]).toBe("inset(50%)");
  expect(summary.rule(".taskTable tbody th:first-child", compact)["grid-column"]).toBe("1 / -1");
  expect(summary.rule(".taskTable td::before", compact).content).toBe("attr(data-label)");
});

it("keeps long contact lists scrollable and stacks export controls on phones", () => {
  const dialog = readCss(`${pages}/ContactExport.module.css`);
  const compact = "@media (max-width: 540px)";
  expect(dialog.rule(".list").overflow).toBe("auto");
  expect(dialog.rule(".columns", compact)[columns]).toBe("1fr 1fr");
  expect(dialog.rule(".body > button", compact).width).toBe("100%");
  expect(dialog.rule(".people summary span", compact).float).toBe("none");
});

it("keeps long tour content scrollable and dialog actions accessible on narrow screens", () => {
  const tour = readCss(`${components}/SiteTour.module.css`);
  const changes = readCss(`${components}/UnsavedChanges.module.css`);
  const compact = "@media (max-width: 480px)";
  expect(tour.rule(".panelBody")).toMatchObject({ "min-height": "0", overflow: "auto" });
  expect(tour.rule(".complete .actions button", compact).width).toBe("100%");
  expect(changes.rule(".actions", compact)["flex-direction"]).toBe("column");
  expect(changes.rule(".actions button", compact).width).toBe("100%");
});

it("keeps snow behind the controls and exposes the selected mode in forced colors", () => {
  const winter = readCss(`${components}/WinterPreference.module.css`);
  const highContrast = "@media (forced-colors: active)";
  expect(winter.rule(".snow", "@media screen")).toMatchObject({
    "pointer-events": "none",
    "z-index": "-1",
  });
  const running = winter.rules.filter((rule) => rule.declarations.animation);
  expect(running.map((rule) => rule.scope)).toEqual([
    "@media screen and (prefers-reduced-motion: no-preference)",
  ]);
  expect(winter.rule(".snow", highContrast).display).toBe("none");
  expect(winter.rule('.group button[aria-pressed="true"]', highContrast).outline).toContain(
    "Highlight",
  );
});

it("uses the palette text color on the surface of a contact card", () => {
  const card = readCss(`${components}/../ContactChip/Card.module.css`);
  expect(card.rule(".card")).toMatchObject({
    "background-color": "var(--surface)",
    color: "var(--on-surface)",
  });
});
