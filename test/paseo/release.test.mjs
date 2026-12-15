import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

test("standalone release packs all runtime entries without a workspace or lifecycle scripts", t => {
  const cwd = mkdtempSync(join(tmpdir(), "mesh-pack-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync(process.execPath, [resolve("scripts/package-paseo.mjs"), cwd]);
  const read = file => readFileSync(join(cwd, file), "utf8");
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.name, "@agentmesh/paseo");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.scripts, undefined);
  // A user-level allowlist exported by npm test is invalid as a nested install flag.
  const env = { ...process.env };
  delete env.npm_config_allow_scripts;
  const npm = args => execFileSync(process.execPath, [process.env.npm_execpath, ...args, "--ignore-scripts"], {
    cwd, env, encoding: "utf8",
  });
  npm(["ci", "--omit=dev", "--no-audit"]);
  const [{ files }] = JSON.parse(npm(["pack", "--dry-run", "--json"]));
  const manifest = JSON.parse(read("paseo-plugin.json"));
  for (const path of ["index.server.ts", "index.client.tsx", "paseo-plugin.json", "OVERVIEW.md",
    "server/agentmesh.js", "client/mesh-screen.tsx", "shared/discovery.ts", "npm-shrinkwrap.json",
    ...manifest.media]) {
    assert.ok(files.some(file => file.path === path), path);
  }
  assert.doesNotMatch(read("OVERVIEW.md"), /paseo plugin add|npm i|—|!\[/i);
  assert.doesNotMatch(read("server/agentmesh.js"), /from ["']@agentmesh\/core/);
});
