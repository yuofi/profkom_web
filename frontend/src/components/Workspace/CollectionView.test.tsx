import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CollectionView } from "./CollectionView";
import { moveBadge } from "./useBadgeOrder";

const actions = { openPage: vi.fn(), save: vi.fn(), reorder: vi.fn(), suggest: vi.fn(), support: vi.fn() };
const data = { earned: { start: "2026-01-01" }, visible: ["start"] };

it("keeps the saved order and only offers grips on public earned badges in the owner's collection", () => {
  const mixed = {
    earned: { start: "2026-01-01", delegate: "2026-01-02", kkr: "2026-01-03" },
    visible: ["kkr", "start"], goals: { machine: 100 }, scores: { machine: 68 },
  };
  const html = renderToStaticMarkup(<CollectionView own full data={mixed} {...actions}/>);
  expect(html.match(/data-grip=/g)).toHaveLength(2);
  expect(html.indexOf("Теперь всё понятно")).toBeLessThan(html.indexOf("Первые шаги"));
  expect(html).toMatch(/Первые шаги.*Скрыты из профиля.*Есть минутка.*Ещё не получены.*Машина/);
  expect(html).toContain('value="68"');
  const profile = renderToStaticMarkup(<CollectionView own full={false} data={mixed} {...actions}/>);
  const guest = renderToStaticMarkup(<CollectionView own={false} full data={mixed} {...actions}/>);
  for (const view of [profile, guest]) {
    expect(view).not.toMatch(/data-grip=|Есть минутка|Машина|Ещё не получены/);
  }
});

it("moves badges through the showcase boundary without mutating the saved order", () => {
  const original = Array.from({ length: 14 }, (_, index) => String(index));
  const promoted = moveBadge(original, 12, 0);
  expect(promoted.slice(0, 12)).toEqual(["12", ...original.slice(0, 11)]);
  expect(promoted.slice(12)).toEqual(["11", "13"]);
  expect(moveBadge(promoted, 0, 12)).toEqual(original);
  expect(moveBadge(promoted, 0, 11).slice(12)).toEqual(promoted.slice(12));
});

it("keeps locked secrets out of the visible catalogue, including labels and image URLs", () => {
  const html = renderToStaticMarkup(<CollectionView own full data={data} {...actions}/>);
  expect(html).toContain("Все · 19");
  expect(html).toContain("Скрытая ачивка");
  expect(html).not.toMatch(/night.jpg|duck.jpg|hunter.jpg|Ночной дозор|Что за утка|Охотник/);
});

it("shows only the public shelf to a visitor", () => {
  const html = renderToStaticMarkup(<CollectionView own={false} full data={data} {...actions}/>);
  expect(html).toContain("Первые шаги");
  expect(html).not.toMatch(/Скрытая ачивка|Предложить ачивку|Есть минутка|Ещё одну|delegate\.jpg|reliable\.jpg/);
});

it("keeps previously earned task badges under their new titles", () => {
  const earned = { reliable: "2026-01-01", delegate: "2026-01-02" };
  const html = renderToStaticMarkup(<CollectionView own full={false} data={{earned, visible: Object.keys(earned)}} {...actions}/>);
  expect(html).toContain("Ещё одну — и спать");
  expect(html).toContain("Есть минутка?");
  expect(html).toContain("/achievements/reliable.jpg");
  expect(html).toContain("/achievements/delegate.jpg");
});
