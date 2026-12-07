import type { Blockquote, Root } from "mdast";

/** Match standalone Markdown markers without rewriting source offsets used by
 * checklist edits and guide anchors. Code and HTML nodes stay untouched. */
export function remarkDisclosure({ source }: { source: string }) {
  return (tree: Root) => {
    const result: Root["children"] = [];
    let opening: { index: number; title: string } | undefined;
    let nested = 0;
    for (const node of tree.children) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const marker = node.type === "paragraph" && start !== undefined && end !== undefined
        ? source.slice(start, end)
        : "";
      const title = /^:::cut(?:[ \t]+([^\r\n]+))?[ \t]*$/.exec(marker);
      if (title) {
        if (opening) nested += 1;
        else opening = { index: result.length, title: title[1]?.trim() || "Подробнее" };
      } else if (opening && /^:::[ \t]*$/.test(marker)) {
        if (nested) nested -= 1;
        else {
          const children = result.splice(opening.index + 1) as Blockquote["children"];
          result[opening.index] = {
            type: "blockquote",
            data: { hName: "details", hProperties: { "data-markdown-cut": true } },
            children: [
              { type: "paragraph", data: { hName: "summary" }, children: [{ type: "text", value: opening.title }] },
              ...children,
            ],
          };
          opening = undefined;
          continue;
        }
      }
      result.push(node);
    }
    tree.children = result;
  };
}

export function disclosurePlugins(source: string): [typeof remarkDisclosure, { source: string }][] {
  return source.includes(":::cut") ? [[remarkDisclosure, { source }]] : [];
}
