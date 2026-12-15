import { readFileSync, readdirSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

/** Inspect the emitted CommonJS and declarations, after workspace aliases have been resolved. */
function imports(file) {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
  );
  const names = new Set();
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require"
    ) {
      const first = node.arguments[0];
      if (!first || !ts.isStringLiteral(first))
        throw new Error(`Dynamic require in ${file}`);
      names.add(first.text);
    }
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      names.add(node.moduleSpecifier.text);
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      names.add(node.argument.literal.text);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return names;
}

export function verifyPackage(folder, manifest) {
  const dist = join(folder, "dist");
  const files = new Set(
    readdirSync(dist, { recursive: true })
      .filter(
        (name) =>
          name.endsWith(".js") ||
          name.endsWith(".d.ts") ||
          name.endsWith(".json"),
      )
      .map((name) => join(dist, name)),
  );
  const dependencies = Object.keys({
    ...manifest.dependencies,
    ...manifest.peerDependencies,
  });
  const visiting = new Set();
  const checked = new Set();
  function inspect(file) {
    if (!files.has(file)) throw new Error(`Missing package file: ${file}`);
    if (file.endsWith(".json") || checked.has(file)) return;
    if (visiting.has(file)) {
      const path = [...visiting, file].map((item) => relative(dist, item));
      throw new Error(`Circular import: ${path.join(" -> ")}`);
    }
    visiting.add(file);
    for (const name of imports(file)) {
      if (isBuiltin(name)) continue;
      if (!name.startsWith(".")) {
        if (
          !dependencies.some(
            (dep) => name === dep || name.startsWith(dep + "/"),
          )
        ) {
          throw new Error(`Undeclared import ${name} in ${file}`);
        }
        continue;
      }
      const target = file.endsWith(".d.ts")
        ? resolve(dirname(file), name + ".d.ts")
        : createRequire(file).resolve(name);
      if (!target.startsWith(dist + sep))
        throw new Error(`Import outside package: ${name}`);
      inspect(target);
    }
    visiting.delete(file);
    checked.add(file);
  }
  inspect(resolve(folder, manifest.main));
  inspect(resolve(folder, manifest.types));
  for (const file of files) inspect(file);
}
