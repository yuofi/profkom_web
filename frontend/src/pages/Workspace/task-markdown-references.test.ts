import { expect, it } from "vitest";
import {
  addCommentMention,
  changeCommentMentionBody,
  newCommentMentionDraft,
  quoteComment,
} from "./commentMentionDraft";
import { inlineImageIds, removeInlineImages } from "./taskInlineImages";

const image = "![Схема](file:file-123)";
const profile = "[Имя](/contacts/42)";
function reply(body: string) {
  return quoteComment({
    author: { user_id: 1, display_name: "Тест", avatar_url: null },
    content: { format: "markdown", body },
    attachments: [],
  });
}

it.each([
  ["inline", `\`${image} ${profile}\``],
  ["backticks", `\`\`\`md\n${image} ${profile}\n\`\`\``],
  ["tilde", `~~~\n${image} ${profile}\n~~~`],
  ["indent", `    ${image} ${profile}`],
  ["math", `$${image} ${profile}$`],
  ["escaped", `\\${image} \\${profile}`],
])("keeps literal Markdown in %s intact when replying and removing files", (_, example) => {
  expect([...inlineImageIds(example)]).toEqual([]);
  expect(removeInlineImages(example, ["file-123"])).toBe(example);
  expect(reply(example)).toBe(`> **Тест**\n>\n> ${example.replaceAll("\n", "\n> ")}`);
});

it("only edits actual links next to code, a previous reply and multibyte characters", () => {
  const example = `\`${image} ${profile}\``;
  const source = `> Устарело\r\n\r\n📷 ${image} ${profile} ${example} ![](file:file-456)`;
  expect([...inlineImageIds(source)]).toEqual(["file-123", "file-456"]);
  expect(removeInlineImages(source, ["file-123"])).toBe(source.replace(image, ""));
  expect(reply(source)).toBe(`> **Тест**\n>\n> 📷 Изображение: Схема Имя ${example} Изображение`);
});

it("keeps Markdown escaping in captions and contact names", () => {
  const source = String.raw`![a\]b](file:temp-a) [А\[Б\]](/contacts/123)`;
  expect([...inlineImageIds(source)]).toEqual(["temp-a"]);
  expect(reply(source)).toContain(String.raw`Изображение: a\]b А\[Б\]`);
});

it("does not keep a pending mention inside a quoted code block or formula", () => {
  const author = { user_id: 42, display_name: "Имя", avatar_url: null };
  const draft = addCommentMention(newCommentMentionDraft(), author);
  expect(draft.pending).toHaveLength(1);
  for (const body of [`> ~~~\n> ${profile}\n> ~~~`, `$${profile}$`]) {
    expect(changeCommentMentionBody(draft, body).pending).toEqual([]);
  }
  expect(changeCommentMentionBody(draft, `**${profile}**`).pending).toHaveLength(1);
});

it("does not reattach an image wrapped in a profile link when replying", () => {
  expect(reply(`[${image}](/contacts/42)`)).toBe("> **Тест**\n>\n> Изображение: Схема");
});
