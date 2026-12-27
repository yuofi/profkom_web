import { readFileSync } from "node:fs";
import { parse } from "postcss";

type Rule = {
  scope: string;
  selector: string;
  declarations: Record<string, string>;
};

const selectorKey = (text: string) =>
  text
    .trim()
    .replace(/\s*>\s*/g, ">")
    .replace(/,\s*/g, ", ");
const scopeKey = (text: string) => text.replace(/([:,])\s*/g, "$1 ");

// Inspect the exact selector in its own media/container query. A desktop rule
// must never satisfy a mobile assertion, even if both use the same selector.
export function readCss(file: string) {
  const root = parse(readFileSync(file, "utf8"), { from: file });
  const rules: Rule[] = [];

  root.walkRules((node) => {
    const parent = node.parent;
    const scope = parent?.type === "atrule" ? scopeKey(`@${parent.name} ${parent.params}`) : "";
    const declarations: Record<string, string> = {};
    for (const child of node.nodes) {
      if (child.type !== "decl") continue;
      let value = child.value;
      if (child.prop.startsWith("grid-")) {
        value = value.replace(/,\s*/g, ", ").replace(/\s*\/\s*/g, " / ");
      }
      if (child.prop === "opacity") value = value.replace(/^\./, "0.");
      declarations[child.prop] = child.important ? `${value} !important` : value;
    }
    for (const selector of node.selectors) {
      rules.push({ scope, selector: selectorKey(selector), declarations });
    }
  });

  function rule(selector: string, scope = "") {
    const target = selectorKey(selector);
    const context = scopeKey(scope);
    const matches = rules.filter((row) => row.selector === target && row.scope === context);
    if (!matches.length) throw new Error(`Missing ${scope} ${selector} in ${file}`);
    // The same selector can be extended in a later rule in the same scope.
    return Object.assign({}, ...matches.map((row) => row.declarations)) as Record<string, string>;
  }

  return { rule, rules };
}
