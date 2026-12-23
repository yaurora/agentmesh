import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyRepoGrantChange,
  checkTargetRoute,
  computeDispatchDigest,
  deriveCloneSlug,
  mapPaseoAgentCreateOptions,
  resolveDispatchReceipt,
  validateGitRemoteUrl,
  type DispatchIntent,
} from "../src/index.js";

const baseIntent: DispatchIntent = {
  targetServerId: "mac-a",
  repoId: "github.com/yaurora/agentmesh",
  taskId: "t1",
  attemptId: "a1",
  idempotencyKey: "k1",
  prompt: "Fix test",
  provider: "codex",
  model: "gpt-5",
  modeId: "edit",
};

test("validateGitRemoteUrl accepts safe remotes and rejects credentials, traversal, and unsafe schemes", () => {
  const https = validateGitRemoteUrl("https://github.com/Yaurora/AgentMesh.git");
  assert.equal(https.ok, true);
  if (https.ok) assert.equal(https.repoId, "github.com/yaurora/agentmesh");

  const scp = validateGitRemoteUrl("git@github.com:yaurora/agentmesh.git");
  assert.equal(scp.ok, true);
  if (scp.ok) assert.equal(scp.repoId, "github.com/yaurora/agentmesh");

  const ssh = validateGitRemoteUrl("ssh://git@example.com:2222/org/repo.git");
  assert.equal(ssh.ok, true);

  for (const bad of [
    "http://github.com/yaurora/agentmesh.git",
    "file:///tmp/repo",
    "ext::sh -c id",
    "https://user:pass@github.com/yaurora/agentmesh.git",
    "https://token@github.com/yaurora/agentmesh.git",
    "https://github.com/yaurora/agentmesh.git?token=abc",
    "https://github.com/yaurora/../agentmesh.git",
    "-oProxyCommand=bad",
    "C:\\repos\\agentmesh",
  ]) {
    assert.equal(validateGitRemoteUrl(bad).ok, false, `expected reject for ${bad}`);
  }
  assert.match(deriveCloneSlug("github.com/yaurora/agentmesh"), /^repo-agentmesh-[a-f0-9]{16}$/);
});

test("applyRepoGrantChange enforces read before execute and clears execute on read revoke", () => {
  assert.deepEqual(applyRepoGrantChange(undefined, { read: true }), { read: true, execute: false });
  assert.deepEqual(applyRepoGrantChange({ read: true, execute: false }, { execute: true }), { read: true, execute: true });
  assert.deepEqual(applyRepoGrantChange({ read: true, execute: true }, { read: false }), { read: false, execute: false });
  assert.deepEqual(applyRepoGrantChange({ read: false, execute: false }, { read: true }), { read: true, execute: false });
  assert.throws(() => applyRepoGrantChange(undefined, { execute: true }), /read access/);
});

test("resolveDispatchReceipt handles create, reuse, conflict, and unknown hold", () => {
  const created = resolveDispatchReceipt(baseIntent, undefined);
  assert.equal(created.action, "create");

  const confirmed = {
    targetServerId: baseIntent.targetServerId,
    repoId: baseIntent.repoId,
    taskId: baseIntent.taskId,
    attemptId: baseIntent.attemptId,
    idempotencyKey: baseIntent.idempotencyKey,
    normalizedConfigDigest: computeDispatchDigest(baseIntent),
    status: "confirmed" as const,
    workspaceId: "ws_1",
    agentId: "ag_1",
    createdAt: 1,
    updatedAt: 2,
  };
  assert.equal(resolveDispatchReceipt(baseIntent, confirmed).action, "reuse");
  assert.equal(resolveDispatchReceipt({ ...baseIntent, prompt: "Changed" }, confirmed).action, "reject");
  assert.equal(resolveDispatchReceipt(baseIntent, { ...confirmed, status: "unknown" }).action, "hold");
  assert.equal(resolveDispatchReceipt(baseIntent, { ...confirmed, status: "pending" }).action, "hold");
});

test("checkTargetRoute and mapPaseoAgentCreateOptions fail closed on bad route or capability", () => {
  assert.deepEqual(checkTargetRoute({ selfServerId: "mbp", targetServerId: "mbp" }), { ok: true, isSelf: true });
  assert.equal(
    checkTargetRoute({
      selfServerId: "mbp",
      targetServerId: "win",
      node: { serverId: "win", name: "win", status: "online", enabled: true, linkKind: "app-only" },
    }).ok,
    false,
  );
  assert.equal(
    checkTargetRoute({
      selfServerId: "mbp",
      targetServerId: "mac-a",
      node: { serverId: "mac-a", name: "mac-a", status: "offline", enabled: true, linkKind: "daemon-linked" },
    }).ok,
    false,
  );

  const ok = mapPaseoAgentCreateOptions({
    cwd: "/work/repo",
    intent: baseIntent,
    agentLabel: "worker#AB12",
    capabilities: {
      providers: [{ id: "codex", ready: true, models: ["gpt-5"], modes: ["edit"] }],
      projectCount: 1,
      observedAt: 1,
    },
  });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.options.config.provider, "codex/gpt-5");

  const miss = mapPaseoAgentCreateOptions({
    cwd: "/work/repo",
    intent: { ...baseIntent, model: "missing" },
    agentLabel: "worker#AB12",
    capabilities: {
      providers: [{ id: "codex", ready: true, models: ["gpt-5"], modes: ["edit"] }],
      projectCount: 1,
      observedAt: 1,
    },
  });
  assert.equal(miss.ok, false);
  if (!miss.ok) assert.equal(miss.errorCode, "CAPABILITY_UNAVAILABLE");
});
