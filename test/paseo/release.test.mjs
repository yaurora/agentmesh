import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { artifactDigest, checkBuild, serverEntry } from "../../scripts/paseo-build.mjs";

test("standalone release packs all runtime entries without a workspace or lifecycle scripts", t => {
  const cwd = mkdtempSync(join(tmpdir(), "mesh-pack-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const build = JSON.parse(execFileSync(process.execPath, [resolve("scripts/package-paseo.mjs"), cwd]));
  const read = file => readFileSync(join(cwd, file), "utf8");
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.name, "@agentmesh/paseo");
  assert.equal(build.version, pkg.version);
  assert.equal(read("README.md"), read("OVERVIEW.md"));
  assert.match(build.revision, /^[a-f0-9]{40}(-dirty)?$/);
  assert.equal(read("index.server.ts"), serverEntry(build));
  const installed = mkdtempSync(join(tmpdir(), "mesh-installed-"));
  t.after(() => rmSync(installed, { recursive: true, force: true }));
  cpSync(cwd, installed, { recursive: true });
  const message = "agentmesh-build " + JSON.stringify(build);
  assert.equal(checkBuild(cwd, installed, message).status, "match");
  assert.equal(checkBuild(cwd, installed, undefined).status, "unknown");
  assert.equal(checkBuild(cwd, installed, "agentmesh-build {}").status, "unknown");
  rmSync(join(installed, "client", "mesh-screen.tsx"));
  assert.equal(checkBuild(cwd, installed, message).status, "mismatch");
  const stale = { ...build, sha256: artifactDigest(installed, "index.server.ts") };
  writeFileSync(join(installed, "index.server.ts"), serverEntry(stale));
  assert.equal(checkBuild(cwd, installed, "agentmesh-build " + JSON.stringify(stale)).status, "mismatch");
  cpSync(cwd, installed, { recursive: true });
  assert.equal(checkBuild(cwd, installed, "agentmesh-build " + JSON.stringify(stale)).status, "mismatch");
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

test("a Git install verifies the checkout payload independently of local Git metadata", t => {
  const root = mkdtempSync(join(tmpdir(), "mesh-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const candidate = join(root, "package");
  const checkout = join(root, "checkout");
  mkdirSync(candidate);
  writeFileSync(join(candidate, "index.client.tsx"), "original");
  const build = { version: "1.0.0", revision: "a".repeat(40), sha256: artifactDigest(candidate) };
  writeFileSync(join(candidate, "index.server.ts"), serverEntry(build));
  const message = "agentmesh-build " + JSON.stringify(build);
  cpSync(candidate, checkout, { recursive: true });
  execFileSync("git", ["init", "-q", checkout]);
  assert.equal(checkBuild(candidate, checkout, message).status, "match");
  writeFileSync(join(checkout, "index.client.tsx"), "different");
  assert.equal(checkBuild(candidate, checkout, message).status, "mismatch");
});
