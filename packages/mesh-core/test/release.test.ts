import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { integrateChanges, releaseDraft, ReleaseCoordinator, type ReleaseIntent } from "../src/delivery/release.js";
import { MemoryHost, startNode } from "./seam.js";
import { MeshTaskStore, TaskCoordinator } from "../src/index.js";

async function repository(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "mesh-release-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await promisify(execFile)("git", ["-c", "core.hooksPath=/dev/null",
    "-c", "commit.gpgsign=false", "-c", "user.email=test@example.org", "-c", "user.name=test", ...args], { cwd: dir })).stdout.trim();
  async function commit(file: string, value: string) {
    await writeFile(join(dir, file), value);
    await git("add", file);
    await git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  }
  await git("init", "-q", "-b", "main");
  const base = await commit("api", "v1");
  const first = await commit("api", "v2");
  await git("switch", "-qc", "second", base);
  const other = await commit("api", "different");
  await git("switch", "-qc", "third", base);
  const client = await commit("ui", "v2");
  await writeFile(join(dir, "api"), "dirty");
  const task = { projectId: "app", base, head: first, taskId: "api", requires: [] as string[], paths: ["api"],
    current: true, verified: true, exportAllowed: true };
  const tasks = [task, { ...task, taskId: "client", head: other, requires: ["api"] }];
  const host = Object.assign(new MemoryHost(), {
    async listProjects() { return [{ projectId: "app", rootPath: dir, name: "app" }]; },
    async approvedChanges() { return tasks; },
  });
  return { dir, git, host, tasks, client, base };
}

test("concurrent writes stop integration with contributing tasks and leave the source checkout alone", async t => {
  const { dir, git, client, host } = await repository(t);
  await assert.rejects(integrateChanges(host, "run"), /conflict.*api.*client/i);
  assert.equal(await git("rev-parse", "HEAD"), client);
  assert.equal(await readFile(join(dir, "api"), "utf8"), "dirty");
  assert.equal((await git("worktree", "list", "--porcelain")).match(/^worktree /gm)?.length, 1);
});

test("integration checks the declared writes and returns an ordered combined candidate for QA", async t => {
  const { git, host, tasks, client } = await repository(t);
  tasks.reverse();
  tasks[0]!.head = client;
  await assert.rejects(integrateChanges(host, "run"), /undeclared write/i);
  tasks[0]!.paths = ["ui"];
  const result = await integrateChanges(host, "run");
  assert.deepEqual(result.orderedTaskIds, ["api", "client"]);
  const head = result.repositories[0]!.head;
  assert.equal(await git("show", head + ":api"), "v2");
  assert.equal(await git("show", head + ":ui"), "v2");
  tasks[0]!.requires = ["other"];
  await assert.rejects(integrateChanges(host, "run"), /prerequisite/);
  tasks[0]!.requires = ["api"];
  tasks[0]!.base = client;
  await assert.rejects(integrateChanges(host, "run"), /bases differ/);
  tasks[0]!.base = tasks[1]!.base;
  tasks[0]!.projectId = "attacker";
  await assert.rejects(integrateChanges(host, "run"), /mapping/);
});

const gate = {
  runId: "change", stage: "integration" as const, revision: 1, candidateDigest: "d".repeat(64),
  repositories: [{ projectId: "app", base: "a".repeat(40), head: "b".repeat(40) }],
  orderedTaskIds: ["contract", "ui"], ready: true,
  criteria: [{ id: "login", status: "passed", cells: [{ id: "desktop", status: "passed" }] }],
};

test("a draft links the exact candidate to checks and cannot treat a component verdict as release approval", () => {
  const draft = releaseDraft(gate, "app");
  assert.match(draft.body, /login.*desktop.*passed/);
  assert.match(draft.body, /contract.*ui/);
  assert.equal(draft.head, gate.repositories[0]!.head);
  assert.equal(releaseDraft({ ...gate, stage: "component" }, "app").ready, false);
  assert.throws(() => releaseDraft(gate, "other"));
});

