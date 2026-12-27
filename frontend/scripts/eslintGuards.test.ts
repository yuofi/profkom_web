import { resolve } from "node:path";
import { ESLint } from "eslint";
import { expect, it } from "vitest";

const cwd = resolve(__dirname, "..");
const lint = async (filePath: string, code: string) =>
  (
    await new ESLint({ cwd }).lintText(code, { filePath: resolve(cwd, filePath) })
  )[0].messages.filter((message) => message.ruleId === "no-restricted-properties");

it("GL-04: app code cannot call randomUUID directly, only through createClientId", async () => {
  for (const code of [
    "export const id = crypto.randomUUID();\n",
    "export const id = window.crypto.randomUUID();\n",
    "export const id = globalThis.crypto?.randomUUID();\n",
  ])
    expect(await lint("src/pages/Workspace/Example.tsx", code)).toHaveLength(1);
  expect(
    await lint("src/utils/clientId.ts", "export const id = crypto.randomUUID();\n"),
  ).toHaveLength(0);
  expect(
    await lint("src/pages/Workspace/Example.test.tsx", "export const id = crypto.randomUUID();\n"),
  ).toHaveLength(0);
}, 30_000);

const review = new ESLint({ cwd, overrideConfigFile: "eslint.readability.config.js" });

async function reviewMessages(code: string, filePath = "src/pages/Workspace/Example.tsx") {
  const [result] = await review.lintText(code, { filePath: resolve(cwd, filePath) });
  return result.messages.map(({ ruleId, severity }) => [ruleId, severity]);
}

it("warns above complexity 15 or nesting depth 4 without blocking a review", async () => {
  const branches = (count: number) =>
    `export function score(n: number) { ${"if (n) n--;".repeat(count)} return n; }`;
  const nested = (depth: number) => {
    const body = "if (n) {".repeat(depth) + "n--;" + "}".repeat(depth);
    return `export function score(n: number) { ${body} return n; }`;
  };

  expect(await reviewMessages(branches(14))).toEqual([]);
  expect(await reviewMessages(branches(15))).toEqual([["complexity", 1]]);
  expect(await reviewMessages(nested(4))).toEqual([]);
  expect(await reviewMessages(nested(5))).toEqual([["max-depth", 1]]);
  expect(await reviewMessages(nested(5), "src/example.test.ts")).toEqual([]);
  expect(await reviewMessages("export const id = crypto.randomUUID();")).toEqual([
    ["no-restricted-properties", 2],
  ]);
});
