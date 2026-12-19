import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  AgentMeshClient, AnchorRpcClient, AnchorVerifierClient, AnchorWorkerClient, DeliveryAnchor, InstallationIdentity,
  createMilestoneBundle, restoreMilestoneBundle, verificationPolicySchema, verifyLeaseToken,
  type AnchorVerifierHost, type AnchorWorkerHost, type AttemptRecord, type TaskRecord,
  type VerificationRun, type VerifierClientEvent,
} from "../src/index.js";

const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", [
  "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", ...args,
], { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } })).stdout.trim();
const key = ({ epoch, leaseId, attemptId }: AttemptRecord) => ({ epoch, leaseId, attemptId });
const check = { id: "test", label: "Unit tests", kind: "command" as const };
const result = { ...check, status: "passed" as const, summary: "green" };
function assertCleared(task: TaskRecord) {
  for (const field of ["candidateAttemptId", "candidateHeadSha", "candidateBundleDigest", "candidateRef",
    "candidateWorkerPeerId", "acceptedHeadSha", "acceptedRef"] as const) assert.equal(task[field], undefined, field);
}
function report({ task, attempt }: { task: TaskRecord; attempt: AttemptRecord }, passed = true) {
  return { ...key(attempt), candidateAttemptId: task.candidateAttemptId!, candidateHeadSha: task.candidateHeadSha!,
    checks: [{ ...result, status: passed ? "passed" as const : "failed" as const }], evidenceRefs: [] as string[], passed,
    summary: passed ? "green" : "assertion failed", ...(passed ? {} : { repairHint: "fix test" }) };
}

type Submit = Parameters<AnchorRpcClient["submitGoal"]>[0];
async function fixture(t: TestContext, policy: Submit["verification"] = {}, limits: Partial<Submit["guardrails"]> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "verify-anchor-"));
  const operator = await InstallationIdentity.open(join(dir, "operator"));
  const anchor = await DeliveryAnchor.open({ dataDir: join(dir, "anchor"), anchorPeerId: "anchor",
    operators: new Map([["op", operator.publicKey]]) });
  let at = 1_000_000;
  const now = () => at;
  const pins = { expectedAnchorPeerId: "anchor", expectedAnchorPublicKey: anchor.publicKey };
  t.after(async () => { await anchor.stop(); await rm(dir, { recursive: true, force: true }); });
  async function connect(peer: string, identity: InstallationIdentity) {
    const client = new AgentMeshClient({ dataDir: dir, transport: "unix" });
    t.mock.method(client, "status", () => ({ ready: true, localPeerId: peer }));
    t.mock.method(client, "callMcp", (_target: string, _service: string, name: string, envelope: unknown) =>
      anchor.handleRequest(peer, envelope, name, now()));
    return new AnchorRpcClient({ client, identity, anchorPeerId: "anchor", anchorPublicKey: anchor.publicKey, now });
  }
  const op = await connect("op", operator);
  const repoId = "example.org/test";
  async function register(peerId: string) {
    const identity = await InstallationIdentity.open(join(dir, peerId));
    await op.registerWorker({ peerId, publicKey: identity.publicKey, manifest: {
      peerId, os: "linux", arch: "arm64", providers: [], tools: ["git"], repositories: [repoId],
      load: { active: 0, max: 2 }, updatedAt: now(),
    } });
    return connect(peerId, identity);
  }
  const a = await register("a");
  const b = await register("b");
  const repo = join(dir, "repo");
  await mkdir(repo);
  await git(repo, "init", "-b", "main");
  await git(repo, "commit", "--allow-empty", "-m", "base");
  const baseCommit = await git(repo, "rev-parse", "HEAD");
  const input: Submit = { repoId, baseCommit, objective: "goal", acceptanceCriteria: ["test"],
    guardrails: { allowedEffectClasses: ["A"], ...limits }, verification: { checks: [{ ...check, argv: ["npm", "test"] }], ...policy } };
  const goal = await op.submitGoal(input);
  const { goalId } = goal;
  const taskId = randomUUID();
  const taskPlan = { taskId, effectClass: "A" as const, requirements: { pinnedPeerId: "a", tools: ["git"] },
    writeScope: ["src"], dependsOn: [] };
  await op.planTasks({ goalId, tasks: [taskPlan] });
  const state = () => op.getGoalState({ goalId });
  const bare = join(dir, "anchor", "git", createHash("sha256").update(repoId).digest("hex") + ".git");
  const acceptedHead = () => git(bare, "for-each-ref", "--format=%(objectname)", "refs/agentmesh/accepted/" + goalId + "/" + taskId);
  async function candidate(verified = true) {
    const claim = await a.claimWork();
    assert.ok(claim.task);
    const { attempt } = claim;
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(join(repo, "src", "file"), attempt.attemptId);
    await git(repo, "add", "src/file");
    await git(repo, "commit", "-m", "candidate");
    const headSha = await git(repo, "rev-parse", "HEAD");
    const { bytes } = await createMilestoneBundle(repo, baseCommit, headSha, { includeBase: !claim.anchorHasBaseCommit });
    const { digest } = await a.uploadBlob({ goalId, taskId, bytes });
    await a.pushMilestone({ ...key(attempt), baseSha: baseCommit, headSha, bundleDigest: digest });
    return a.completeAttempt({ ...key(attempt), outcome: "completed", verified });
  }
  const prepareWorktree: AnchorWorkerHost["prepareWorktree"] = async ({ attemptId, resumeBundle }) => {
    assert.ok(resumeBundle);
    const cwd = join(dir, attemptId);
    const headSha = await restoreMilestoneBundle(repo, resumeBundle.bytes, baseCommit, resumeBundle.expectedHeadSha, resumeBundle.refName);
    await git(repo, "worktree", "add", "--detach", cwd, headSha);
    return { cwd, headSha };
  };
  return { a, b, op, pins, now, advance(ms: number) { at += ms; }, tick: () => anchor.tickWatchdog(now()),
    state, acceptedHead, candidate, goal, goalId, taskId, input, taskPlan, prepareWorktree, repo };
}

