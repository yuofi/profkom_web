import { expect, it } from "vitest";
import type { JournalDocument, JournalRender } from "../../utils/api/journal";
import { checkedJournalRender, validJournalDocument } from "./journalPolicy";

function journal(...blockCounts: number[]): JournalDocument {
  return {
    version: 1,
    eyebrow: "",
    intro: "",
    cover: null,
    sections: blockCounts.map((count, section) => ({
      id: `section-${section}`,
      label: "",
      title: "Раздел",
      blocks: Array.from({ length: count }, (_, index) => ({
        id: `block-${section}-${index}`,
        type: "text",
        body: "",
      })),
    })),
  };
}

it.each(["poster", "note"])(
  "rejects a %s tone wrapped in an array even in matching source and render",
  (kind) => {
    const document = journal(1);
    const poster = {
      kind: "poster",
      eyebrow: "",
      title: "Гайд",
      caption: "",
      tone: "mint",
    } as const;
    const note = { id: "hint", type: "note", title: "", body: "Текст", tone: "info" } as const;
    document.cover = poster;
    document.sections[0].blocks[0] = note;
    const render: JournalRender = {
      schema_version: 2,
      policy_version: 1,
      source_hash: "a".repeat(64),
      document,
      legacy: [],
      diagnostics: [],
      file_ids: [],
      image_file_ids: [],
    };
    const check = () =>
      checkedJournalRender({ format: "journal-v1", body: JSON.stringify(document), render });
    expect(check()).toBe(render);

    const target = kind === "poster" ? poster : note;
    Object.assign(target, { tone: [target.tone] });
    expect(validJournalDocument(document)).toBe(false);
    expect(check()).toBeNull();
  },
);

it("enforces section, per-section block and document-wide block limits independently", () => {
  expect(validJournalDocument(journal())).toBe(false);
  expect(validJournalDocument(journal(0))).toBe(false);
  expect(validJournalDocument(journal(...Array(20).fill(1)))).toBe(true);
  expect(validJournalDocument(journal(...Array(21).fill(1)))).toBe(false);
  expect(validJournalDocument(journal(21))).toBe(false);
  expect(validJournalDocument(journal(20, 20, 20))).toBe(true);
  expect(validJournalDocument(journal(20, 20, 20, 1))).toBe(false);
});

it("supports forward section links, never block links, and reserves all ids across sections", () => {
  const document = journal(1, 1);
  const first = document.sections[0].blocks[0];
  const last = document.sections[1].blocks[0];
  document.intro = "[Дальше](#section-1)";
  expect(validJournalDocument(document)).toBe(true);
  document.sections[1].blocks[0] = { ...last, type: "text", body: "[Блок](#block-0-0)" };
  expect(validJournalDocument(document)).toBe(false);
  document.sections[1].blocks[0] = last;
  first.id = last.id;
  expect(validJournalDocument(document)).toBe(false);
  first.id = document.sections[1].id;
  expect(validJournalDocument(document)).toBe(false);
});

it("scopes option ids to a switcher but checks links even in the last hidden option", () => {
  const document = journal(2);
  const options = [
    { id: "one", label: "Первый", body: "" },
    { id: "two", label: "Второй", body: "" },
  ];
  document.sections[0].blocks = ["first", "second"].map((id) => ({
    id,
    type: "switcher",
    title: "Выбор",
    options: structuredClone(options),
  }));
  const second = document.sections[0].blocks[1];
  if (second.type !== "switcher") throw new Error("Missing switcher");
  expect(validJournalDocument(document)).toBe(true);
  second.options[1].id = "one";
  expect(validJournalDocument(document)).toBe(false);
  second.options[1] = { ...options[1], body: "[Ошибка](#missing)" };
  expect(validJournalDocument(document)).toBe(false);
});

it("counts repeated images across the cover, image blocks and collapsed Markdown", () => {
  const document = journal(2);
  const image = { file_id: "file-photo", alt: "Фото", caption: "", width: 1, height: 4096 };
  document.cover = { kind: "image", ...image };
  const extra = "![Фото](file:file-photo)\n\n";
  const details = { id: "more", type: "disclosure", title: "Ещё", body: extra.repeat(18) } as const;
  document.sections[0].blocks = [
    { id: "photo", type: "image", ...image, collapsed: true },
    details,
  ];
  expect(validJournalDocument(document)).toBe(true);
  document.sections[0].blocks[1] = { ...details, body: details.body + extra };
  expect(validJournalDocument(document)).toBe(false);
});

it("measures regular Markdown in Unicode code points and imported text in UTF-8 bytes", () => {
  const document = journal(1);
  const blocks = document.sections[0].blocks;
  const body = "🌿".repeat(8192);
  blocks[0] = { id: "text", type: "text", body };
  expect(validJournalDocument(document)).toBe(true);
  blocks[0] = { id: "text", type: "text", body: body + "!" };
  expect(validJournalDocument(document)).toBe(false);
  const imported = "я".repeat(64 * 1024);
  blocks[0] = { id: "old", type: "legacy", body: imported };
  expect(validJournalDocument(document)).toBe(true);
  blocks[0] = { id: "old", type: "legacy", body: imported + "!" };
  expect(validJournalDocument(document)).toBe(false);
});
