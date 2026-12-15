import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, resolve, sep } from "node:path";
import { checkImports } from "./check-imports.mjs";
import ts from "typescript";

// Allow only host-independent data parsers in core. Check syntax even when a host
// package is hoisted, the import is type-only, or TypeScript would erase it.
const root = resolve("packages/mesh-core");
const files = ts.sys.readDirectory(root, [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"], ["dist", "node_modules"]);
if (!files.some(file => resolve(file).startsWith(resolve(root, "src") + sep))) {
  throw new Error(`No core sources found under ${root}/src`);
}
for (const file of files) {
  checkImports(file, readFileSync(file, "utf8"), name => {
    if (isBuiltin(name) || name === "yaml" || name === "zod") return true;
    if (name === "node-forge" && resolve(file).startsWith(resolve(root, "test") + sep)) return true;
    return name.startsWith(".") && resolve(dirname(file), name).startsWith(root + sep);
  });
}
