import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { transform } from "lightningcss";
import ts from "typescript";
import { expect, it } from "vitest";

// Vite types a CSS module as a string dictionary, including keys it doesn't export.
// Resolve the imported binding so that e.g. a callback parameter named "s" is ignored.
it("uses existing CSS module exports for static class names", () => {
  const root = resolve(__dirname, "..");
  const files = ts.sys.readDirectory(root, [".ts", ".tsx"], ["**/*.test.*", "**/*.d.ts"]);
  const program = ts.createProgram(files, { noResolve: true, noLib: true, types: [] });
  const checker = program.getTypeChecker();
  const classes = new Map<string, Set<string>>();
  const missing: string[] = [];

  function exportsOf(file: string) {
    const cached = classes.get(file);
    if (cached) return cached;
    const css = transform({ filename: file, code: readFileSync(file), cssModules: true });
    const names = new Set(Object.keys(css.exports ?? {}));
    classes.set(file, names);
    for (const { composes } of Object.values(css.exports ?? {})) {
      for (const ref of composes) {
        if (ref.type !== "dependency") continue;
        const target = resolve(dirname(file), ref.specifier);
        if (!exportsOf(target).has(ref.name)) {
          missing.push(`${relative(root, file)}: composes ${ref.name} from ${ref.specifier}`);
        }
      }
    }
    return names;
  }

  for (const source of program.getSourceFiles()) {
    const imports = new Map<ts.Symbol, Set<string>>();
    for (const line of source.statements) {
      if (!ts.isImportDeclaration(line) || !ts.isStringLiteral(line.moduleSpecifier)) continue;
      const name = line.importClause?.name;
      const path = line.moduleSpecifier.text;
      if (!name || !path.endsWith(".module.css")) continue;
      const symbol = checker.getSymbolAtLocation(name);
      if (symbol) imports.set(symbol, exportsOf(resolve(dirname(source.fileName), path)));
    }

    function visit(node: ts.Node) {
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const symbol = checker.getSymbolAtLocation(node.expression);
        const names = symbol && imports.get(symbol);
        if (names && !names.has(node.name.text)) {
          missing.push(`${relative(root, source.fileName)}: ${node.getText(source)}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    if (imports.size) visit(source);
  }
  expect(classes.size).toBeGreaterThan(0);
  expect(missing).toEqual([]);
});