async function scenario(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "mesh-delivery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const current = structuredClone(gate);
  const { projectId, base, head } = gate.repositories[0]!;
  const common = { projectId, base, head, target: "main", peerId: "broker", service: "forge.local",
    method: "POST", path: "/repos/org/app/pulls", after: [] as string[] };
  const plan = {
    runId: "change", candidateDigest: gate.candidateDigest, policyRevision: 3, expiresAt: Date.now() + 60_000,
    actions: [
      { ...common, kind: "push", id: "push", path: "/repos/org/app/refs" },
      { ...common, kind: "pr", id: "pr", after: ["push"] },
      { ...common, kind: "merge", id: "merge", after: ["pr"], path: "/repos/org/app/pulls/1/merge" },
      { ...common, kind: "deploy", id: "stage", after: ["merge"], environment: "stage",
        path: "/deploy/stage", artifactDigest: "e".repeat(64), windowMs: 120_000 },
    ],
  };
  const host = Object.assign(new MemoryHost(), {
    effects: [] as ReleaseIntent[], lost: false, grant: true, observedHead: head,
    async releasePlan(operatorId: string) { return operatorId === "operator" ? plan : undefined; },
    verifiedGate() { return current; },
    async preflight(intent: ReleaseIntent) {
      return { allowed: this.grant, protected: true, enforcesRevision: true, base, head: this.observedHead,
        artifactDigest: intent.action.artifactDigest, provenanceVerified: true, mergedTreeVerified: true };
    },
    async execute(intent: ReleaseIntent) {
      this.effects.push(intent);
      if (this.lost) throw new Error("private upstream response");
      return { operationId: intent.operationId, id: "receipt-" + intent.action.id, status: "accepted" };
    },
    async lookup(operationId: string) {
      const action = this.effects.find(effect => effect.operationId === operationId)?.action;
      if (action) return { operationId, id: "receipt-" + action.id, status: "accepted" };
    },
  });
  const service = await ReleaseCoordinator.open(dir, host);
  return { service, host, dir, current, plan };
}

