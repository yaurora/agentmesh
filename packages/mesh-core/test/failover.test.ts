import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyFailoverDispatch,
  buildAttemptIds,
  cancelFailoverTask,
  createFailoverTask,
  emptyRoutingPolicyStore,
  evaluateLeaseTick,
  isStaleEpoch,
  planRoute,
  resolveWaitingExclusions,
  updateFencedAttemptCleanup,
  type HostLoadObservation,
  type PaseoNodeEntry,
} from "../src/index.js";

const PROJECT_AM = {
  projectId: "prj_am",
  name: "agentmesh",
  rootPath: "/Users/dev/repos/agentmesh",
  kind: "git" as const,
};

function makeNode(serverId: string, name: string): PaseoNodeEntry {
  return {
    serverId,
    name,
    status: "online",
    enabled: true,
    linkKind: serverId === "srv_mbp" ? "self" : "daemon-linked",
    ...(serverId === "srv_mbp" ? {} : { routeKind: "tailscale" as const }),
    capabilities: {
      providers: [{ id: "codex", ready: true, models: ["gpt-5"], modes: ["edit"], defaultModel: "gpt-5" }],
      projectCount: 1,
      projects: [PROJECT_AM],
      observedAt: 1_700_000_000_000,
    },
  };
}

function makeLoad(serverId: string, activeCount = 0): HostLoadObservation {
  return {
    serverId,
    activeCount,
    runningCount: activeCount,
    waitingPermissionCount: 0,
    hasMore: false,
    unavailable: false,
  };
}

test("planRoute excludes hosts listed in excludeServerIds with HOST_EXCLUDED", () => {
  const result = planRoute({
    request: {
      project: "agentmesh",
      excludeServerIds: ["srv_a"],
    },
    selfServerId: "srv_mbp",
    nodes: [makeNode("srv_mbp", "MBP"), makeNode("srv_a", "Mac A"), makeNode("srv_b", "Mac B")],
    policy: emptyRoutingPolicyStore(),
    loadByServerId: new Map([
      ["srv_mbp", makeLoad("srv_mbp")],
      ["srv_a", makeLoad("srv_a")],
      ["srv_b", makeLoad("srv_b")],
    ]),
    blockedProjects: [],
  });
  assert.equal(result.action, "dispatch");
  assert.equal(result.selectedServerId, "srv_b");
  const excluded = result.candidates.find(c => c.serverId === "srv_a");
  assert.equal(excluded?.eligible, false);
  assert.ok(excluded?.disqualifications.includes("HOST_EXCLUDED"));
});

test("buildAttemptIds produces deterministic unique IDs per epoch", () => {
  const e1 = buildAttemptIds("task-1", 1);
  const e2 = buildAttemptIds("task-1", 2);
  assert.equal(e1.attemptId, "task-1-e1");
  assert.equal(e1.idempotencyKey, "fo-task-1-e1");
  assert.notEqual(e1.attemptId, e2.attemptId);
  assert.notEqual(e1.idempotencyKey, e2.idempotencyKey);
});

test("class_a lease renewal, grace hold, expiry failover, and monotonic epoch fence", () => {
  const t0 = 1_000_000;
  const created = createFailoverTask(
    {
      taskId: "t-fo-1",
      spec: { project: "agentmesh", prompt: "Fix bug" },
      policy: { effectClass: "class_a", leaseTtlMs: 10_000, gracePeriodMs: 5_000, maxAttempts: 3 },
    },
    t0,
  );
  const leased = applyFailoverDispatch(
    { ...created, epoch: 1 },
    1,
    { ok: true, serverId: "srv_a", workspaceId: "ws_1", agentId: "ag_1" },
    t0,
  );
  assert.equal(leased.state, "leased");
  assert.equal(leased.epoch, 1);
  assert.equal(leased.attemptsUsed, 1);
  assert.equal(leased.leaseExpiresAt, t0 + 10_000);

  // Alive running probe renews lease.
  const renewed = evaluateLeaseTick(leased, { epoch: 1, state: "running" }, t0 + 4_000);
  assert.equal(renewed.action, "renew");
  if (renewed.action !== "renew") return;
  assert.equal(renewed.nextTask.leaseExpiresAt, t0 + 14_000);

  // Unreachable before lease + grace deadline holds safely.
  const grace = evaluateLeaseTick(renewed.nextTask, { epoch: 1, state: "unreachable" }, t0 + 18_999);
  assert.equal(grace.action, "wait_grace");
  if (grace.action !== "wait_grace") return;
  assert.equal(grace.nextTask.epoch, 1);
  assert.equal(grace.nextTask.graceStartedAt, t0 + 18_999);

  // At deadline, fences epoch 1 and bumps to epoch 2 excluding srv_a.
  const fo = evaluateLeaseTick(grace.nextTask, { epoch: 1, state: "unreachable" }, t0 + 19_000);
  assert.equal(fo.action, "failover");
  if (fo.action !== "failover") return;
  assert.equal(fo.excludeServerId, "srv_a");
  assert.equal(fo.nextTask.epoch, 2);
  assert.equal(fo.nextTask.state, "waiting_for_host");
  assert.deepEqual(fo.nextTask.excludedServerIds, ["srv_a"]);
  assert.equal(fo.nextTask.fencedAttempts.length, 1);
  assert.equal(fo.nextTask.fencedAttempts[0]?.status, "fenced");
  assert.equal(fo.nextTask.fencedAttempts[0]?.cleanupStatus, "pending");

  // Stale epoch 1 probe is strictly rejected.
  assert.equal(isStaleEpoch(fo.nextTask, 1), true);
  assert.equal(isStaleEpoch(fo.nextTask, 2), false);
  const staleDispatch = applyFailoverDispatch(
    fo.nextTask,
    1,
    { ok: true, serverId: "srv_a", workspaceId: "ws_1", agentId: "ag_1" },
    t0 + 20_000,
  );
  assert.equal(staleDispatch.epoch, 2);
  assert.equal(staleDispatch.state, "waiting_for_host");

  // Epoch 2 succeeds on srv_b and completes.
  const leased2 = applyFailoverDispatch(
    fo.nextTask,
    2,
    { ok: true, serverId: "srv_b", workspaceId: "ws_2", agentId: "ag_2" },
    t0 + 20_000,
  );
  assert.equal(leased2.attemptsUsed, 2);
  assert.equal(leased2.currentAttempt?.serverId, "srv_b");

  const done = evaluateLeaseTick(leased2, { epoch: 2, state: "completed", outcomeExcerpt: "All green" }, t0 + 25_000);
  assert.equal(done.action, "complete");
  if (done.action !== "complete") return;
  assert.equal(done.nextTask.state, "completed");
  assert.equal(done.nextTask.outcomeExcerpt, "All green");

  // Recording stale cleanup updates fenced attempt without touching current completed state.
  const cleaned = updateFencedAttemptCleanup(
    done.nextTask,
    "t-fo-1-e1",
    { staleDetected: true, cleanupStatus: "archived" },
    t0 + 26_000,
  );
  assert.equal(cleaned.state, "completed");
  assert.equal(cleaned.fencedAttempts[0]?.staleDetected, true);
  assert.equal(cleaned.fencedAttempts[0]?.cleanupStatus, "archived");
});

