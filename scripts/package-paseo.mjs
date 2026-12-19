import { buildSync } from "esbuild";
import { artifactDigest, serverEntry, sourceRevision } from "./paseo-build.mjs";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, resolve } from "node:path";

const src = resolve("packages/paseo-plugin");
const out = resolve(process.argv[2] ?? "dist/paseo");
if (!process.argv[2]) rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
if (readdirSync(out).length) throw new Error("Choose an empty package directory.");

const { name, version } = JSON.parse(readFileSync(join(src, "package.json"), "utf8"));
const { description } = JSON.parse(readFileSync(join(src, "paseo-plugin.json"), "utf8"));
const files = ["OVERVIEW.md", "paseo-plugin.json", "index.client.tsx", "client", "shared"];
if (existsSync(join(src, "assets"))) files.push("assets");
for (const file of files) cpSync(join(src, file), join(out, file), { recursive: true });

cpSync(join(out, "OVERVIEW.md"), join(out, "README.md"));

// Keep runtime modules under server/. Paseo supplies its SDK and Zod at load time.
const provided = ["@getpaseo/plugin", "@getpaseo/plugin/server", "zod"];
const revision = sourceRevision();
const bundle = buildSync({
  define: { __AGENTMESH_BUILD__: JSON.stringify({ version, revision }) },
  entryPoints: [join(src, "index.server.ts")], outfile: join(out, "server/agentmesh.js"),
  platform: "node", target: "node22", format: "esm", bundle: true, metafile: true,
  external: provided, legalComments: "inline", minifyWhitespace: true,
});
for (const output of Object.values(bundle.metafile.outputs)) {
  for (const { path } of output.imports) {
    if (!isBuiltin(path) && !provided.includes(path)) throw new Error("Unbundled runtime module: " + path);
  }
}
const write = (file, data) => writeFileSync(join(out, file), JSON.stringify(data, null, 2) + "\n");
write("package.json", {
  name, version, description, files: [...files, "index.server.ts", "server", "npm-shrinkwrap.json"],
  repository: { type: "git", url: "git+https://github.com/yaurora/agentmesh.git" },
});
write("npm-shrinkwrap.json", { name, version, lockfileVersion: 3, requires: true, packages: { "": { name, version } } });
const build = { revision, version, sha256: artifactDigest(out, "index.server.ts") };
writeFileSync(join(out, "index.server.ts"), serverEntry(build));
console.log(JSON.stringify(build));