test("verification check definitions reject mixed executors, duplicate IDs and unsafe argv", () => {
  const command = { ...check, argv: ["git", "status"] };
  const review = { ...check, kind: "agent_review", criterion: "test" };
  for (const policy of [
    { checks: [command, review] }, { checks: [check] }, { checks: [{ ...command, criterion: "test" }] },
    { checks: [{ ...command, argv: ["bad\narg"] }] }, { checks: [{ ...review, argv: ["git"] }] },
    { executor: "agent_only", checks: [command] }, { executor: "command_only", checks: [review] },
  ]) assert.equal(verificationPolicySchema.safeParse(policy).success, false);
  const parsed = verificationPolicySchema.parse({ checks: [command] });
  assert.equal(parsed.mode, "independent_required");
  assert.equal(parsed.checks[0]?.required, true);
  assert.equal(parsed.checks[0]?.timeoutMs, 120_000);
});

test("independent verification reserves scope, ignores execution pins and binds lease role, head, checks and evidence", async t => {
  const f = await fixture(t);
  assert.equal((await f.op.listWorkers()).workers.length, 2);
  const completed = await f.candidate();
  assert.equal(completed.task.state, "verifying");
  assert.equal(completed.task.acceptedRef, undefined);
  assert.equal(completed.task.currentEpoch, 2);
  assert.equal((await f.a.claimVerification()).task, null);
  const other = await f.op.submitGoal(f.input);
  await f.op.planTasks({ goalId: other.goalId, tasks: [{ ...f.taskPlan, taskId: randomUUID() }] });
  assert.equal((await f.a.claimWork()).task, null);
  const claim = await f.b.claimVerification();
  assert.ok(claim.task);
  assert.equal(claim.attempt.independence, "different_peer");
  const pins = { ...f.pins, now: f.now() };
  assert.throws(() => verifyLeaseToken(claim.leaseToken, { ...pins, expectedRole: "execution" }), { status: 403 });
  const beat = await f.b.workerHeartbeat({ attempts: [key(claim.attempt)] });
  verifyLeaseToken(beat.leaseTokens[0], { ...pins, expectedRole: "verification" });
  const input = report(claim);
  const push = { ...key(claim.attempt), baseSha: claim.task.baseCommit, headSha: input.candidateHeadSha,
    bundleDigest: claim.task.candidateBundleDigest! };
  await assert.rejects(f.b.pushMilestone(push), { status: 403 });
  await assert.rejects(f.b.completeAttempt({ ...key(claim.attempt), outcome: "completed", verified: true }), { status: 403 });
  await assert.rejects(f.b.submitVerdict({ ...input, checks: [] }), { status: 409 });
  await assert.rejects(f.b.submitVerdict({ ...input, checks: [{ ...result, status: "failed" }] }), { status: 409 });
  await assert.rejects(f.b.submitVerdict({ ...input, candidateHeadSha: "0".repeat(40) }), { status: 409 });
  await assert.rejects(f.b.submitVerdict({ ...input, candidateAttemptId: randomUUID() }), { status: 409 });
  const { digest } = await f.op.uploadBlob({ goalId: other.goalId, bytes: Buffer.from("private") });
  for (const ref of [digest, "a".repeat(64)]) {
    await assert.rejects(f.b.submitVerdict({ ...input, evidenceRefs: [ref] }), { status: 403 });
    await assert.rejects(f.b.submitVerdict({ ...input, checks: [{ ...result, evidenceRef: ref }] }), { status: 403 });
  }
  assert.equal((await f.state()).verdicts.length, 0);
  const { task } = await f.b.submitVerdict(input);
  assert.equal(task.acceptedHeadSha, input.candidateHeadSha);
  assert.match(task.acceptedRef!, /^refs\/agentmesh\/accepted\//);
  await assert.rejects(f.b.getGoalState({ goalId: f.goalId }), { status: 403 });
  await assert.rejects(f.b.downloadBlob({ goalId: f.goalId, digest: push.bundleDigest }), { status: 403 });
});

test("execution cannot submit a verdict or bypass the current milestone", async t => {
  const f = await fixture(t);
  const a = await f.a.claimWork();
  assert.ok(a.task);
  assert.throws(() => verifyLeaseToken(a.leaseToken, { ...f.pins, expectedRole: "verification", now: f.now() }), { status: 403 });
  await assert.rejects(f.a.submitVerdict({ ...report(a), candidateAttemptId: a.attempt.attemptId,
    candidateHeadSha: f.goal.baseCommit }), { status: 403 });
  await assert.rejects(f.a.completeAttempt({ ...key(a.attempt), outcome: "completed", verified: true }), { status: 409 });
});

test("a verdict rejects sibling evidence unless the same digest also belongs to this task or the goal", async t => {
  const f = await fixture(t);
  const sibling = { ...f.taskPlan, taskId: randomUUID(), writeScope: ["docs"] };
  await f.op.planTasks({ goalId: f.goalId, tasks: [sibling] });
  await f.candidate();
  const claim = await f.b.claimVerification();
  assert.ok(claim.task);
  const bytes = Buffer.from("shared report");
  const { digest } = await f.op.uploadBlob({ goalId: f.goalId, taskId: sibling.taskId, bytes });
  const input = report(claim);
  await assert.rejects(f.b.submitVerdict({ ...input, evidenceRefs: [digest] }), { status: 403 });
  const checks = [{ ...result, evidenceRef: digest }];
  await assert.rejects(f.b.submitVerdict({ ...input, checks }), { status: 403 });
  assert.equal((await f.state()).verdicts.length, 0);
  await f.op.uploadBlob({ goalId: f.goalId, taskId: f.taskId, bytes });
  const shared = await f.op.uploadBlob({ goalId: f.goalId, bytes: Buffer.from("operator report") });
  await f.b.submitVerdict({ ...input, checks, evidenceRefs: [shared.digest] });
  assert.equal((await f.state()).verdicts[0]?.checks[0]?.evidenceRef, digest);
});

test("executor policy also applies to undeclared verdict checks", async t => {
  for (const executor of ["command_only", "agent_only"] as const) {
    const f = await fixture(t, { executor, checks: [] });
    await f.candidate();
    const claim = await f.b.claimVerification();
    assert.ok(claim.task);
    const kind = executor === "command_only" ? "agent_review" : "command";
    await assert.rejects(f.b.submitVerdict({ ...report(claim), checks: [{ ...result, kind }] }),
      { code: "CONFLICT", status: 409 });
    assert.equal((await f.state()).verdicts.length, 0);
    assert.equal(await f.acceptedHead(), "");
  }
});

test("self-check repair cannot replay the previous attempt's candidate or complete without a milestone", async t => {
  const f = await fixture(t, { mode: "self_check_allowed" });
  await f.candidate(false);
  const claim = await f.b.claimVerification();
  assert.ok(claim.task);
  const { task } = await f.b.submitVerdict(report(claim, false));
  assertCleared(task);
  const repair = await f.a.claimWork();
  assert.ok(repair.task);
  assert.equal(repair.latestMilestone?.attemptId, claim.task.candidateAttemptId);
  await assert.rejects(f.a.completeAttempt({ ...key(repair.attempt), outcome: "completed", verified: false }), { status: 409 });
  assert.equal((await f.b.claimVerification()).task, null);
  const current = (await f.state()).tasks[0]!;
  assert.equal(current.state, "leased");
  assertCleared(current);
});

test("self-check policy preserves direct promotion and unverified work enters verification", async t => {
  for (const verified of [true, false]) {
    const f = await fixture(t, { mode: "self_check_allowed" });
    const { task } = await f.candidate(verified);
    assert.equal(task.state, verified ? "completed" : "verifying");
    assert.equal(!!task.acceptedRef, verified);
    if (!verified) assert.equal(task.candidateHeadSha, task.latestMilestone?.headSha);
  }
});

test("freshness permits same-peer fresh worktrees only under the preferred policy", async t => {
  for (const independence of ["strict_different_peer", "prefer_different_peer"] as const) {
    const f = await fixture(t, { independence });
    await f.candidate();
    f.advance(135_000);
    assert.equal((await f.a.claimVerification()).task, null);
    f.advance(1);
    const claim = await f.a.claimVerification();
    if (independence === "strict_different_peer") assert.equal(claim.task, null);
    else {
      assert.ok(claim.task);
      assert.equal(claim.attempt.independence, "same_peer_fresh_worktree");
    }
  }
});

test("watchdog requeues verification at a higher epoch and exhausts its own budget", async t => {
  const f = await fixture(t, {}, { maxAttempts: 2 });
  await f.candidate();
  const first = await f.b.claimVerification();
  assert.ok(first.task);
  f.advance(135_000);
  await f.tick();
  await assert.rejects(f.b.submitVerdict(report(first)), { code: "EPOCH_FENCED" });
  const second = await f.b.claimVerification();
  assert.ok(second.task);
  assert.equal(second.attempt.epoch, first.attempt.epoch + 1);
  assert.equal(second.task.attemptCount, 1);
  f.advance(135_000);
  await f.tick();
  const exhausted = await f.state();
  assert.equal(exhausted.tasks[0]?.state, "escalated");
  const escalationId = exhausted.escalations[0]!.escalationId;
  await assert.rejects(f.op.resolveEscalation({ escalationId, resolution: { decision: "retry" }, maxAttempts: 2 }), { status: 409 });
  await f.op.resolveEscalation({ escalationId, resolution: { decision: "retry", note: "rerun" }, maxAttempts: 3 });
  const retried = (await f.state()).tasks[0]!;
  assert.equal(retried.state, "pending");
  assertCleared(retried);
});

test("two bounded repairs can pass, while a third failure needs a higher repair budget", async t => {
  for (const passLast of [true, false]) {
    const f = await fixture(t, {}, { maxAttempts: 1 });
    const { digest } = await f.op.uploadBlob({ goalId: f.goalId, bytes: Buffer.from("trace") });
    for (let round = 0; round <= 2; round++) {
      const { task } = await f.candidate();
      assert.equal(task.attemptCount, round + 1);
      assert.equal(task.roundAttemptCount, 1);
      assert.equal(task.acceptedRef, undefined);
      const claim = await f.b.claimVerification();
      assert.ok(claim.task);
      const input = report(claim, passLast && round === 2);
      const response = await f.b.submitVerdict({ ...input, evidenceRefs: [digest] });
      if (round < 2) {
        assertCleared(response.task);
        assert.equal(response.task.state, "repairing");
        assert.equal(response.task.repairRound, round + 1);
        assert.equal(response.task.roundAttemptCount, 0);
        assert.equal(response.task.lastVerificationFailure?.failedHeadSha, task.candidateHeadSha);
        assert.deepEqual(response.task.lastVerificationFailure?.failedCheckIds, ["test"]);
        assert.equal(response.task.lastVerificationFailure?.repairHint, "fix test");
      }
    }
    const state = await f.state();
    assert.deepEqual(state.verdicts.map(v => v.repairRound), [0, 1, 2]);
    if (passLast) {
      assert.equal(state.goal.status, "completed");
      assert.equal(state.tasks[0]?.acceptedHeadSha, state.verdicts[2]?.candidateHeadSha);
      assert.equal(state.tasks[0]?.lastVerificationFailure, undefined);
    } else {
      assert.equal(state.tasks[0]?.state, "escalated");
      const escalation = state.escalations[0]!;
      assert.equal(escalation.kind, "budget_exhausted");
      assert.deepEqual(escalation.evidenceRefs, [digest]);
      const retry = { escalationId: escalation.escalationId, resolution: { decision: "retry", note: "one more round" } };
      await assert.rejects(f.op.resolveEscalation({ ...retry, maxAttempts: 2 }), { status: 409 });
      await f.op.resolveEscalation({ ...retry, maxRepairRounds: 3 });
      const next = await f.a.claimWork();
      assertCleared(next.task!);
      assert.equal(next.task?.repairRound, 3);
      assert.equal(next.task?.operatorGuidance, retry.resolution.note);
    }
  }
});

test("result review can request another repair, then accept only the verified head", async t => {
  const f = await fixture(t, { requireHumanResultReview: true }, { maxRepairRounds: 0 });
  const { digest } = await f.op.uploadBlob({ goalId: f.goalId, bytes: Buffer.from("review evidence") });
  for (const decision of ["request_changes", "accept"]) {
    await f.candidate();
    const claim = await f.b.claimVerification();
    assert.ok(claim.task);
    const { task } = await f.b.submitVerdict({ ...report(claim), evidenceRefs: [digest] });
    assert.equal(task.state, "escalated");
    assert.equal(task.acceptedHeadSha, undefined);
    assert.equal(task.acceptedRef, undefined);
    assert.equal(await f.acceptedHead(), "");
    const record = (await f.state()).escalations.at(-1)!;
    assert.equal(record.kind, "result_review");
    assert.ok(record.summary.includes(task.candidateHeadSha!));
    assert.deepEqual(record.evidenceRefs, [digest]);
    const escalationId = record.escalationId;
    await assert.rejects(f.op.resolveEscalation({ escalationId, resolution: { decision: "approve" } }));
    if (decision === "request_changes") {
      await assert.rejects(f.op.resolveEscalation({ escalationId, resolution: { decision } }));
      await f.op.resolveEscalation({ escalationId, resolution: { decision, note: "Add integration test" } });
      const state = await f.state();
      assert.equal(state.tasks[0]?.state, "repairing");
      assertCleared(state.tasks[0]!);
      assert.equal(await f.acceptedHead(), "");
      assert.equal(state.tasks[0]?.operatorGuidance, "Add integration test");
      assert.equal(state.goal.guardrails.maxRepairRounds, 1);
    } else {
      await assert.rejects(f.op.resolveEscalation({ escalationId, resolution: { decision, approvedHeadSha: "c".repeat(40) } }),
        { code: "FORBIDDEN", status: 403 });
      assert.equal(await f.acceptedHead(), "");
      const resolved = await f.op.resolveEscalation({ escalationId, resolution: { decision } });
      assert.equal(resolved.resolution?.approvedHeadSha, task.candidateHeadSha);
      assert.equal(await f.acceptedHead(), task.candidateHeadSha);
      const state = await f.state();
      assert.equal(state.tasks[0]?.acceptedHeadSha, task.candidateHeadSha);
      assert.equal(state.tasks[0]?.acceptedRef, "refs/agentmesh/accepted/" + f.goalId + "/" + f.taskId);
      assert.equal(state.goal.status, "completed");
    }
  }
});

test("successful self-check waits for human acceptance before creating the Git ref", async t => {
  const f = await fixture(t, { mode: "self_check_allowed", requireHumanResultReview: true });
  const { task, goalStatus } = await f.candidate(true);
  assert.equal(goalStatus, "active");
  assert.equal(task.state, "escalated");
  assert.equal(task.currentEpoch, 2);
  assert.equal(task.candidateAttemptId, task.latestMilestone?.attemptId);
  assert.equal(task.acceptedRef, undefined);
  assert.equal(task.acceptedHeadSha, undefined);
  assert.equal(await f.acceptedHead(), "");
  const record = (await f.state()).escalations[0]!;
  assert.equal(record.kind, "result_review");
  await f.op.resolveEscalation({ escalationId: record.escalationId,
    resolution: { decision: "accept", approvedHeadSha: task.candidateHeadSha! } });
  assert.equal(await f.acceptedHead(), task.candidateHeadSha);
  assert.equal((await f.state()).goal.status, "completed");
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
function verifier(f: Fixture, runVerification: AnchorVerifierHost["runVerification"]) {
  const events: VerifierClientEvent[] = [];
  const stopped: string[] = [];
  const cleaned: string[] = [];
  const host: AnchorVerifierHost = {
    prepareWorktree: f.prepareWorktree, runVerification,
    async stopVerification(_, reason) { stopped.push(reason); },
    async cleanupWorktree({ cwd }) {
      await git(f.repo, "worktree", "remove", "--force", cwd);
      cleaned.push(cwd);
    },
    onEvent(event) { events.push(event); },
  };
  const client = new AnchorVerifierClient({ ...f.pins, now: f.now, rpc: f.b, workerPeerId: "b", host });
  return { client, events, stopped, cleaned };
}

test("idle worker and verifier heartbeats keep a different peer eligible beyond the freshness window", async t => {
  const f = await fixture(t);
  await f.candidate();
  const worker = new AnchorWorkerClient({ ...f.pins, rpc: f.b, now: f.now, workerPeerId: "b", host: {
    prepareWorktree: f.prepareWorktree, async startAttempt() { assert.fail("unexpected execution"); }, async stopAttempt() {},
  } });
  const v = verifier(f, async () => assert.fail("unexpected verification"));
  const heartbeat = t.mock.method(f.b, "workerHeartbeat");
  for (const client of [worker, v.client]) {
    for (let i = 0; i < 5; i++) {
      f.advance(30_000);
      await client.tickHeartbeat();
    }
    assert.equal((await f.op.listWorkers()).workers.find(w => w.peerId === "b")?.fresh, true);
    assert.equal((await f.a.claimVerification()).task, null);
    await client.stop();
    await client.tickHeartbeat();
  }
  assert.equal(heartbeat.mock.calls.length, 10);
  for (const call of heartbeat.mock.calls) assert.deepEqual(call.arguments[0], { attempts: [] });
});

test("redacted verifier text fits the verdict limit even when replacements expand short lines", async t => {
  const f = await fixture(t);
  await f.candidate();
  const sensitive = "token\n".repeat(330);
  const v = verifier(f, async () => ({
    passed: false, summary: sensitive, repairHint: sensitive + sensitive, checks: [{ ...result, status: "failed", summary: sensitive }],
  }));
  await v.client.pollOnce();
  await t.waitFor(() => assert.equal(v.cleaned.length, 1));
  await v.client.stop();
  const verdict = (await f.state()).verdicts[0]!;
  for (const text of [verdict.summary, verdict.repairHint!, verdict.checks[0]!.summary]) {
    assert.equal(text.length, 2048);
    assert.match(text, /^\[redacted\]/);
    assert.doesNotMatch(text, /token/);
  }
});

for (const passed of [true, false]) test("verifier uploads redacted evidence and cleans its worktree on " +
  (passed ? "pass" : "failure"), async t => {
  const f = await fixture(t);
  const { task } = await f.candidate();
  const evidence = "Authorization: Bearer CANARY\n" + "ordinary output\n".repeat(18_000);
  const v = verifier(f, async ({ headSha, leaseToken, goal }): Promise<VerificationRun> => {
    assert.equal(headSha, task.candidateHeadSha);
    assert.equal(leaseToken.role, "verification");
    assert.equal(goal.verification?.checks[0]?.id, "test");
    return { passed, checks: [{ ...result, status: passed ? "passed" : "failed" }], summary: "result",
      evidence: [{ text: evidence, checkId: "test" }], ...(!passed ? { repairHint: "repair it" } : {}) };
  });
  await v.client.pollOnce();
  await t.waitFor(() => assert.equal(v.cleaned.length, 1));
  await v.client.stop();
  assert.deepEqual(v.events.map(e => e.type), ["started", passed ? "passed" : "failed"]);
  const state = await f.state();
  const verdict = state.verdicts[0]!;
  assert.equal(verdict.passed, passed);
  assert.equal(verdict.checks[0]?.evidenceRef, verdict.evidenceRefs[0]);
  const bytes = await f.op.downloadBlob({ goalId: f.goalId, digest: verdict.evidenceRefs[0]! });
  assert.ok(bytes.length > 256 * 1024);
  assert.doesNotMatch(bytes.toString(), /CANARY/);
  assert.equal(state.tasks[0]?.state, passed ? "completed" : "repairing");
  if (!passed) {
    const starts: Parameters<AnchorWorkerHost["startAttempt"]>[0][] = [];
    const worker = new AnchorWorkerClient({ ...f.pins, rpc: f.a, now: f.now, workerPeerId: "a", host: {
      prepareWorktree: f.prepareWorktree,
      async startAttempt(input) { starts.push(input); return { agentId: input.attempt.attemptId }; },
      async stopAttempt() {},
    } });
    await worker.pollOnce();
    assert.equal(starts[0]?.repairContext?.repairHint, "repair it");
    await worker.stop();
  }
});

for (const reason of ["epoch_fenced", "lease_expired_offline"]) test("verifier interrupts work on " + reason, async t => {
  const f = await fixture(t);
  await f.candidate();
  const v = verifier(f, async ({ signal }) => {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    return { passed: true, summary: "late", checks: [result] };
  });
  await v.client.pollOnce();
  await t.waitFor(() => assert.equal(v.events[0]?.type, "started"));
  await v.client.pollOnce();
  f.advance(10_000);
  await v.client.tickHeartbeat();
  if (reason === "epoch_fenced") {
    await f.op.cancelGoal({ goalId: f.goalId });
  } else {
    t.mock.method(f.b, "workerHeartbeat", async () => { throw new Error("offline"); });
    f.advance(110_000);
    await assert.rejects(v.client.tickHeartbeat(), /offline/);
    assert.deepEqual(v.stopped, []);
    f.advance(10_000);
  }
  await v.client.tickHeartbeat();
  await v.client.stop();
  assert.deepEqual(v.stopped, [reason]);
  assert.equal(v.cleaned.length, 1);
  assert.equal((await f.state()).verdicts.length, 0);
});

test("MS09-01: a long-running verification reads the renewed token before its next check", async t => {
  const f = await fixture(t);
  await f.candidate();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let initial = 0;
  const v = verifier(f, async input => {
    initial = input.leaseToken.expiresAt;
    await gate;
    assert.ok(f.now() >= initial && input.leaseToken.expiresAt > f.now());
    return { passed: true, summary: "green", checks: [result], evidence: [{ checkId: "test", text: "passed after renewal" }] };
  });
  try {
    await v.client.pollOnce();
    await t.waitFor(() => assert.ok(initial));
    while (f.now() < initial) {
      f.advance(Math.min(10_000, initial - f.now()));
      await v.client.tickHeartbeat();
    }
    release();
    await t.waitFor(() => assert.equal(v.cleaned.length, 1));
    const [verdict] = (await f.state()).verdicts;
    assert.ok(verdict?.passed && verdict.evidenceRefs.length);
  } finally { release(); await v.client.stop(); }
});
