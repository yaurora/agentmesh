// PA-07. Only run from check-paseo-release.sh with a disposable daemon home.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { verifyInstallation } from "./paseo-build.mjs";

const [scenario, candidate, remote, previous, target] = process.argv.slice(2);
const home = process.env.PASEO_HOME;
const id = "agentmesh";
assert.match(previous, /^[a-f0-9]{40}$/);
assert.match(target, /^[a-f0-9]{40}$/);
assert.notEqual(previous, target);
assert.ok(scenario === "clean" || scenario === "upgrade");
assert.equal(home, join(process.env.HOME, scenario, "paseo"));

function plugin(...args) {
  return JSON.parse(execFileSync("paseo", ["plugin", ...args, "--home", home, "--json"],
    { encoding: "utf8", timeout: 120_000 }));
}

function installed(expected) {
  const rows = plugin("ls", id);
  assert.equal(rows.length, 1, "Expected a single plugin in the isolated home");
  const [row] = rows;
  assert.equal(row.id, id);
  assert.equal(row.status, "running");
  assert.equal(row.source, "git");
  assert.equal(row.remote, remote);
  assert.equal(row.commit, expected);
  return row.path;
}

function preview(revision, outcome) {
  const rows = plugin("update", id, "--check");
  assert.equal(rows.length, 1);
  const [offer] = rows;
  assert.equal(offer.id, id);
  assert.equal(offer.outcome, outcome);
  assert.equal(offer.current.currentRevision, revision);
  assert.equal(offer.target.commit, target);
}

function verifyActive(since) {
  installed(target);
  const result = verifyInstallation(candidate, home, since);
  assert.equal(result.status, "match", "Running build does not match the verified candidate");
  console.log(JSON.stringify({ ...result, distribution: target }));
}

if (scenario === "clean") {
  const since = Date.now();
  plugin("install", remote);
  verifyActive(since);
  const reload = Date.now();
  plugin("reload", id);
  verifyActive(reload);
} else {
  const settings = join(home, "plugin-settings", id, "mesh.json");
  const links = join(home, "plugins", id, "peer-links.json");
  const read = path => JSON.parse(readFileSync(path, "utf8"));
  const policy = read(settings);
  const grants = read(links);
  const preserved = () => {
    assert.deepEqual(read(settings), policy);
    assert.deepEqual(read(links), grants);
  };
  const before = Date.now();
  plugin("install", remote, "--ref", previous);
  const oldPath = installed(previous);
  const prior = verifyInstallation(oldPath, home, before);
  assert.equal(prior.status, "match", "Could not establish the previous running build");
  preserved();
  preview(previous, "update");

  // The CLI requires a terminal for a real decline. Piping "n" just raises
  // "Confirmation required" and does not exercise the decline path.
  const declined = execFileSync("python3", ["-c", `
import os, pty, subprocess, sys
master, slave = pty.openpty()
os.write(master, b"n\\n")
subprocess.run(sys.argv[1:], stdin=slave, check=True, timeout=120)
`, "paseo", "plugin", "update", id, "--home", home], { encoding: "utf8" });
  assert.match(declined, /declined/i);
  assert.equal(installed(previous), oldPath);
  assert.deepEqual(verifyInstallation(oldPath, home, before), prior, "Declining changed the running build");
  preserved();

  // Approve only the exact commit that was offered, even if HEAD moves.
  const since = Date.now();
  const [update] = plugin("update", id, "--ref", target);
  assert.equal(update.outcome, "updated");
  verifyActive(since);
  preserved();
  preview(target, "current");
  console.log(JSON.stringify({ previous, target, declined: true, preserved: true, current: true }));
}