test("approval is restricted to the reviewed actor, policy, combined evidence and protected destination", async t => {
  const { service, host, current, plan } = await scenario(t);
  const preview = () => service.preview("operator", "change", "push");
  const { digest } = await preview();
  const submit = () => service.approve("operator", "change", "push", digest);
  await assert.rejects(service.approve("other", "change", "push", digest));
  await assert.rejects(service.approve("operator", "change", "pr", digest));
  current.ready = false;
  await assert.rejects(submit());
  current.ready = true;
  plan.policyRevision++;
  await assert.rejects(submit());
  plan.policyRevision--;
  host.observedHead = "9".repeat(40);
  await assert.rejects(submit());
  host.observedHead = gate.repositories[0]!.head;
  host.grant = false;
  await assert.rejects(submit());
  host.grant = true;
  plan.actions[0]!.path = "https://other.test/refs";
  await assert.rejects(submit());
  assert.equal(host.effects.length, 0);
  plan.actions[0]!.path = "/repos/org/app/refs";
  const results = await Promise.allSettled([submit(), submit()]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(host.effects.length, 1);
  assert.equal((await service.snapshot("operator", "change")).actions[0]!.state, "accepted");
});

async function confirm(service: ReleaseCoordinator, actionId: string) {
  const { digest } = await service.preview("operator", "change", actionId);
  return service.approve("operator", "change", actionId, digest);
}

test("a lost deployment acknowledgement blocks repetition until a matching receipt is reconciled", async t => {
  const { host, service, dir, plan } = await scenario(t);
  for (const step of ["push", "pr", "merge"]) {
    assert.equal((await confirm(service, step)).status, "accepted");
  }
  const stage = plan.actions[3]!;
  assert.ok("artifactDigest" in stage);
  const { digest } = await service.preview("operator", "change", "stage");
  stage.artifactDigest = "c".repeat(64);
  await assert.rejects(service.approve("operator", "change", "stage", digest));
  host.lost = true;
  assert.equal((await confirm(service, "stage")).status, "unknown");
  const resumed = await ReleaseCoordinator.open(dir, host);
  await assert.rejects(confirm(resumed, "stage"));
  assert.equal((await resumed.snapshot("operator", "change")).actions[3]!.state, "unknown");
  const lookup = host.lookup.bind(host);
  host.lookup = async () => ({ operationId: "0".repeat(64), id: "bogus", status: "accepted" });
  assert.equal((await resumed.reconcile("operator", "change", "stage")).status, "unknown");
  host.lookup = lookup;
  assert.equal((await resumed.reconcile("operator", "change", "stage")).status, "accepted");
  assert.equal(host.effects.length, 4);
  stage.environment = "production";
  await assert.rejects(resumed.snapshot("operator", "change"), /changed/);
});

test("deployment health needs matching evidence, and an isolated investigation cannot promote a regression", async t => {
  const { host, dir, plan } = await scenario(t);
  const stage = plan.actions[3]!;
  assert.ok("artifactDigest" in stage);
  plan.actions.push({ ...stage, id: "prod", environment: "production", after: ["merge", "stage"], path: "/deploy/production" });
  let now = Date.now();
  let observation = { sequence: 1, symptom: "unavailable", environment: "stage", artifactDigest: stage.artifactDigest,
    status: "healthy", observedAt: now, since: now, evidenceId: "probe1" };
  const broker = Object.assign(host, {
    async observe(operationId: string) { return { operationId, ...observation }; },
    async investigate(operationId: string) {
      return { operationId, readOnly: true, isolated: true, criterionId: "login",
        confirmed: true, correctiveRunId: "fix", evidenceId: "fixture", rawLogs: "private telemetry" };
    },
  });
  const service = await ReleaseCoordinator.open(dir, broker);
  for (const step of ["push", "pr", "merge", "stage"]) await confirm(service, step);
  now = Date.now();
  observation = { ...observation, since: now, observedAt: now };
  const observe = () => service.observe("operator", "change", "stage");
  assert.equal((await observe()).health, "unknown");
  await assert.rejects(confirm(service, "prod"));
  observation = { ...observation, sequence: 2, status: "regression", symptom: "latency", evidenceId: "probe2" };
  assert.equal((await observe()).health, "regression");
  observation = { ...observation, sequence: 1, status: "healthy" };
  assert.equal((await observe()).health, "regression");
  const incident = await service.investigate("operator", "change", "stage");
  assert.equal(incident.correctiveRunId, "fix");
  assert.equal(incident.confirmed, true);
  const snapshot = await service.snapshot("operator", "change");
  assert.equal(snapshot.incidents[0]?.symptom, "latency");
  assert.doesNotMatch(JSON.stringify(snapshot), /private telemetry/);
  await assert.rejects(confirm(service, "prod"));
  assert.equal(host.effects.length, 4);
});

test("integration withholds a clean candidate if approvals changed while the trees were combined", async t => {
  const { host, tasks, client, dir } = await repository(t);
  tasks[1]!.head = client;
  tasks[1]!.paths = ["ui"];
  let current = true;
  host.approvedChanges = async () => {
    const snapshot = tasks.map(row => ({ ...row, current }));
    current = false;
    return snapshot;
  };
  await assert.rejects(integrateChanges(host, "run"), /changed/i);
  assert.equal(await readFile(join(dir, "api"), "utf8"), "dirty");
});

test("a lost push receipt holds the affected branch across restart until the broker confirms the original operation", async t => {
  const { host, dir, current, plan } = await scenario(t);
  const { client } = await startNode(t, "tcp", "lead");
  await client.refresh();
  const open = async () => new TaskCoordinator({ client, host, store: await MeshTaskStore.open(dir, host),
    allowedProjectIds: ["app", "qa", "docs"], serviceName: "paseo" });
  const tasks = await open();
  const run = await tasks.plan("owner", { title: "Ship", members: [{ id: "dev", role: "Dev", peerId: "remote" }],
    tasks: ["app", "qa", "docs"].map(id => ({ id, title: id, memberId: "dev", projectId: id,
      criteria: ["Review " + id], requires: id === "qa" ? ["app"] : [] })) }, null);
  current.runId = plan.runId = run.id;
  const release = tasks.store.releases;
  const { digest, intent } = await release.preview("operator", run.id, "push");
  host.lost = true;
  assert.equal((await release.approve("operator", run.id, "push", digest)).status, "unknown");
  assert.equal(tasks.pendingEffect(run.id, "app")?.operationId, intent.operationId);
  const reopened = await open();
  const resumed = reopened.store.releases;
  assert.equal(reopened.pendingEffect(run.id, "qa")?.owner, "operator");
  assert.equal(reopened.pendingEffect(run.id, "docs"), undefined);
  const now = new Date().toISOString();
  await reopened.store.put({ meshTaskId: "downstream", direction: "outbound", protocol: "mcp", projectId: "qa",
    callerAgentId: "owner", callerPeerId: "lead", calleePeerId: "remote", calleeServiceName: "paseo",
    assignment: { runId: run.id, taskId: "qa", revision: 1 }, lastSeq: 1, state: "input_required",
    pendingPermission: { permissionId: "write", kind: "tool", toolName: "push" }, createdAt: now, updatedAt: now });
  await assert.rejects(reopened.send("downstream", "Retry", "queue"), /original operation/);
  await assert.rejects(reopened.respondPermission({ meshTaskId: "downstream", permissionId: "write", decision: "allow" }),
    /original operation/);
  await assert.rejects(resumed.approve("operator", run.id, "push", digest));
  const lookup = host.lookup;
  host.lookup = async () => ({ operationId: "0".repeat(64), id: "old", status: "accepted" });
  assert.equal((await resumed.reconcile("operator", run.id, "push")).status, "unknown");
  assert.ok(reopened.pendingEffect(run.id, "qa"));
  host.lookup = lookup;
  assert.equal((await resumed.reconcile("operator", run.id, "push")).status, "accepted");
  assert.equal(reopened.pendingEffect(run.id, "qa"), undefined);
  assert.equal(host.effects.length, 1);
});

test("reviewed parallel commits yield one exact consumer base and result until an input changes", async t => {
  const { dir, host, tasks: changes, client: ui, base, git } = await repository(t);
  const { client } = await startNode(t, "tcp", "lead");
  await client.refresh();
  const open = async () => new TaskCoordinator({ client, host, store: await MeshTaskStore.open(dir),
    allowedProjectIds: ["app"], serviceName: "paseo" });
  const tasks = await open();
  const members = ["api", "client", "qa"].map(id => ({ id, peerId: id, provider: "model", role: id }));
  const run = await tasks.plan("owner", { title: "Protect checkout", members,
    schedule: { source: "Issue", digest: "e".repeat(64), maxParallel: 2,
      requirements: members.map(m => ({ id: m.id, text: m.id, criteria: [m.id] })) },
    tasks: members.map(m => ({ id: m.id, title: m.id, memberId: m.id, projectId: "app", baseCommit: base,
      writes: [m.id === "client" ? "ui" : m.id], requires: m.id === "qa" ? ["api", "client"] : [], criteria: [m.id] })) }, null);
  await tasks.reviewPlan(run.id, 1, "approve");
  const now = new Date().toISOString();
  async function complete(id: string, head: string) {
    await tasks.store.put({ direction: "outbound", protocol: "mcp", projectId: "app", meshTaskId: id,
      callerPeerId: "lead", callerAgentId: "owner", calleePeerId: id, calleeServiceName: "paseo", remoteAgentId: "agent",
      assignment: { runId: run.id, taskId: id, revision: 2 }, git: { headSha: head, dirty: false }, state: "completed",
      lastSeq: 1, createdAt: now, updatedAt: now });
    await tasks.acceptOutput(run.id, id, id, head);
  }
  await complete("api", changes[0]!.head);
  await complete("client", ui);
  const review = tasks.teams()[0]!;
  assert.equal(review.tasks[2]?.state, "blocked");
  const selected = review.combinations[0]!;
  await assert.rejects(tasks.combine(run.id, 2, "0".repeat(64)));
  const head = await tasks.combine(run.id, 2, selected.digest);
  assert.equal(await git("show", head + ":api"), "v2");
  assert.equal(await git("show", head + ":ui"), "v2");
  assert.equal(tasks.teams()[0]?.tasks[2]?.dispatchBase, head);
  await complete("qa", head);
  const reloaded = await open();
  assert.equal(reloaded.teams()[0]?.combinations[0]?.head, head);
  await reloaded.store.put({ ...reloaded.store.get("api")!, git: { headSha: base, dirty: false } });
  assert.equal(reloaded.teams()[0]?.combinations.length, 0);
  assert.equal(reloaded.acceptedOutput(run.id, "qa"), undefined);
  assert.equal(reloaded.acceptedOutput(run.id, "client"), ui);
});
