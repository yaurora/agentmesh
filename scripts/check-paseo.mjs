import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { buildSync } from "esbuild";
import { checkImports } from "./check-imports.mjs";

const root = resolve("packages/paseo-plugin");
const entries = { client: "index.client.tsx", server: "index.server.ts" };
const shared = ["@getpaseo/plugin", "zod"];
const allowed = {
  shared,
  client: [...shared, "@getpaseo/plugin/client", "@getpaseo/plugin/client/ui", "react",
    "react/jsx-runtime", "react-native", "@tanstack/react-query"],
  server: [...shared, "@getpaseo/plugin/server", "@agentmesh/core", "@getpaseo/client"],
};
const local = file => relative(root, file).split(sep).join("/");
const dom = /document\.|window\.|localStorage|navigator\.|<(div|span|p|a|button|input|textarea|select|option|form|label|img|svg|path|canvas|video|audio|ul|ol|li|h[1-6]|table|thead|tbody|tr|td|th|section|article|header|footer|main|nav|aside|pre|code|strong|em|br|hr)[ />]|<\/[a-z]+>|className=|onClick=/;

for (const file of ts.sys.readDirectory(root, [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"], ["dist", "node_modules"])) {
  const path = local(file);
  const area = path === entries.client ? "client" : path === entries.server ? "server" : path.split("/")[0];
  if (!Object.hasOwn(allowed, area)) throw new Error(`${path}: unexpected plugin module`);
  const text = readFileSync(file, "utf8");
  if (area !== "server" && path !== "client/web.ts" && dom.test(text)) {
    throw new Error(`${path}: DOM usage outside client/web.ts`);
  }
  checkImports(file, text, name => {
    if (!name.startsWith(".")) return allowed[area].includes(name) || (area === "server" && isBuiltin(name));
    const target = local(resolve(dirname(file), name));
    return target.startsWith("shared/") || target.startsWith(area + "/");
  });
}

// Resolve each local graph independently. Paseo supplies external modules at runtime.
for (const [area, entry] of Object.entries(entries)) {
  buildSync({
    entryPoints: [resolve(root, entry)], bundle: true, write: false, packages: "external",
    platform: area === "client" ? "browser" : "node", jsx: "automatic",
  });
}
