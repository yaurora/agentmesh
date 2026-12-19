import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const workflow = parse(readFileSync(".github/workflows/publish-paseo.yml", "utf8"));

test("every push to main automatically triggers the release workflow and only main can publish", () => {
  assert.deepEqual(workflow.on, { push: { branches: ["main"] } });
  assert.equal(workflow.jobs.publish.if, "github.event_name == 'push' && github.ref == 'refs/heads/main'");
});

// Run the actual publication step against a disposable file-only remote.
test("only a verified, current source can advance the exact distribution it tested", {
  skip: process.platform === "win32" && "publication runs on Linux",
}, t => {
  const { jobs } = workflow;
  assert.equal(jobs.publish.needs, "verify");
  const publish = jobs.publish.steps.at(-1).run;
  const root = mkdtempSync(join(tmpdir(), "mesh-publish-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file",
    GITHUB_REF: "refs/heads/main", GITHUB_OUTPUT: join(root, "outputs") };
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  const remote = join(root, "origin.git");
  git("init", "-q", "--bare", "--initial-branch=paseo-plugin", remote);
  git("init", "-q", "-b", "paseo-plugin", "work");
  const cwd = join(root, "work");
  const work = (...args) => git("-C", cwd, ...args);
  work("remote", "add", "origin", remote);
  work("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "previous");
  const previous = work("rev-parse", "HEAD");
  work("push", "-q", "origin", "HEAD:refs/heads/paseo-plugin", "HEAD:" + env.GITHUB_REF);
  const run = extra => {
    work("reset", "-q", "--hard", previous);
    writeFileSync(join(cwd, "plugin"), "candidate");
    return spawnSync("bash", ["-c", publish], { cwd, env: { ...env, ...extra }, encoding: "utf8" });
  };
  const published = () => git("-C", remote, "rev-parse", "HEAD");
  writeFileSync(join(cwd, "plugin"), "candidate");
  work("add", "plugin");
  const tree = work("write-tree");
  Object.assign(env, { VERIFIED_TREE: tree, PREVIOUS: previous, GITHUB_SHA: previous });
  const wrong = "0".repeat(40);
  for (const mismatch of [{ VERIFIED_TREE: wrong }, { PREVIOUS: wrong }]) {
    assert.notEqual(run(mismatch).status, 0);
    assert.equal(published(), previous);
  }
  assert.equal(run({ GITHUB_SHA: wrong }).status, 0);
  assert.equal(published(), previous);
  const result = run({});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git("-C", remote, "rev-parse", "HEAD^{tree}"), tree);
  assert.equal(readFileSync(env.GITHUB_OUTPUT, "utf8").trim(), "published=" + published());
});
