import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile, symlink, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectMilestones, checkDraft, confirmSource } from "../src/index.js";

test("combined sources need review, changed evidence loses currency and drafting only covers missing paths", async t => {
  const root = await mkdtemp(join(tmpdir(), "milestones-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd: root });
  git("init", "-q");
  const text = "# Business requirements\n## Business goals\n# Product requirements\n";
  await writeFile(join(root, "vision.md"), text);
  await writeFile(join(root, "internals.md"), "# Architecture\n## High-level design\n");
  await writeFile(join(root, "api.test.ts"), "");
  git("add", ".");
  git("commit", "-qm", "First");
  const first = await inspectMilestones(root);
  assert.equal(first.items.find(i => i.id === "brd")?.state, "review");
  assert.equal(first.items.find(i => i.id === "tests")?.verdict, "Results unknown");
  assert.deepEqual(first.items.filter(i => i.state === "missing").map(i => i.id), ["features"]);
  const mapping = confirmSource(first, "brd", "vision.md", [1, 2]);
  assert.throws(() => confirmSource(first, "prd", "../private.md", []));
  const linked = await inspectMilestones(root, [mapping]);
  assert.equal(linked.items[0]?.state, "linked");
  assert.deepEqual(linked.items[0]?.sources[0]?.lines, [1, 2]);
  await assert.rejects(checkDraft(root, linked, ["brd"]));
  assert.deepEqual(await checkDraft(root, linked, ["features"]), ["docs/features.md"]);
  await writeFile(join(root, "vision.md"), text + "New scope");
  git("commit", "-qam", "New revision");
  assert.equal((await inspectMilestones(root, [mapping])).items[0]?.state, "review");
  await assert.rejects(checkDraft(root, linked, ["features"]));
  await rm(join(root, "vision.md"));
  const deleted = await inspectMilestones(root, [mapping]);
  assert.equal(deleted.items[0]?.state, "review");
  assert.deepEqual(deleted.items[0]?.sources, []);
  git("remote", "add", "origin", "git@example.org:team/shop.git");
  const next = await inspectMilestones(root);
  assert.notEqual(deleted.fingerprint, (await inspectMilestones(root, [mapping])).fingerprint);
  assert.equal(next.repositoryId, "example.org/team/shop");
  await import("node:fs/promises").then(fs => fs.mkdir(join(root, "docs")));
  await writeFile(join(root, "docs/features.md"), "Existing work");
  await assert.rejects(checkDraft(root, next, ["features"]));
  assert.equal(await readFile(join(root, "docs/features.md"), "utf8"), "Existing work");
  if (process.platform !== "win32") {
    await symlink("../outside", join(root, "secret.md"));
    await assert.rejects(inspectMilestones(root));
  }
});

test("project standards trace changed implementation to requirements, design and tests without certifying conflicts", async t => {
  const root = await mkdtemp(join(tmpdir(), "checkout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd: root });
  git("init", "-q");
  await import("node:fs/promises").then(fs => fs.mkdir(join(root, ".agents")));
  const standard = join(root, ".agents/delivery.json");
  const milestones = [
    { id: "policy", name: "Retry policy", path: "policy.md", role: "Analyst", criteria: ["Bound retries"], implementation: ["checkout.ts"] },
    { id: "design", name: "Payment design", path: "design.md", role: "Architect", criteria: ["Explain retries"], dependsOn: ["policy"] },
    { id: "cases", name: "Payment checks", path: "payment.test.ts", kind: "tests", role: "QA", criteria: ["No duplicate charges"], dependsOn: ["design"] },
  ];
  await writeFile(standard, JSON.stringify({ version: 1, milestones }));
  await writeFile(join(root, "policy.md"), "REQ-42 retries=1");
  await writeFile(join(root, "checkout.ts"), "// REQ-42\nconst retries = 1;");
  await writeFile(join(root, "payment.test.ts"), "// REQ-42\nassert.equal(retries, 1)");
  git("add", ".");
  git("commit", "-qm", "First");
  const first = await inspectMilestones(root);
  assert.deepEqual(first.items.map(i => i.id), ["policy", "design", "cases"]);
  assert.deepEqual(await checkDraft(root, first, ["design"]), ["design.md"]);
  const linked = confirmSource(first, "policy", "policy.md", []);
  await writeFile(join(root, "checkout.ts"), "// REQ-42\nconst retries = 3;");
  const next = await inspectMilestones(root, [linked]);
  assert.notEqual(next.fingerprint, (await inspectMilestones(root)).fingerprint);
  assert.match(next.items[0]!.issues.join(" "), /retries.*1.*3/);
  assert.deepEqual(next.items[0]!.traces[0]?.tests, ["payment.test.ts"]);
  assert.match(next.items[2]!.issues.join(" "), /Retry policy/);
  await assert.rejects(checkDraft(root, first, ["design"]), /changed/);
  await writeFile(standard, JSON.stringify({ version: 1, milestones: [{ ...milestones[0], path: "../private.md" }] }));
  await assert.rejects(inspectMilestones(root));
});
