import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CollectionView } from "./CollectionView";

const actions = { openPage: vi.fn(), save: vi.fn(), suggest: vi.fn(), support: vi.fn() };
const data = { earned: { start: "2026-01-01" }, visible: ["start"] };

it("keeps locked secrets out of the visible catalogue, including labels and image URLs", () => {
  const html = renderToStaticMarkup(<CollectionView own full data={data} {...actions}/>);
  expect(html).toContain("Все · 19");
  expect(html).toContain("Скрытая ачивка");
  expect(html).not.toMatch(/night.jpg|duck.jpg|hunter.jpg|Ночной дозор|Что за утка|Охотник/);
});

it("shows only the public shelf to a visitor", () => {
  const html = renderToStaticMarkup(<CollectionView own={false} full data={data} {...actions}/>);
  expect(html).toContain("Первые шаги");
  expect(html).not.toMatch(/Скрытая ачивка|Предложить ачивку|Делегатор/);
});
