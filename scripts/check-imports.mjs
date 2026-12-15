import ts from "typescript";

// Walk source syntax before bundling erases type-only imports.
export function checkImports(file, text, allowed) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  function check(specifier) {
    if (specifier && ts.isStringLiteralLike(specifier) && allowed(specifier.text)) return;
    throw new Error(`${file}: disallowed import ${specifier?.getText(source)}`);
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) check(node.moduleSpecifier);
    } else if (ts.isImportTypeNode(node)) {
      check(node.argument.literal);
    } else if (ts.isExternalModuleReference(node)) {
      check(node.expression);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      check(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