test("class_b task never auto-fails over on expiry or failure", () => {
  const t0 = 1_000_000;
  const created = createFailoverTask(
    {
      taskId: "t-b-1",
      spec: { project: "agentmesh", prompt: "Deploy prod" },
      policy: { effectClass: "class_b", leaseTtlMs: 5_000, gracePeriodMs: 2_000, maxAttempts: 3 },
    },
    t0,
  );
  const leased = applyFailoverDispatch(
    { ...created, epoch: 1 },
    1,
    { ok: true, serverId: "srv_a", workspaceId: "ws_1", agentId: "ag_1" },
    t0,
  );
  const expired = evaluateLeaseTick(leased, { epoch: 1, state: "unreachable" }, t0 + 10_000);
  assert.equal(expired.action, "needs_review");
  if (expired.action !== "needs_review") return;
  assert.equal(expired.reasonCode, "CLASS_B_NO_AUTO_FAILOVER");
  assert.equal(expired.nextTask.epoch, 1);

  const failed = evaluateLeaseTick(leased, { epoch: 1, state: "failed" }, t0 + 2_000);
  assert.equal(failed.action, "needs_review");
});

test("transient waiting_for_host does not burn attempt budget and cooldown restores recovered host", () => {
  const t0 = 1_000_000;
  const created = createFailoverTask(
    {
      taskId: "t-wait-1",
      spec: { project: "agentmesh", prompt: "Check", routing: { excludeServerIds: ["srv_pinned_out"] } },
      policy: { effectClass: "class_a", leaseTtlMs: 5_000, gracePeriodMs: 0, maxAttempts: 2 },
    },
    t0,
  );
  const waiting = applyFailoverDispatch(
    { ...created, epoch: 1 },
    1,
    { ok: false, retryable: true, reasonCode: "ROUTE_BLOCKED", reason: "No host eligible" },
    t0,
  );
  assert.equal(waiting.state, "waiting_for_host");
  assert.equal(waiting.attemptsUsed, 0);

  const withDynamicExcl = { ...waiting, excludedServerIds: ["srv_pinned_out", "srv_a"], waitingSince: t0 };
  assert.deepEqual(resolveWaitingExclusions(withDynamicExcl, ["srv_pinned_out"], t0 + 10_000, 30_000), ["srv_pinned_out", "srv_a"]);
  assert.deepEqual(resolveWaitingExclusions(withDynamicExcl, ["srv_pinned_out"], t0 + 30_000, 30_000), ["srv_pinned_out"]);
});

test("exhausted maxAttempts and cancel stop future failover", () => {
  const t0 = 1_000_000;
  const created = createFailoverTask(
    {
      taskId: "t-ex-1",
      spec: { project: "agentmesh", prompt: "Run" },
      policy: { effectClass: "class_a", leaseTtlMs: 5_000, gracePeriodMs: 0, maxAttempts: 1 },
    },
    t0,
  );
  const leased = applyFailoverDispatch(
    { ...created, epoch: 1 },
    1,
    { ok: true, serverId: "srv_a", workspaceId: "ws_1", agentId: "ag_1" },
    t0,
  );
  const ex = evaluateLeaseTick(leased, { epoch: 1, state: "failed" }, t0 + 1_000);
  assert.equal(ex.action, "exhausted");
  if (ex.action !== "exhausted") return;
  assert.equal(ex.nextTask.state, "exhausted");
  assert.equal(ex.nextTask.fencedAttempts.length, 1);

  const cancelled = cancelFailoverTask(leased, t0 + 500);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.fencedAttempts[0]?.fencedReason, "USER_CANCELLED");
  assert.equal(evaluateLeaseTick(cancelled, { epoch: 1, state: "unreachable" }, t0 + 99_000).action, "noop");
});
