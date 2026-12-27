import { expect, it } from "vitest";
import { validGuideRender } from "./guideEmbedPolicy";

function element(tag: string, attrs: Record<string, unknown> = {}) {
  return { tag, attrs, text: "", children: [] };
}

const image = element("img", { src: "file:file-1", alt: "Схема", width: 1, height: 4096 });
const render = (...groups: unknown[][]) => ({
  schema_version: 1,
  policy_version: 1,
  source_hash: "f".repeat(64),
  file_ids: ["file-1"],
  diagnostics: [],
  blocks: groups.map((nodes, i) => ({ id: `item-${i}`, text: "", source: "", nodes })),
});

it("checks each attribute against its own element, including numeric boundaries", () => {
  for (const [tag, attrs] of [
    ["th", { scope: "row", colspan: 1, rowspan: 20 }],
    ["td", { colspan: 20 }],
    ["ol", { start: -999 }],
    ["li", { value: 9999 }],
    ["a", { href: "/materials/id" }],
    ["h6", { anchor: "section-1" }],
  ] as const) {
    expect(validGuideRender(render([element(tag, attrs)]))).toBe(true);
    expect(validGuideRender(render([element("p", attrs)]))).toBe(false);
  }
  for (const node of [
    element("td", { scope: "row" }),
    element("ol", { start: -1000 }),
    element("li", { value: 10000 }),
    element("th", { colspan: 21 }),
    element("h3"),
    element("a"),
    element("img", { ...image.attrs, height: 4097 }),
    { ...image, children: [element("br")] },
  ])
    expect(validGuideRender(render([node]))).toBe(false);
});

it("applies image and node limits locally and across all blocks", () => {
  const full = [...Array(4).fill(image), ...Array(296).fill(element("p"))];
  const five = Array(5).fill(full);
  expect(validGuideRender(render(...five))).toBe(true);
  expect(validGuideRender(render(...five, [element("br")]))).toBe(false);
  expect(validGuideRender(render([...full, element("br")]))).toBe(false);
  expect(validGuideRender(render(Array(5).fill(image)))).toBe(false);
  expect(validGuideRender(render(...Array(6).fill(Array(4).fill(image))))).toBe(false);
});

it("only accepts string scope values in the wire format", () => {
  expect(validGuideRender(render([element("th", { scope: ["row"] })]))).toBe(false);
});
